//! Limits and consumption in SQLite. Every function runs in the transaction of
//! its caller.
use super::{CallRequest, CallState, Command, Consumption, DailyLimit, MacroAiError, Result};
use crate::{connect::canonical::sha256_hex, error::SpaceError};
use macro_engine::schedule::{Repeat, Timing, TimingInput};
use serde_json::{json, Value};
use sqlx::SqliteConnection;

/// Receipt of a command that was already recorded, if it is the same one.
pub(super) async fn receipt(
    tx: &mut SqliteConnection,
    command: &Command,
    kind: &str,
    target: &str,
    params_sha256: &str,
) -> Result<Option<Value>> {
    let named = |text: &str| !text.is_empty() && text.len() <= 256;
    if !named(&command.operation_id) || !named(&command.actor_id) {
        return Err(SpaceError::InvalidRequest.into());
    }
    let row: Option<(bool, String, Option<String>)> = sqlx::query_as(
        "SELECT actor_id = ? AND kind = ? AND target_id = ? AND params_sha256 = ?,
                state, receipt_json
         FROM server_operations WHERE operation_id = ?",
    )
    .bind(&command.actor_id)
    .bind(kind)
    .bind(target)
    .bind(params_sha256)
    .bind(&command.operation_id)
    .fetch_optional(tx)
    .await?;
    match row {
        None => Ok(None),
        Some((false, ..)) => Err(SpaceError::OperationConflict.into()),
        Some((true, state, receipt)) if state == "succeeded" => receipt
            .and_then(|text| serde_json::from_str(&text).ok())
            .map(Some)
            .ok_or_else(|| SpaceError::InvalidStorage.into()),
        Some(_) => Ok(None),
    }
}

pub(super) async fn record(
    tx: &mut SqliteConnection,
    command: &Command,
    kind: &str,
    target: &str,
    params_sha256: &str,
    receipt: &Value,
    now: i64,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO server_operations
             (operation_id, actor_id, kind, target_id, params_sha256, state, receipt_json,
              created_at_ms)
         VALUES (?, ?, ?, ?, ?, 'succeeded', ?, ?)",
    )
    .bind(&command.operation_id)
    .bind(&command.actor_id)
    .bind(kind)
    .bind(target)
    .bind(params_sha256)
    .bind(receipt.to_string())
    .bind(now)
    .execute(tx)
    .await?;
    Ok(())
}

/// Time that never goes back, shared with the schedules and the rights.
pub(super) async fn observe_clock(tx: &mut SqliteConnection, now: i64) -> Result<i64> {
    sqlx::query_scalar(
        "UPDATE server_space SET clock_floor_ms = max(clock_floor_ms, ?) RETURNING clock_floor_ms",
    )
    .bind(now)
    .fetch_optional(tx)
    .await?
    .ok_or_else(|| SpaceError::ForeignDatabase.into())
}

/// Limit in force, with its window around `now`.
struct Window {
    revision: i64,
    unit: String,
    ceiling: i64,
    start: i64,
    end: i64,
}

fn timing(limit: &DailyLimit) -> Result<Timing> {
    // The anchor is a past renewal, unlike the first departure of a schedule.
    TimingInput {
        first_at_ms: limit.renewed_at_ms,
        time_zone: limit.time_zone.clone(),
        repeat: Repeat::Daily,
    }
    .validate(i64::MIN)
    .map_err(|_| SpaceError::InvalidRequest.into())
}

pub(super) async fn set_limit(
    tx: &mut SqliteConnection,
    command: &Command,
    expected_revision: i64,
    limit: &DailyLimit,
    now: i64,
) -> Result<i64> {
    const KIND: &str = "macro_ai.limit";
    const TARGET: &str = "macro-ai";
    let params = json!([
        KIND,
        expected_revision,
        limit.unit,
        limit.ceiling,
        limit.renewed_at_ms,
        limit.time_zone
    ]);
    let params = sha256_hex(params.to_string().as_bytes());
    if let Some(receipt) = receipt(tx, command, KIND, TARGET, &params).await? {
        return receipt["revision"]
            .as_i64()
            .ok_or_else(|| SpaceError::InvalidStorage.into());
    }
    let now = observe_clock(tx, now).await?;
    let ceiling = i64::try_from(limit.ceiling).map_err(|_| SpaceError::InvalidRequest)?;
    let timing = timing(limit)?;
    if limit.unit.is_empty() || limit.unit.len() > 64 || timing.latest_through(now).is_none() {
        return Err(SpaceError::InvalidRequest.into());
    }
    let current: i64 =
        sqlx::query_scalar("SELECT coalesce(max(revision), 0) FROM server_macro_ai_limits")
            .fetch_one(&mut *tx)
            .await?;
    if current != expected_revision {
        return Err(MacroAiError::LimitConflict);
    }
    let revision = current + 1;
    sqlx::query("INSERT INTO server_macro_ai_limits VALUES (?, ?, ?, ?)")
        .bind(revision)
        .bind(&limit.unit)
        .bind(ceiling)
        .bind(json!(timing).to_string())
        .execute(&mut *tx)
        .await?;
    let body = json!({ "revision": revision });
    record(tx, command, KIND, TARGET, &params, &body, now).await?;
    Ok(revision)
}

