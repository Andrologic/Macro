//! Rows of publications and deployments. The caller owns every transaction.
//!
//! Two gaps of the shared schema are filled without a new table. The plan and
//! the mandate of a revision are kept in its immutable `configuration_json`,
//! and a receipt of the contract is kept whole in `server_operations`.
use super::{check, staging::Artifact, unavailable};
use crate::connect::{
    canonical::canonical_json,
    identity::Binding,
    receipt::{Receipt, ReceiptState},
    Check, Code,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{Row, SqliteConnection};

/// A server has no draft. This identifier has no directory.
const NO_DRAFT: &str = "00000000-0000-0000-0000-000000000000";

impl From<sqlx::Error> for Code {
    /// After a commit, the outcome is unknown. The same operation finds it.
    fn from(_: sqlx::Error) -> Self {
        unavailable()
    }
}

/// `configuration_json` of a revision. It holds no secret.
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Installed {
    pub format: String,
    pub configuration: Value,
    pub plan: Value,
    /// Mandate as issued with this revision. Later renewals are not here.
    pub mandate: Value,
    /// Exact name of the approved default model, when an agent uses it. The plan
    /// has no field for it and only shows the provider, the model and the address.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
}

pub(super) const INSTALLED: &str = "macro-server-deployment/1";

pub(super) struct Deployment {
    pub system_key: String,
    pub suspended: bool,
    pub mandate_active: bool,
    pub revision: i64,
    pub blueprint_id: String,
    pub installed: Installed,
}

/// The space is associated with exactly this instance and nothing holds it.
/// Return the latest time it recorded.
pub(super) async fn check_space(db: &mut SqliteConnection, binding: &Binding) -> Check<i64> {
    let row = sqlx::query(
        "SELECT hold, clock_floor_ms, space_id = ? AND account_id IS ? AND instance_id IS ? AS bound
         FROM server_space WHERE singleton = 1",
    )
    .bind(&binding.space_id)
    .bind(&binding.account_id)
    .bind(&binding.instance_id)
    .fetch_one(db)
    .await?;
    check(row.try_get("bound")?, "not_found")?;
    check(row.try_get::<&str, _>("hold")? == "none", "unavailable")?;
    Ok(row.try_get("clock_floor_ms")?)
}

/// Key of the approved origin. A name alone never identifies a system.
pub(super) fn system_key(source: &Value) -> Check<String> {
    canonical_json(&json!([source["library_id"], source["system_id"]]))
}

// Rights and publications share one operation namespace per instance. Check
// again inside the write transaction, since staging can outlive a rights change.
pub(super) async fn check_connect_id(db: &mut SqliteConnection, id: &str) -> Check {
    let taken: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM server_connect_receipts
         WHERE instance_id = (SELECT instance_id FROM server_space WHERE singleton = 1)
           AND operation_id = ?)",
    )
    .bind(id)
    .fetch_one(db)
    .await?;
    check(!taken, "operation_conflict")
}

/// Operations of the contract that share the rules of a receipt.
#[derive(Clone, Copy, PartialEq)]
pub(super) enum Family {
    Publication,
    /// Schedule and suspension of a deployment.
    Schedule,
}

/// Receipt of an operation of this family. An identifier used for something else
/// is a conflict.
pub(super) async fn receipt(
    db: &mut SqliteConnection,
    family: Family,
    id: &str,
) -> Check<Option<Receipt>> {
    check_connect_id(db, id).await?;
    let row = sqlx::query(
        "SELECT o.kind, o.receipt_json, s.account_id, s.instance_id
         FROM server_operations o CROSS JOIN server_space s
         WHERE o.operation_id = ? AND s.singleton = 1",
    )
    .bind(id)
    .fetch_optional(db)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let kind: &str = row.try_get("kind")?;
    let expected = match family {
        Family::Publication => kind.starts_with("publication."),
        Family::Schedule => matches!(
            kind,
            "schedule.create" | "schedule.clear" | "deployment.suspend" | "deployment.resume"
        ),
    };
    check(expected, "operation_conflict")?;
    let receipt: Option<&str> = row.try_get("receipt_json")?;
    let receipt: Value = receipt
        .and_then(|text| serde_json::from_str(text).ok())
        .ok_or_else(unavailable)?;
    // A local command creates schedules under the same kind, with its own receipt.
    let local = family == Family::Schedule && receipt.get("instance_id").is_none();
    check(!local, "operation_conflict")?;
    let receipt: Receipt = serde_json::from_value(receipt).map_err(|_| unavailable())?;
    // Restoration retains history. A former operation still reserves its ID,
    // but its receipt cannot be read or replayed by the replacement instance.
    let account: Option<&str> = row.try_get("account_id")?;
    let instance: Option<&str> = row.try_get("instance_id")?;
    check(
        account == Some(receipt.actor.account_id.as_str())
            && instance.is_some()
            && instance == receipt.instance_id.as_deref(),
        "operation_conflict",
    )?;
    Ok(Some(receipt))
}

