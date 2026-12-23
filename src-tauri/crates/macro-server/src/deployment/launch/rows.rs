//! Rows of a launch. The caller owns every transaction.
use super::{refusal, refused, Cause, LaunchRequest, Launched, KIND};
use crate::{
    connect::canonical::{canonical_json, sha256_hex},
    deployment::store,
};
use argentic_runtime::persistence::Result;
use macro_engine::schedule::MandateScope;
use serde_json::{json, Value};
use sqlx::{Row, SqliteConnection};

impl LaunchRequest {
    /// Digest of what the operation asks for, without its identifier.
    fn parameters(&self) -> Result<String> {
        let parameters = json!({
            "deployment_id": self.deployment_id,
            "revision": self.revision,
        });
        Ok(sha256_hex(
            canonical_json(&parameters).map_err(refused)?.as_bytes(),
        ))
    }
}

/// Answer of an operation already recorded, or `None` for a new one. The same
/// identifier with another author or another request is a conflict.
pub async fn replay(
    db: &mut SqliteConnection,
    request: &LaunchRequest,
) -> Result<Option<Result<Launched>>> {
    store::check_connect_id(db, &request.operation_id)
        .await
        .map_err(refused)?;
    let row = sqlx::query(
        "SELECT o.kind = ? AND o.actor_id = ? AND o.target_id = ? AND o.params_sha256 = ? AS same,
                o.state, json_extract(o.receipt_json, '$.code') AS code, r.system_id
         FROM server_operations o LEFT JOIN server_runs r USING (operation_id)
         WHERE o.operation_id = ?",
    )
    .bind(KIND)
    .bind(&request.actor_id)
    .bind(&request.deployment_id)
    .bind(request.parameters()?)
    .bind(&request.operation_id)
    .fetch_optional(db)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    if !row.try_get::<bool, _>("same")? {
        return Err(refusal("operation_conflict", "operation"));
    }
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

/// Identity that the mandate must match, and the last validation of the rights.
pub async fn scope(
    db: &mut SqliteConnection,
    cause: &Cause,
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
            deployment_id: cause.deployment_id().to_owned(),
            deployment_revision: u64::try_from(cause.revision()?)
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
        let operation_id = match self.cause {
            Cause::Request(request) => {
                self.insert_operation(db, request).await?;
                Some(&request.operation_id)
            }
            Cause::Deadline { .. } => None,
        };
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
        .bind(operation_id)
        .bind(self.now)
        .execute(db)
        .await?;
        Ok(())
    }

    async fn insert_operation(
        &self,
        db: &mut SqliteConnection,
        request: &LaunchRequest,
    ) -> Result<()> {
        sqlx::query(
            "INSERT INTO server_operations
             (operation_id, actor_id, kind, target_id, params_sha256, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(&request.operation_id)
        .bind(&request.actor_id)
        .bind(KIND)
        .bind(&request.deployment_id)
        .bind(request.parameters()?)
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

/// Give an accepted operation its final receipt.
pub async fn settle(
    db: &mut SqliteConnection,
    operation_id: &str,
    system_id: &str,
    code: Option<&str>,
) -> Result<()> {
    let receipt: Value = json!({ "system_id": system_id, "code": code });
    sqlx::query(
        "UPDATE server_operations SET state = ?, receipt_json = ?
         WHERE operation_id = ? AND kind = ? AND state = 'accepted'",
    )
    .bind(if code.is_none() {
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
