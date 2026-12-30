//! Receipt of a launch requested through Connect, read from its rows.
//!
//! An accepted operation has no receipt in the schema, but its rows are enough to
//! give one: the author, the date, the digest of the parameters and the run.
use crate::{
    connect::{
        canonical::{parameters_digest, timestamp},
        operation::Operation,
        receipt::{Receipt, ReceiptState},
        Check, Code,
    },
    deployment::{check, unavailable},
};
use serde_json::{json, Value};
use sqlx::{Row, SqliteConnection};

/// What the space knows about a launch.
pub(crate) enum RecordedLaunch {
    /// Final receipt, or an outcome that nothing here can settle.
    Settled(Receipt),
    /// The run is recorded without a final receipt: its start is not over, or the
    /// receipt could not be written.
    Started { pending: Receipt, applied: Receipt },
}

impl RecordedLaunch {
    /// Receipt once no start of this operation is in progress.
    pub fn concluded(self) -> Receipt {
        match self {
            Self::Settled(receipt)
            | Self::Started {
                applied: receipt, ..
            } => receipt,
        }
    }
}

/// Launch recorded under this identifier for the associated instance. Any other
/// use of the identifier is a conflict, as is the launch of a local command.
pub(crate) async fn recorded_launch(
    db: &mut SqliteConnection,
    id: &str,
) -> Check<Option<RecordedLaunch>> {
    let row = sqlx::query(
        "SELECT o.kind = 'run.launch' AS launch, o.actor_id, o.target_id, o.params_sha256, o.state,
                o.receipt_json, o.created_at_ms, s.account_id, s.instance_id, r.system_id,
                r.revision, r.started_at_ms
         FROM server_operations o CROSS JOIN server_space s
         LEFT JOIN server_runs r ON r.operation_id = o.operation_id
         WHERE o.operation_id = ? AND s.singleton = 1",
    )
    .bind(id)
    .fetch_optional(&mut *db)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let conflict = || Code("operation_conflict");
    check(row.try_get("launch")?, "operation_conflict")?;
    let account: Option<String> = row.try_get("account_id")?;
    let instance: Option<String> = row.try_get("instance_id")?;
    // Restoration retains history, without the instance that wrote it.
    let (Some(account), Some(instance)) = (account, instance) else {
        return Err(conflict());
    };
    let state: &str = row.try_get("state")?;
    if matches!(state, "succeeded" | "failed") {
        let stored: Value =
            serde_json::from_str(row.try_get("receipt_json")?).map_err(|_| unavailable())?;
        check(stored.get("instance_id").is_some(), "operation_conflict")?;
        let receipt: Receipt = serde_json::from_value(stored).map_err(|_| unavailable())?;
        check(
            receipt.actor.account_id == account && receipt.instance_id == Some(instance),
            "operation_conflict",
        )?;
        return Ok(Some(RecordedLaunch::Settled(receipt)));
    }
    // The author of a local command is not a device.
    let actor = serde_json::from_str(row.try_get("actor_id")?).map_err(|_| conflict())?;
    let (deployment, digest): (&str, String) =
        (row.try_get("target_id")?, row.try_get("params_sha256")?);
    let revisions: Vec<i64> = sqlx::query_scalar(
        "SELECT revision FROM server_deployment_revisions WHERE deployment_id = ?",
    )
    .bind(deployment)
    .fetch_all(&mut *db)
    .await?;
    // The digest covers the account and the instance, which no column holds.
    let mut own = false;
    for revision in revisions {
        own |= digest
            == parameters_digest(&json!({
                "account_id": account,
                "instance_id": instance,
                "operation": Operation::RunLaunch,
                "body": { "deployment_id": deployment, "expected_revision": revision },
            }))?;
    }
    check(own, "operation_conflict")?;
    let pending = Receipt {
        operation_id: id.to_owned(),
        operation: Operation::RunLaunch,
        actor,
        instance_id: Some(instance),
        parameters_sha256: digest,
        state: ReceiptState::Pending,
        recorded_at: timestamp(row.try_get("created_at_ms")?)?,
        completed_at: None,
        result: Value::Null,
        failure: None,
    };
    if state == "unknown" {
        return Ok(Some(RecordedLaunch::Settled(Receipt {
            state: ReceiptState::Unknown,
            ..pending
        })));
    }
    // An accepted operation is always committed with its run.
    let run: Option<String> = row.try_get("system_id")?;
    let run = run.ok_or_else(unavailable)?;
    let applied = Receipt {
        state: ReceiptState::Applied,
        completed_at: Some(timestamp(row.try_get("started_at_ms")?)?),
        result: json!({
            "run_id": run,
            "deployment_id": deployment,
            "deployment_revision": row.try_get::<i64, _>("revision")?,
        }),
        ..pending.clone()
    };
    Ok(Some(RecordedLaunch::Started { pending, applied }))
}