pub(super) async fn record(
    db: &mut SqliteConnection,
    receipt: &Receipt,
    target: &str,
    now: i64,
) -> Check {
    check_connect_id(db, &receipt.operation_id).await?;
    let text = |value: &Value| value.as_str().map(str::to_owned).ok_or_else(unavailable);
    sqlx::query(
        "INSERT INTO server_operations
         (operation_id, actor_id, kind, target_id, params_sha256, state, receipt_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&receipt.operation_id)
    .bind(canonical_json(&json!(receipt.actor))?)
    .bind(text(&json!(receipt.operation))?)
    .bind(target)
    .bind(&receipt.parameters_sha256)
    .bind(match receipt.state {
        ReceiptState::Applied => "succeeded",
        ReceiptState::Rejected => "failed",
        ReceiptState::Pending | ReceiptState::Unknown => return Err(unavailable()),
    })
    .bind(json!(receipt).to_string())
    .bind(now)
    .execute(db)
    .await?;
    Ok(())
}

/// Whether the reception was confirmed to its author.
pub(super) async fn begun(db: &mut SqliteConnection, publication: &str) -> Check<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM server_operations
         WHERE kind = 'publication.begin' AND target_id = ? AND state = 'succeeded')",
    )
    .bind(publication)
    .fetch_one(db)
    .await?)
}

/// Final state of a publication. SQLite decides, even if a stop prevented the
/// files from following.
pub(super) async fn outcome(
    db: &mut SqliteConnection,
    publication: &str,
) -> Check<Option<&'static str>> {
    let kind: Option<String> = sqlx::query_scalar(
        "SELECT kind FROM server_operations
         WHERE kind IN ('publication.confirm', 'publication.abort') AND state = 'succeeded'
           AND json_extract(receipt_json, '$.result.publication_id') = ? LIMIT 1",
    )
    .bind(publication)
    .fetch_optional(db)
    .await?;
    Ok(kind.map(|kind| match kind.as_str() {
        "publication.confirm" => "confirmed",
        _ => "aborted",
    }))
}

/// Deployment in service. A removed one does not count.
pub(super) async fn deployment(db: &mut SqliteConnection, id: &str) -> Check<Option<Deployment>> {
    let row = sqlx::query(
        "SELECT d.system_key, d.state, d.mandate, d.active_revision, r.blueprint_id,
                r.configuration_json
         FROM server_deployments d JOIN server_deployment_revisions r
           ON r.deployment_id = d.deployment_id AND r.revision = d.active_revision
         WHERE d.deployment_id = ? AND d.state <> 'removed'",
    )
    .bind(id)
    .fetch_optional(db)
    .await?;
    row.map(|row| {
        Ok(Deployment {
            system_key: row.try_get("system_key")?,
            suspended: row.try_get::<&str, _>("state")? == "suspended",
            mandate_active: row.try_get::<&str, _>("mandate")? == "active",
            revision: row.try_get("active_revision")?,
            blueprint_id: row.try_get("blueprint_id")?,
            installed: serde_json::from_str(row.try_get("configuration_json")?)
                .map_err(|_| unavailable())?,
        })
    })
    .transpose()
}

pub(super) async fn is_deployed(db: &mut SqliteConnection, system_key: &str) -> Check<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM server_deployments
         WHERE system_key = ? AND state <> 'removed')",
    )
    .bind(system_key)
    .fetch_one(db)
    .await?)
}

/// Generation of an MCP connection, or `None` when its secret cannot be used.
/// The outer option is empty when the connection does not exist.
pub(super) async fn connection(db: &mut SqliteConnection, id: &str) -> Check<Option<Option<i64>>> {
    let row = sqlx::query(
        "SELECT state = 'active' AS active, generation FROM server_connections
         WHERE connection_id = ? AND class = 'mcp'",
    )
    .bind(id)
    .fetch_optional(db)
    .await?;
    row.map(|row| {
        let generation = row.try_get("generation")?;
        Ok(row.try_get::<bool, _>("active")?.then_some(generation))
    })
    .transpose()
}

