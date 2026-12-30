//! Removal of one finished run from the journal of the engine, shared by the hosts.
//!
//! The caller owns the transaction, its own rows and the folder of the run.
use argentic_runtime::persistence::Result;
use sqlx::SqliteConnection;

/// Whether the run `r` of `engine_flow030_runs` finished: a verdict or a recorded
/// interruption, no worker left and no stop in quarantine.
pub const FINISHED_RUN_SQL: &str = "
    (r.state_json ->> '$.verdict' IS NOT NULL OR
        (r.plan_json ->> '$.versions.contract' IN ('agsdl-0.4.0', 'agsdl-0.5.0', 'agsdl-prototype-run-input')
         AND EXISTS(SELECT 1 FROM engine_flow030_interruptions i WHERE i.system_id=r.system_id)))
    AND NOT EXISTS(SELECT 1 FROM engine_stop_quarantine q WHERE q.system_id=r.system_id)
    AND NOT EXISTS(SELECT 1 FROM json_each(r.state_json,'$.activations') WHERE value ->> '$.physical'=1)";

/// Delete the journal of a run. The caller already checked [`FINISHED_RUN_SQL`] in
/// this transaction, authorized the run in `operate_run_deletions` and removed the
/// rows of its host that refer to it.
pub async fn delete_run_journal(
    db: &mut SqliteConnection,
    system: &str,
    invocation: &str,
) -> Result<()> {
    sqlx::query("DELETE FROM engine_ui_intents WHERE admission_system030_id=?")
        .bind(system)
        .execute(&mut *db)
        .await?;
    let mut call_journals = vec!["engine_flow030_call_causes", "engine_flow030_call_recovery"];
    if sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema
         WHERE type='table' AND name='engine_flow030_private_mcp')",
    )
    .fetch_one(&mut *db)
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
        .execute(&mut *db)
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
        .fetch_one(&mut *db)
        .await?
        {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "DELETE FROM {table} WHERE system_id=?"
            )))
            .bind(system)
            .execute(&mut *db)
            .await?;
        }
    }
    if sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='engine_flow030_previous_owners')",
    )
    .fetch_one(&mut *db)
    .await?
    {
        sqlx::query("DELETE FROM engine_flow030_previous_owners WHERE system_id=? AND invocation_id=?")
            .bind(system)
            .bind(invocation)
            .execute(&mut *db)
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
        .execute(&mut *db)
        .await?;
    }
    Ok(())
}
