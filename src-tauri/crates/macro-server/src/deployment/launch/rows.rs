//! Rows of a launch. The caller owns every transaction.
use super::{
    manual::final_failure,
    receipt::{recorded_launch, RecordedLaunch},
    refusal, refused, Cause, LaunchRequest, Launched, ScheduleRequest, Scheduled, KIND,
};
use crate::{
    connect::{
        canonical::{canonical_json, millis, sha256_hex, timestamp},
        receipt::{Receipt, ReceiptState},
        Check, Code,
    },
    deployment::store,
};
use argentic_runtime::persistence::{dto::EngineFailure, Result};
use macro_engine::schedule::{MandateScope, Timing};
use serde_json::{json, Value};
use sqlx::{sqlite::SqliteRow, Row, SqliteConnection};

/// Kind of the operation that creates a schedule.
const SCHEDULE_KIND: &str = "schedule.create";

/// Identity of an operation. Any difference is a conflict.
struct Operation<'a> {
    id: &'a str,
    actor_id: &'a str,
    kind: &'static str,
    target_id: &'a str,
    params_sha256: String,
}

impl Operation<'_> {
    /// Row of the same operation, or `None` for a new one.
    async fn find(&self, db: &mut SqliteConnection) -> Result<Option<SqliteRow>> {
        store::check_connect_id(db, self.id)
            .await
            .map_err(refused)?;
        let row = sqlx::query(
            "SELECT o.kind = ? AND o.actor_id = ? AND o.target_id = ? AND o.params_sha256 = ?
                    AS same, o.state, json_extract(o.receipt_json, '$.code') AS code,
                    json_extract(o.receipt_json, '$.schedule_id') AS schedule_id,
                    -- The receipt outlives a deleted run.
                    coalesce(r.system_id, json_extract(o.receipt_json, '$.system_id'),
                             json_extract(o.receipt_json, '$.result.run_id')) AS system_id
             FROM server_operations o LEFT JOIN server_runs r USING (operation_id)
             WHERE o.operation_id = ?",
        )
        .bind(self.kind)
        .bind(self.actor_id)
        .bind(self.target_id)
        .bind(&self.params_sha256)
        .bind(self.id)
        .fetch_optional(db)
        .await?;
        match row {
            Some(row) if !row.try_get::<bool, _>("same")? => {
                Err(refusal("operation_conflict", "operation"))
            }
            row => Ok(row),
        }
    }

    /// With a receipt, the operation has already succeeded.
    async fn insert(
        &self,
        db: &mut SqliteConnection,
        receipt: Option<Value>,
        now: i64,
    ) -> Result<()> {
        sqlx::query(
            "INSERT INTO server_operations
             (operation_id, actor_id, kind, target_id, params_sha256, state, receipt_json,
              created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(self.id)
        .bind(self.actor_id)
        .bind(self.kind)
        .bind(self.target_id)
        .bind(&self.params_sha256)
        .bind(if receipt.is_some() {
            "succeeded"
        } else {
            "accepted"
        })
        .bind(receipt.map(|receipt| receipt.to_string()))
        .bind(now)
        .execute(db)
        .await?;
        Ok(())
    }
}

fn digest(parameters: &Value) -> Result<String> {
    Ok(sha256_hex(
        canonical_json(parameters).map_err(refused)?.as_bytes(),
    ))
}

impl LaunchRequest {
    fn operation(&self) -> Result<Operation<'_>> {
        Ok(Operation {
            id: &self.operation_id,
            actor_id: &self.actor_id,
            kind: KIND,
            target_id: &self.deployment_id,
            params_sha256: digest(&json!({
                "deployment_id": self.deployment_id,
                "revision": self.revision,
            }))?,
        })
    }
}

impl Cause {
    /// Operation to record with the run, if an author asked for it.
    fn operation(&self) -> Result<Option<Operation<'_>>> {
        let operation = self.request().map(LaunchRequest::operation).transpose()?;
        Ok(match (operation, self) {
            (Some(operation), Self::Remote(remote)) => Some(Operation {
                params_sha256: remote.params_sha256.clone(),
                ..operation
            }),
            (operation, _) => operation,
        })
    }
}

