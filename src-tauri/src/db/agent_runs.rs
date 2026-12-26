//! Runs of the former Chat goals. Nothing starts one anymore; a database or a backup can
//! still hold one that was active when Macro stopped.
use super::DbResult;
use sqlx::SqlitePool;

/// Marks all running agent runs as interrupted after an established application restart.
///
/// Opening a database does not call this function. The caller must first establish that no
/// other live process can still own a running row; the schema has no instance lease that could
/// prove this itself.
pub async fn reconcile_active_agent_runs_after_restart(pool: &SqlitePool) -> DbResult<u64> {
    reconcile_active_agent_runs_after_restart_in(&mut *pool.acquire().await?).await
}

pub(crate) async fn reconcile_active_agent_runs_after_restart_in(
    connection: &mut sqlx::SqliteConnection,
) -> DbResult<u64> {
    let now = chrono::Utc::now().to_rfc3339();
    let result = sqlx::query(
        r#"
        UPDATE agent_runs SET status = 'interrupted',
            interruption_reason = 'application_restart', last_interrupted_at = ?, updated_at = ?
        WHERE status = 'running'
        "#,
    )
    .bind(&now)
    .bind(&now)
    .execute(connection)
    .await?;
    Ok(result.rows_affected())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn restart_interrupts_running_runs_and_keeps_the_others() {
        let temp = tempfile::TempDir::new().unwrap();
        let pool = super::super::create_pool(&temp.path().join("macro.db"))
            .await
            .unwrap();
        sqlx::raw_sql(
            "INSERT INTO conversations(id,title,scope_mode,created_at,updated_at) VALUES('parent','Parent','Chat','t','t');
             INSERT INTO agent_runs(id,parent_conversation_id,agent_profile,depth,status,prompt,created_at,updated_at) VALUES('queued','parent','goal_auditor',1,'queued','Audit','t','t');
             INSERT INTO agent_runs(id,parent_conversation_id,agent_profile,depth,status,prompt,attempt_count,created_at,updated_at,started_at) VALUES('running','parent','goal_auditor',1,'running','Audit',1,'t','t','t');",
        )
        .execute(&pool)
        .await
        .unwrap();

        assert_eq!(
            reconcile_active_agent_runs_after_restart(&pool)
                .await
                .unwrap(),
            1
        );
        let rows: Vec<(String, String, Option<String>)> =
            sqlx::query_as("SELECT id,status,interruption_reason FROM agent_runs ORDER BY id")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(
            rows,
            [
                ("queued".into(), "queued".into(), None),
                (
                    "running".into(),
                    "interrupted".into(),
                    Some("application_restart".into())
                ),
            ]
        );
    }
}