async fn window(tx: &mut SqliteConnection, now: i64) -> Result<Option<Window>> {
    let row: Option<(i64, String, i64, String)> = sqlx::query_as(
        "SELECT revision, unit, ceiling, renewal_json FROM server_macro_ai_limits
         ORDER BY revision DESC LIMIT 1",
    )
    .fetch_optional(tx)
    .await?;
    let Some((revision, unit, ceiling, renewal)) = row else {
        return Ok(None);
    };
    let bounds = serde_json::from_str::<Timing>(&renewal)
        .ok()
        .and_then(|timing| Some((timing.latest_through(now)?, timing.next_after(Some(now))?)));
    let (start, end) = bounds.ok_or(SpaceError::InvalidStorage)?;
    Ok(Some(Window {
        revision,
        unit,
        ceiling,
        start,
        end,
    }))
}

/// Consumption since the last renewal, for every run of the space. The calls are
/// chosen by their time, so a new limit does not forget them.
async fn consumption(tx: &mut SqliteConnection, window: &Window) -> Result<Consumption> {
    let (other_unit, measured, reserved, missing, missing_calls): (bool, i64, i64, i64, i64) =
        sqlx::query_as(
            "SELECT coalesce(max(l.unit <> ?), 0), coalesce(sum(c.measured_units), 0),
                    coalesce(sum(iif(c.state = 'reserved', c.reserved_units, 0)), 0),
                    coalesce(sum(iif(c.state = 'missing', c.reserved_units, 0)), 0),
                    coalesce(sum(c.state = 'missing'), 0)
             FROM server_macro_ai_calls c
             JOIN server_macro_ai_limits l ON l.revision = c.limit_revision
             WHERE c.reserved_at_ms >= ? AND c.state <> 'released'",
        )
        .bind(&window.unit)
        .bind(window.start)
        .fetch_one(tx)
        .await?;
    if other_unit {
        return Err(MacroAiError::UnitChanged {
            renews_at_ms: window.end,
        });
    }
    // SQLite never returns a negative sum here: the schema has no such value.
    let units = |value: i64| u64::try_from(value).map_err(|_| SpaceError::InvalidStorage);
    let (ceiling, measured) = (units(window.ceiling)?, units(measured)?);
    let (reserved, missing) = (units(reserved)?, units(missing)?);
    let used = measured.saturating_add(reserved).saturating_add(missing);
    Ok(Consumption {
        limit_revision: window.revision,
        unit: window.unit.clone(),
        ceiling,
        renewed_at_ms: window.start,
        renews_at_ms: window.end,
        measured_units: measured,
        reserved_units: reserved,
        missing_units: missing,
        missing_calls: units(missing_calls)?,
        remaining_units: ceiling.saturating_sub(used),
    })
}

pub(super) async fn read(tx: &mut SqliteConnection, now: i64) -> Result<Option<Consumption>> {
    let floor: i64 = sqlx::query_scalar("SELECT clock_floor_ms FROM server_space")
        .fetch_one(&mut *tx)
        .await?;
    match window(tx, now.max(floor)).await? {
        Some(window) => consumption(tx, &window).await.map(Some),
        None => Ok(None),
    }
}

