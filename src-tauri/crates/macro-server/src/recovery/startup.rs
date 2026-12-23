//! Reconciliation of receipts and runs, at every start.
use super::{now_ms, Result};
use crate::store::SpaceStore;
use serde_json::json;
use sqlx::SqliteConnection;

/// Operation accepted before the stop, whose run exists. The run was created
/// once, so only its receipt is missing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StartedOperation {
    pub operation_id: String,
    pub system_id: String,
}

/// What the previous process left unfinished.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StartupReport {
    /// The space is on hold: no departure is allowed.
    pub on_hold: bool,
    /// Runs that stopped without a verdict. To show in Operate, never restarted.
    pub interrupted_runs: Vec<String>,
    /// Operations without a receipt nor a run. Their effect must be checked
    /// before any new attempt. Repeating one returns this state.
    pub uncertain_operations: Vec<String>,
    /// Operations that still need the receipt of their run.
    pub started_operations: Vec<StartedOperation>,
}

/// Bring the receipts and the runs of the server in line with the engine.
///
/// Call it once per start, after the engine recovered or interrupted its own
/// runs, and before the scheduler or Connect accepts anything. A run that the
/// engine still owns is left open. Nothing is launched or repeated.
pub async fn reconcile(store: &SpaceStore) -> Result<StartupReport> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let (on_hold, floor): (bool, i64) =
        sqlx::query_as("SELECT hold <> 'none', clock_floor_ms FROM server_space")
            .fetch_one(&mut *tx)
            .await?;
    let ended: Vec<(String, bool, Option<i64>)> = sqlx::query_as(
        "SELECT s.system_id, json_extract(r.state_json, '$.verdict') IS NULL,
                (SELECT max(i.finished_at_ms) FROM operate_inbox_runs i
                 WHERE i.system_id = r.system_id AND i.invocation_id = r.invocation_id)
         FROM server_runs s
         JOIN engine_start030_requests q ON q.system_id = s.system_id
         JOIN engine_flow030_runs r
             ON r.system_id = q.system_id AND r.invocation_id = q.invocation_id
         WHERE s.ended_at_ms IS NULL
           AND (json_extract(r.state_json, '$.verdict') IS NOT NULL
                OR NOT EXISTS (SELECT 1 FROM engine_flow030_owners o
                               WHERE o.system_id = r.system_id AND o.status = 'live'))
         ORDER BY s.system_id",
    )
    .fetch_all(&mut *tx)
    .await?;
    let now = now_ms().max(floor);
    let mut report = StartupReport {
        on_hold,
        ..StartupReport::default()
    };
    for (system_id, interrupted, finished_at_ms) in ended {
        sqlx::query(
            "UPDATE server_runs SET ended_at_ms = max(started_at_ms, ?) WHERE system_id = ?",
        )
        .bind(finished_at_ms.unwrap_or(now))
        .bind(&system_id)
        .execute(&mut *tx)
        .await?;
        if interrupted {
            report.interrupted_runs.push(system_id);
        }
    }
    report.uncertain_operations = mark_uncertain(&mut tx, false).await?;
    let started: Vec<(String, String)> = sqlx::query_as(
        "SELECT o.operation_id, r.system_id FROM server_operations o
         JOIN server_runs r ON r.operation_id = o.operation_id
         WHERE o.state = 'accepted' ORDER BY o.rowid",
    )
    .fetch_all(&mut *tx)
    .await?;
    report.started_operations = started
        .into_iter()
        .map(|(operation_id, system_id)| StartedOperation {
            operation_id,
            system_id,
        })
        .collect();
    tx.commit().await?;
    Ok(report)
}

/// Give every operation without an outcome the state `unknown`, so that a
/// repetition finds it instead of running it again. Those with a run are kept
/// apart unless `with_runs`.
pub(super) async fn mark_uncertain(
    connection: &mut SqliteConnection,
    with_runs: bool,
) -> Result<Vec<String>> {
    let mut operations: Vec<String> = sqlx::query_scalar(
        "UPDATE server_operations SET state = 'unknown', receipt_json = ?
         WHERE state = 'accepted'
           AND (? OR NOT EXISTS (SELECT 1 FROM server_runs r
                                 WHERE r.operation_id = server_operations.operation_id))
         RETURNING operation_id",
    )
    .bind(json!({ "code": "OUTCOME_UNKNOWN" }).to_string())
    .bind(with_runs)
    .fetch_all(connection)
    .await?;
    operations.sort();
    Ok(operations)
}
