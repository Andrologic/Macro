use super::*;
use argentic_runtime::api::RuntimeProjectionScope030;
use sqlx::{Connection, Row};

/// Delete rows first. The existing startup sweep retries any filesystem
/// cleanup interrupted after the transaction commits.
pub(crate) async fn delete_run(
    pool: &SqlitePool,
    data: &Path,
    host: &Path,
    scope: RuntimeProjectionScope030,
) -> Result<()> {
    let lease = resources::launch_lease(host).await?;
    let archive_schema = schema_ready(pool).await?;
    delete_records(pool, &scope, archive_schema).await?;
    if archive_schema {
        resources::cleanup_locked(pool, data, host, lease)
            .await
            .map_err(|error| {
                tracing::warn!(code = %error.code, "Run removed; archive cleanup will be retried");
                failure(
                    "DELETE_CLEANUP_PENDING",
                    "run",
                    "Run deleted; resource cleanup is pending",
                )
            })?;
    }
    Ok(())
}

async fn delete_records(
    pool: &SqlitePool,
    scope: &RuntimeProjectionScope030,
    archive_schema: bool,
) -> Result<()> {
    let mut connection = pool.acquire().await?;
    let mut tx = connection.begin_with("BEGIN IMMEDIATE").await?;
    let system = &scope.system_start_id;
    let row = sqlx::query(
        "SELECT r.invocation_id,r.snapshot_id,r.source_json,
                (r.state_json ->> '$.verdict' IS NOT NULL OR
                 (r.plan_json ->> '$.versions.contract' IN ('agsdl-0.4.0', 'agsdl-0.5.0', 'agsdl-prototype-run-input') AND i.system_id IS NOT NULL))
                 AND NOT EXISTS(SELECT 1 FROM engine_stop_quarantine q WHERE q.system_id=r.system_id)
                 AND NOT EXISTS(SELECT 1 FROM json_each(r.state_json,'$.activations')
                                WHERE value ->> '$.physical'=1) AS finished
         FROM engine_flow030_runs r LEFT JOIN engine_flow030_interruptions i USING(system_id)
         WHERE r.system_id=?",
    )
    .bind(system)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else { return Ok(()) };
    let source: EngineSourceRevision = serde_json::from_str(row.try_get("source_json")?)?;
    if row.try_get::<String, _>("snapshot_id")? != scope.snapshot_id || source != scope.source {
        return Err(failure(
            "CORRELATION",
            "scope",
            "Delete target differs from the retained run",
        ));
    }
    if !row.try_get::<bool, _>("finished")? {
        return Err(failure(
            "RUN_NOT_FINISHED",
            "run",
            "The run has not finished",
        ));
    }

    sqlx::query("INSERT INTO operate_run_deletions(system_id, invocation_id) VALUES (?,?)")
        .bind(system)
        .bind(row.try_get::<String, _>("invocation_id")?)
        .execute(&mut *tx)
        .await?;
    if archive_schema {
        sqlx::query("DELETE FROM architect_launch_runs WHERE system_id=?")
            .bind(system)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query("DELETE FROM architect_version_uses WHERE kind='execution' AND owner_id=?")
        .bind(system)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM engine_ui_intents WHERE admission_system030_id=?")
        .bind(system)
        .execute(&mut *tx)
        .await?;
    let mut call_journals = vec!["engine_flow030_call_causes", "engine_flow030_call_recovery"];
    if sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema
         WHERE type='table' AND name='engine_flow030_private_mcp')",
    )
    .fetch_one(&mut *tx)
    .await?
    {
        call_journals.push("engine_flow030_private_mcp");
    }
    for table in call_journals {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "DELETE FROM {table} WHERE call_id IN
                 (SELECT call_id FROM engine_flow030_calls WHERE system_id=?)"
        )))
        .bind(system)
        .execute(&mut *tx)
        .await?;
    }
    for table in [
        "engine_flow030_interruption_clock",
        "engine_flow030_agent_mcp_http_intents",
        "engine_argentic_session_checkpoints",
        "engine_argentic_publication_intents",
        "engine_argentic_publication_summaries",
        "engine_argentic_usage",
    ] {
        if sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?)",
        )
        .bind(table)
        .fetch_one(&mut *tx)
        .await?
        {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "DELETE FROM {table} WHERE system_id=?"
            )))
            .bind(system)
            .execute(&mut *tx)
            .await?;
        }
    }
    if sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='engine_flow030_previous_owners')",
    )
    .fetch_one(&mut *tx)
    .await?
    {
        sqlx::query("DELETE FROM engine_flow030_previous_owners WHERE system_id=? AND invocation_id=?")
            .bind(system)
            .bind(row.try_get::<String, _>("invocation_id")?)
            .execute(&mut *tx)
            .await?;
    }
    // The engine's journals use explicit foreign keys; delete children first.
    // Operate's inbox and the transaction authorization cascade with the run.
    for table in [
        "engine_human_answer_ids",
        "engine_flow030_stop_resolutions",
        "engine_start030_entries",
        "engine_start030_requests",
        "engine_flow030_interruptions",
        "engine_flow030_owners",
        "engine_flow030_human_resolution_proofs",
        "engine_flow030_human_submissions",
        "engine_flow030_human_requests",
        "engine_flow030_clock_controls",
        "engine_flow030_clock_works",
        "engine_flow030_clock_events",
        "engine_flow030_clock",
        "engine_flow030_handoff_clock",
        "engine_flow030_route_content_receipts",
        "engine_flow030_route_content_contexts",
        "engine_flow030_route_source_attestations",
        "engine_flow030_work_checks",
        "engine_flow030_work_events",
        "engine_flow030_work_state",
        "engine_flow030_work_authorizations",
        "engine_flow030_work_admissions",
        "engine_flow030_call_diagnostics",
        "engine_flow030_calls",
        "engine_flow030_system_stop_requests",
        "engine_flow030_no_admissions",
        "engine_flow030_handoffs",
        "engine_flow030_occurrence_provenance",
        "engine_flow030_preparations",
        "engine_flow030_outbox",
        "engine_flow030_events",
        "engine_flow030_runs",
    ] {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "DELETE FROM {table} WHERE system_id=?"
        )))
        .bind(system)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