/// State of a call that was already admitted, if it is the same one.
pub(super) async fn known_call(
    tx: &mut SqliteConnection,
    request: &CallRequest,
) -> Result<Option<CallState>> {
    let row: Option<(bool, String, Option<i64>)> = sqlx::query_as(
        "SELECT params_sha256 = ?, state, measured_units FROM server_macro_ai_calls
         WHERE call_id = ?",
    )
    .bind(fingerprint(request))
    .bind(&request.call_id)
    .fetch_optional(tx)
    .await?;
    match row {
        None => Ok(None),
        Some((false, ..)) => Err(SpaceError::OperationConflict.into()),
        Some((true, state, units)) => call_state(&state, units).map(Some),
    }
}

fn call_state(state: &str, units: Option<i64>) -> Result<CallState> {
    match (state, units.map(u64::try_from)) {
        ("reserved", None) => Ok(CallState::Reserved),
        ("missing", None) => Ok(CallState::Missing),
        ("released", None) => Ok(CallState::Released),
        ("measured", Some(Ok(units))) => Ok(CallState::Measured { units }),
        _ => Err(SpaceError::InvalidStorage.into()),
    }
}

fn fingerprint(request: &CallRequest) -> String {
    let material = json!([
        "macro-ai-call/1",
        request.system_id,
        request.maximum_units,
        sha256_hex(&request.body)
    ]);
    sha256_hex(material.to_string().as_bytes())
}

/// Reserve the maximum of a call, if the ceiling allows all of it.
pub(super) async fn reserve(
    tx: &mut SqliteConnection,
    request: &CallRequest,
    now: i64,
) -> Result<String> {
    let window = window(tx, now).await?.ok_or(MacroAiError::LimitUnset)?;
    let used = consumption(tx, &window).await?;
    if request.maximum_units > used.remaining_units {
        return Err(MacroAiError::LimitReached {
            renews_at_ms: window.end,
        });
    }
    let maximum = i64::try_from(request.maximum_units).map_err(|_| SpaceError::InvalidRequest)?;
    sqlx::query(
        "INSERT INTO server_macro_ai_calls
             (call_id, system_id, params_sha256, limit_revision, reserved_units, reserved_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&request.call_id)
    .bind(&request.system_id)
    .bind(fingerprint(request))
    .bind(window.revision)
    .bind(maximum)
    .bind(now)
    .execute(tx)
    .await?;
    Ok(window.unit)
}

/// Record how a call ended. A final state never changes.
pub(super) async fn settle(
    tx: &mut SqliteConnection,
    call_id: &str,
    ended: CallState,
) -> Result<bool> {
    let (state, units) = match ended {
        CallState::Reserved => return Err(SpaceError::InvalidRequest.into()),
        CallState::Released => ("released", None),
        CallState::Missing => ("missing", None),
        CallState::Measured { units } => match i64::try_from(units) {
            Ok(units) => ("measured", Some(units)),
            // Not a possible consumption. Keep the reservation and show it.
            Err(_) => ("missing", None),
        },
    };
    let written = sqlx::query(
        "UPDATE server_macro_ai_calls SET state = ?, measured_units = ?
         WHERE call_id = ? AND state IN ('reserved', 'missing')",
    )
    .bind(state)
    .bind(units)
    .bind(call_id)
    .execute(tx)
    .await?;
    Ok(written.rows_affected() == 1)
}

/// Give a missing measure its late value.
pub(super) async fn measure(tx: &mut SqliteConnection, call_id: &str, units: u64) -> Result<()> {
    let row: Option<(String, Option<i64>)> =
        sqlx::query_as("SELECT state, measured_units FROM server_macro_ai_calls WHERE call_id = ?")
            .bind(call_id)
            .fetch_optional(&mut *tx)
            .await?;
    let (state, known) = row.ok_or(SpaceError::NotFound)?;
    if i64::try_from(units).is_err() {
        return Err(SpaceError::InvalidRequest.into());
    }
    match call_state(&state, known)? {
        CallState::Missing => settle(tx, call_id, CallState::Measured { units })
            .await
            .map(drop),
        CallState::Measured { units: known } if known == units => Ok(()),
        _ => Err(MacroAiError::MeasureConflict),
    }
}

/// Calls that a previous process sent, or was about to send. Nobody knows what
/// they consumed, so they keep their reservation.
pub(super) async fn interrupt(tx: &mut SqliteConnection) -> Result<u64> {
    let written =
        sqlx::query("UPDATE server_macro_ai_calls SET state = 'missing' WHERE state = 'reserved'")
            .execute(tx)
            .await?;
    Ok(written.rows_affected())
}