impl ScheduleRequest {
    fn operation(&self) -> Result<Operation<'_>> {
        Ok(Operation {
            id: &self.operation_id,
            actor_id: &self.actor_id,
            kind: SCHEDULE_KIND,
            target_id: &self.deployment_id,
            params_sha256: digest(&json!({
                "deployment_id": self.deployment_id,
                "revision": self.revision,
                "timing": self.timing,
            }))?,
        })
    }
}

/// Answer of an operation already recorded, or `None` for a new one. The same
/// identifier with another author or another request is a conflict.
pub async fn replay_launch(
    db: &mut SqliteConnection,
    request: &LaunchRequest,
) -> Result<Option<Result<Launched>>> {
    let Some(row) = request.operation()?.find(db).await? else {
        return Ok(None);
    };
    let state: &str = row.try_get("state")?;
    let system_id: Option<String> = row.try_get("system_id")?;
    Ok(Some(match (state, system_id) {
        // Without a receipt yet, the run still proves that it was created.
        ("accepted" | "succeeded", Some(system_id)) => Ok(Launched {
            system_id,
            replayed: true,
        }),
        _ => {
            let code: Option<&str> = row.try_get("code")?;
            Err(refusal(code.unwrap_or("OUTCOME_UNKNOWN"), "operation"))
        }
    }))
}

/// Schedule already created by this operation, or `None` for a new one.
pub async fn replay_schedule(
    db: &mut SqliteConnection,
    request: &ScheduleRequest,
) -> Result<Option<Scheduled>> {
    let Some(row) = request.operation()?.find(db).await? else {
        return Ok(None);
    };
    // The schedule and its receipt are committed together, never one alone.
    let schedule_id: Option<String> = row.try_get("schedule_id")?;
    let schedule_id = schedule_id.ok_or_else(|| refusal("OUTCOME_UNKNOWN", "operation"))?;
    Ok(Some(Scheduled {
        schedule_id,
        replayed: true,
    }))
}

/// Record a schedule for the version of the active revision.
pub async fn insert_schedule(
    db: &mut SqliteConnection,
    request: &ScheduleRequest,
    id: &str,
    timing: &Timing,
) -> Result<()> {
    // The settings of the run are those of the deployment, not of the schedule.
    sqlx::query(
        "INSERT INTO architect_launch_schedules
         (id, blueprint_id, number, settings_json, timing_json, next_at_ms)
         SELECT ?, blueprint_id, number, '{}', ?, ? FROM server_deployment_revisions
         WHERE deployment_id = ? AND revision = ?",
    )
    .bind(id)
    .bind(serde_json::to_string(timing)?)
    .bind(timing.next_after(None))
    .bind(&request.deployment_id)
    .bind(request.revision)
    .execute(&mut *db)
    .await?;
    sqlx::query("INSERT INTO server_schedules (schedule_id, deployment_id) VALUES (?, ?)")
        .bind(id)
        .bind(&request.deployment_id)
        .execute(&mut *db)
        .await?;
    Ok(())
}

/// Schedules of a deployment, whatever their timing.
pub async fn schedule_ids(db: &mut SqliteConnection, deployment_id: &str) -> Result<Vec<String>> {
    Ok(sqlx::query_scalar(
        "SELECT schedule_id FROM server_schedules WHERE deployment_id = ? ORDER BY schedule_id",
    )
    .bind(deployment_id)
    .fetch_all(db)
    .await?)
}

async fn cancel_pending(db: &mut SqliteConnection, deployment_id: &str, code: &str) -> Result<()> {
    // A resume may precede the launcher's admission check. Cancel the
    // reservation in this transaction, preserving runs already admitted.
    sqlx::query(
        "UPDATE server_departures SET state = 'failed', code = ?
             WHERE deployment_id = ? AND state = 'reserved' AND system_id IS NULL",
    )
    .bind(code)
    .bind(deployment_id)
    .execute(db)
    .await?;
    Ok(())
}