/// Library entry of a system, kept when its deployment is removed.
pub(super) async fn blueprint(db: &mut SqliteConnection, source: &Value) -> Check<Option<String>> {
    Ok(sqlx::query_scalar(
        "SELECT b.id FROM architect_blueprints b JOIN architect_projects p ON p.id = b.project_id
         WHERE p.source_project_id = ? AND b.source_id = ?",
    )
    .bind(source["library_id"].as_str())
    .bind(source["system_id"].as_str())
    .fetch_optional(db)
    .await?)
}

/// Artifact of this version, if it is already kept. The same number with another content is
/// refused, because a version never changes.
pub(super) async fn kept_version(
    db: &mut SqliteConnection,
    blueprint: &str,
    plan: &Value,
) -> Check<Option<Artifact>> {
    let row = sqlx::query(
        "SELECT v.artifact_id, v.archive_sha256,
                (SELECT json_extract(r.configuration_json, '$.plan.version.settings_sha256')
                 FROM server_deployment_revisions r
                 WHERE r.blueprint_id = v.blueprint_id AND r.number = v.number LIMIT 1)
                AS settings_sha256
         FROM architect_versions v WHERE v.blueprint_id = ? AND v.number = ?",
    )
    .bind(blueprint)
    .bind(plan["source"]["version"].as_i64())
    .fetch_optional(db)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    for column in ["archive_sha256", "settings_sha256"] {
        let stored: Option<&str> = row.try_get(column)?;
        check(
            stored.is_some() && stored == plan["version"][column].as_str(),
            "integrity_failed",
        )?;
    }
    Ok(Some(Artifact {
        blueprint_id: blueprint.to_owned(),
        artifact_id: row.try_get("artifact_id")?,
    }))
}

pub(super) async fn uses_artifact(db: &mut SqliteConnection, artifact: &Artifact) -> Check<bool> {
    Ok(
        sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM architect_versions WHERE artifact_id = ?)",
        )
        .bind(&artifact.artifact_id)
        .fetch_one(db)
        .await?,
    )
}

/// Keep timing, suspension and any existing run links unchanged.
pub(super) async fn retarget_schedule(
    db: &mut SqliteConnection,
    deployment: &str,
    blueprint: &str,
    version: i64,
) -> Check<bool> {
    Ok(sqlx::query(
        "UPDATE architect_launch_schedules SET number = ? WHERE blueprint_id = ?
            AND id IN (SELECT schedule_id FROM server_schedules WHERE deployment_id = ?)",
    )
    .bind(version)
    .bind(blueprint)
    .bind(deployment)
    .execute(db)
    .await?
    .rows_affected()
        > 0)
}

/// Keep a copied version. `uuid` names the project if it is new.
pub(super) async fn keep_version(
    db: &mut SqliteConnection,
    artifact: &Artifact,
    plan: &Value,
    uuid: &str,
    at: &str,
) -> Check {
    let (source, number) = (&plan["source"], plan["source"]["version"].as_i64());
    let (library, system) = (source["library_id"].as_str(), source["system_id"].as_str());
    sqlx::query(
        "INSERT INTO architect_projects (id, name, source_project_id) VALUES (?, ?, ?)
         ON CONFLICT (source_project_id) DO NOTHING",
    )
    .bind(uuid)
    .bind(library)
    .bind(library)
    .execute(&mut *db)
    .await?;
    sqlx::query(
        "INSERT INTO architect_blueprints
         (id, project_id, name, last_number, artifact_id, storage_state, source_id)
         SELECT ?, id, ?, ?, ?, 'recovery', ? FROM architect_projects WHERE source_project_id = ?
         ON CONFLICT (id) DO UPDATE SET last_number = max(last_number, excluded.last_number)",
    )
    .bind(&artifact.blueprint_id)
    .bind(system)
    .bind(number)
    .bind(NO_DRAFT)
    .bind(system)
    .bind(library)
    .execute(&mut *db)
    .await?;
    sqlx::query(
        "INSERT INTO architect_versions
         (blueprint_id, number, revision, artifact_id, storage_state, archive_sha256, created_at)
         VALUES (?, ?, 1, ?, 'archive', ?, ?)",
    )
    .bind(&artifact.blueprint_id)
    .bind(number)
    .bind(&artifact.artifact_id)
    .bind(plan["version"]["archive_sha256"].as_str())
    .bind(at)
    .execute(&mut *db)
    .await?;
    Ok(())
}