// The table and immutable trigger match Argentic. Macro's retention trigger
// additionally permits deletion of an explicitly authorized finished run.
pub(crate) const PREVIOUS_OWNER_RETENTION: &str = "CREATE TRIGGER engine_flow030_previous_owner_retained\nBEFORE DELETE ON engine_flow030_previous_owners\nWHEN NOT EXISTS (SELECT 1 FROM operate_run_deletions WHERE system_id=OLD.system_id AND invocation_id=OLD.invocation_id)\nBEGIN SELECT RAISE(ABORT,'retained previous flow owner'); END";
const PREVIOUS_OWNERS_TABLE: &str = "CREATE TABLE engine_flow030_previous_owners (\n    system_id TEXT NOT NULL, invocation_id TEXT NOT NULL,\n    owner_epoch TEXT NOT NULL, generation TEXT NOT NULL,\n    PRIMARY KEY(system_id, invocation_id, owner_epoch),\n    FOREIGN KEY(system_id, invocation_id) REFERENCES engine_flow030_runs(system_id, invocation_id)\n)";
const PREVIOUS_OWNER_IMMUTABLE: &str = "CREATE TRIGGER engine_flow030_previous_owner_immutable\nBEFORE UPDATE ON engine_flow030_previous_owners\nBEGIN SELECT RAISE(ABORT,'immutable previous flow owner'); END";
const UPSTREAM_RETENTION: &str = "CREATE TRIGGER engine_flow030_previous_owner_retained\nBEFORE DELETE ON engine_flow030_previous_owners\nBEGIN SELECT RAISE(ABORT,'retained previous flow owner'); END";

pub(crate) async fn prepare_previous_owners(pool: &SqlitePool) -> Result<()> {
    let mut connection = pool.acquire().await?;
    let mut tx = connection.begin_with("BEGIN IMMEDIATE").await?;
    for (name, expected) in [
        ("engine_flow030_previous_owners", PREVIOUS_OWNERS_TABLE),
        (
            "engine_flow030_previous_owner_immutable",
            PREVIOUS_OWNER_IMMUTABLE,
        ),
    ] {
        let actual: Option<String> =
            sqlx::query_scalar("SELECT sql FROM sqlite_schema WHERE name=?")
                .bind(name)
                .fetch_optional(&mut *tx)
                .await?;
        match actual.as_deref() {
            Some(actual) if actual == expected => {}
            None => {
                sqlx::query(expected).execute(&mut *tx).await?;
            }
            _ => {
                return Err(failure(
                    "CORRELATION",
                    "schema",
                    "Previous owner schema differs",
                ))
            }
        }
    }
    let current: Option<String> = sqlx::query_scalar("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='engine_flow030_previous_owner_retained'")
        .fetch_optional(&mut *tx).await?;
    match current.as_deref() {
        Some(PREVIOUS_OWNER_RETENTION) => {}
        Some(UPSTREAM_RETENTION) => {
            sqlx::query("DROP TRIGGER engine_flow030_previous_owner_retained")
                .execute(&mut *tx)
                .await?;
            sqlx::query(PREVIOUS_OWNER_RETENTION)
                .execute(&mut *tx)
                .await?;
        }
        None => {
            sqlx::query(PREVIOUS_OWNER_RETENTION)
                .execute(&mut *tx)
                .await?;
        }
        _ => {
            return Err(failure(
                "CORRELATION",
                "schema",
                "Previous owner retention schema differs",
            ))
        }
    }
    tx.commit().await?;
    Ok(())
}