/// Remove the schedules of a deployment and tell whether it had any. The results
/// of their departures and the runs remain.
pub async fn clear_schedules(db: &mut SqliteConnection, deployment_id: &str) -> Result<bool> {
    let removed = sqlx::query(
        "DELETE FROM architect_launch_schedules WHERE id IN
             (SELECT schedule_id FROM server_schedules WHERE deployment_id = ?)",
    )
    .bind(deployment_id)
    .execute(&mut *db)
    .await?;
    if removed.rows_affected() > 0 {
        cancel_pending(db, deployment_id, "SCHEDULE_CANCELLED").await?;
    }
    Ok(removed.rows_affected() > 0)
}

/// Close or open the departures of a deployment. `false` if it was already so.
pub async fn set_suspended(
    db: &mut SqliteConnection,
    deployment_id: &str,
    suspended: bool,
) -> Result<bool> {
    let (from, to) = if suspended {
        ("enabled", "suspended")
    } else {
        ("suspended", "enabled")
    };
    let changed = sqlx::query(
        "UPDATE server_deployments SET state = ? WHERE deployment_id = ? AND state = ?",
    )
    .bind(to)
    .bind(deployment_id)
    .bind(from)
    .execute(&mut *db)
    .await?;
    if suspended && changed.rows_affected() == 1 {
        cancel_pending(db, deployment_id, "deployment_suspended").await?;
    }
    Ok(changed.rows_affected() == 1)
}

/// Receipt of a local command, in the same transaction as the schedule.
pub async fn record_schedule(
    db: &mut SqliteConnection,
    request: &ScheduleRequest,
    id: &str,
    now: i64,
) -> Result<()> {
    let receipt = json!({ "schedule_id": id, "code": null });
    request.operation()?.insert(db, Some(receipt), now).await
}

/// Identity that the mandate must match, and the last validation of the rights.
pub async fn scope(
    db: &mut SqliteConnection,
    deployment_id: &str,
    revision: i64,
    plan_sha256: &str,
) -> Result<(MandateScope, i64)> {
    let row = sqlx::query(
        "SELECT account_id, instance_id, space_id, rights_validated_at_ms FROM server_space",
    )
    .fetch_one(db)
    .await?;
    Ok((
        MandateScope {
            account_id: row.try_get("account_id")?,
            instance_id: row.try_get("instance_id")?,
            space_id: row.try_get("space_id")?,
            deployment_id: deployment_id.to_owned(),
            deployment_revision: u64::try_from(revision)
                .map_err(|_| refusal("validation_failed", "revision"))?,
            plan_sha256: plan_sha256.to_owned(),
        },
        row.try_get("rights_validated_at_ms")?,
    ))
}

/// Run to record, with its operation if it has one, in the transaction of the engine.
pub struct NewRun<'a> {
    pub cause: &'a Cause,
    pub system_id: &'a str,
    pub blueprint_id: &'a str,
    pub number: i64,
    pub snapshot_id: &'a str,
    pub folder: &'a str,
    pub now: i64,
}

impl NewRun<'_> {
    pub async fn insert(&self, db: &mut SqliteConnection) -> Result<()> {
        let operation = self.cause.operation()?;
        if let Some(operation) = &operation {
            operation.insert(db, None, self.now).await?;
        }
        sqlx::query(
            "INSERT INTO architect_launch_runs
             (system_id, blueprint_id, number, retained_snapshot_id, working_folder,
              owns_working_folder, configuration_json)
             VALUES (?, ?, ?, ?, ?, 1, '{}')",
        )
        .bind(self.system_id)
        .bind(self.blueprint_id)
        .bind(self.number)
        .bind(self.snapshot_id)
        .bind(self.folder)
        .execute(&mut *db)
        .await?;
        sqlx::query(
            "INSERT INTO architect_version_uses (kind, owner_id, blueprint_id, number)
             VALUES ('execution', ?, ?, ?)",
        )
        .bind(self.system_id)
        .bind(self.blueprint_id)
        .bind(self.number)
        .execute(&mut *db)
        .await?;
        sqlx::query(
            "INSERT INTO server_runs
             (system_id, deployment_id, revision, operation_id, started_at_ms)
             VALUES (?, ?, ?, ?, ?)",
        )
        .bind(self.system_id)
        .bind(self.cause.deployment_id())
        .bind(self.cause.revision()?)
        .bind(operation.map(|operation| operation.id))
        .bind(self.now)
        .execute(db)
        .await?;
        Ok(())
    }
}