/// Replace the active revision. A suspension is kept, and nothing is started.
pub(super) async fn activate(
    db: &mut SqliteConnection,
    system_key: &str,
    blueprint: &str,
    plan_sha256: &str,
    installed: &Installed,
) -> Check {
    let plan = &installed.plan;
    let deployment = plan["deployment"]["deployment_id"].as_str();
    let revision = plan["deployment"]["next_revision"].as_i64();
    sqlx::query(
        "INSERT INTO server_deployments (deployment_id, system_key, mandate, active_revision)
         VALUES (?, ?, 'active', ?)
         ON CONFLICT (deployment_id) DO UPDATE
         SET mandate = 'active', active_revision = excluded.active_revision",
    )
    .bind(deployment)
    .bind(system_key)
    .bind(revision)
    .execute(&mut *db)
    .await?;
    sqlx::query(
        "INSERT INTO server_deployment_revisions
         (deployment_id, revision, blueprint_id, number, plan_sha256, configuration_json)
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(deployment)
    .bind(revision)
    .bind(blueprint)
    .bind(plan["source"]["version"].as_i64())
    .bind(plan_sha256)
    .bind(json!(installed).to_string())
    .execute(&mut *db)
    .await?;
    // Connect renewals and the planner share the current mandate. The issued
    // copy remains immutable in the revision, including after a renewal.
    let mandate: crate::connect::mandate::Mandate =
        serde_json::from_value(installed.mandate.clone()).map_err(|_| unavailable())?;
    mandate.check()?;
    // A replacement after local revocation must also retire the old Connect
    // agreement. Otherwise it could mask a later revocation of the new one.
    sqlx::query(
        "UPDATE server_mandates SET revoked_at = ?
                 WHERE instance_id = ? AND deployment_id = ? AND mandate_id <> ?
                   AND revoked_at IS NULL",
    )
    .bind(&mandate.validated_at)
    .bind(&mandate.instance_id)
    .bind(&mandate.deployment_id)
    .bind(&mandate.mandate_id)
    .execute(&mut *db)
    .await?;
    let result = sqlx::query(
        "INSERT INTO server_mandates
           (instance_id, mandate_id, revision, deployment_id, deployment_revision,
            plan_sha256, validated_at, expires_at, applied_through_sequence)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(instance_id, mandate_id) DO UPDATE SET
            revision = excluded.revision, deployment_revision = excluded.deployment_revision,
            plan_sha256 = excluded.plan_sha256, validated_at = excluded.validated_at,
            expires_at = excluded.expires_at, applied_through_sequence = excluded.applied_through_sequence
         WHERE server_mandates.deployment_id = excluded.deployment_id
           AND server_mandates.revision + 1 = excluded.revision
           AND server_mandates.revoked_at IS NULL")
        .bind(mandate.instance_id).bind(mandate.mandate_id).bind(mandate.revision)
        .bind(mandate.deployment_id).bind(mandate.deployment_revision).bind(mandate.plan_sha256)
        .bind(mandate.validated_at).bind(mandate.expires_at).bind(mandate.applied_through_sequence)
        .execute(&mut *db).await?;
    check(result.rows_affected() == 1, "mandate_revoked")?;
    for used in plan["connections"].as_array().into_iter().flatten() {
        let (component, id) = (used["component"].as_str(), used["connection_id"].as_str());
        // A component may use several connections. `@` is in neither name.
        let slot = format!(
            "{}@{}",
            component.unwrap_or_default(),
            id.unwrap_or_default()
        );
        sqlx::query("INSERT INTO server_revision_connections VALUES (?, ?, ?, ?)")
            .bind(deployment)
            .bind(revision)
            .bind(slot)
            .bind(id)
            .execute(&mut *db)
            .await?;
    }
    Ok(())
}

/// Never let a later start accept an earlier time.
pub(super) async fn advance_clock(db: &mut SqliteConnection, now: i64) -> Check {
    sqlx::query("UPDATE server_space SET clock_floor_ms = max(clock_floor_ms, ?)")
        .bind(now)
        .execute(db)
        .await?;
    Ok(())
}