pub async fn is_recorded(db: &mut SqliteConnection, system_id: &str) -> Result<bool> {
    Ok(
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM server_runs WHERE system_id = ?)")
            .bind(system_id)
            .fetch_one(db)
            .await?,
    )
}

pub async fn has_ended(db: &mut SqliteConnection, system_id: &str) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM server_runs
         WHERE system_id = ? AND ended_at_ms IS NOT NULL)",
    )
    .bind(system_id)
    .fetch_one(db)
    .await?)
}

/// Give an accepted operation its final receipt: the one of the contract for a
/// remote author, a short one for a local command. `failed` gives the reason and
/// the time of a start that failed after the run was recorded.
pub async fn settle(
    db: &mut SqliteConnection,
    operation_id: &str,
    system_id: &str,
    failed: Option<(&EngineFailure, i64)>,
) -> Result<()> {
    let receipt = match recorded_launch(db, operation_id).await {
        Ok(Some(RecordedLaunch::Started { applied, .. })) => match failed {
            None => json!(applied),
            Some((error, now)) => json!(rejected(applied, error, now).map_err(refused)?),
        },
        Err(Code("operation_conflict")) => {
            let code = failed.map(|(error, _)| error.code.as_str());
            json!({ "system_id": system_id, "code": code })
        }
        // Already settled, or never recorded.
        Ok(_) => return Ok(()),
        Err(code) => return Err(refused(code)),
    };
    sqlx::query(
        "UPDATE server_operations SET state = ?, receipt_json = ?
         WHERE operation_id = ? AND kind = ? AND state = 'accepted'",
    )
    .bind(if failed.is_none() {
        "succeeded"
    } else {
        "failed"
    })
    .bind(receipt.to_string())
    .bind(operation_id)
    .bind(KIND)
    .execute(db)
    .await?;
    Ok(())
}

/// Receipt of a run that was recorded and closed without starting its work.
fn rejected(applied: Receipt, error: &EngineFailure, now: i64) -> Check<Receipt> {
    // A clock set back must not end the operation before it was recorded.
    let end = now.max(millis(&applied.recorded_at)?);
    Ok(Receipt {
        state: ReceiptState::Rejected,
        completed_at: Some(timestamp(end)?),
        result: Value::Null,
        failure: Some(final_failure(error).wire().to_owned()),
        ..applied
    })
}

/// Record the end of the runs that the engine finished or no longer owns. A run
/// with a verdict still counts while one of its workers has not stopped.
pub async fn end_finished(db: &mut SqliteConnection, now: i64) -> Result<u64> {
    let ended = sqlx::query(
        "UPDATE server_runs AS s SET ended_at_ms = max(s.started_at_ms, coalesce(
             (SELECT max(i.finished_at_ms) FROM operate_inbox_runs i
              WHERE i.system_id = s.system_id), ?))
         WHERE s.ended_at_ms IS NULL AND EXISTS (
             SELECT 1 FROM engine_start030_requests q JOIN engine_flow030_runs r
                 ON r.system_id = q.system_id AND r.invocation_id = q.invocation_id
             WHERE q.system_id = s.system_id AND (
                 (json_extract(r.state_json, '$.verdict') IS NOT NULL
                  AND NOT EXISTS (SELECT 1 FROM json_each(r.state_json, '$.activations') a
                                  WHERE json_extract(a.value, '$.physical')))
                 OR NOT EXISTS (SELECT 1 FROM engine_flow030_owners o
                                WHERE o.system_id = r.system_id AND o.status = 'live')))",
    )
    .bind(now)
    .execute(db)
    .await?;
    Ok(ended.rows_affected())
}
