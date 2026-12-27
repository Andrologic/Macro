//! Former Chat goals. Nothing creates or resumes one anymore. Their rows are user data:
//! they stay stored and backed up, and a review cut short by a stop is closed at startup.
use super::DbResult;
use sqlx::SqlitePool;

pub async fn reconcile_audits_after_restart(pool: &SqlitePool) -> DbResult<u64> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let count = reconcile_audits_after_restart_in(&mut tx).await?;
    tx.commit().await?;
    Ok(count)
}

pub(crate) async fn reconcile_audits_after_restart_in(
    connection: &mut sqlx::SqliteConnection,
) -> DbResult<u64> {
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query("UPDATE conversation_goals SET status = 'paused', last_error = NULL, updated_at = ? WHERE status = 'auditing' AND is_current = 1 AND EXISTS (SELECT 1 FROM conversation_goal_audits AS audit WHERE audit.conversation_id = conversation_goals.conversation_id AND audit.goal_id = conversation_goals.goal_id AND audit.goal_revision = conversation_goals.revision AND audit.status IN ('queued', 'running'))")
        .bind(&now).execute(&mut *connection).await?;
    let count = sqlx::query("UPDATE conversation_goal_audits SET status = 'interrupted', updated_at = ? WHERE status IN ('queued', 'running')")
        .bind(&now).execute(connection).await?.rows_affected();
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn restart_pauses_a_goal_whose_review_was_cut_short() {
        let temp = tempfile::TempDir::new().unwrap();
        let pool = super::super::create_pool(&temp.path().join("macro.db"))
            .await
            .unwrap();
        sqlx::raw_sql(
            r#"INSERT INTO conversations(id,title,scope_mode,created_at,updated_at) VALUES('parent','Parent','Chat','t','t');
            INSERT INTO conversation_goals(goal_id,conversation_id,revision,objective,success_criteria_json,status,created_at,updated_at) VALUES('goal','parent',2,'Finish','["Check tests"]','auditing','t','t');
            INSERT INTO agent_runs(id,parent_conversation_id,agent_profile,depth,status,prompt,created_at,updated_at) VALUES('run','parent','goal_auditor',1,'queued','Audit','t','t');
            INSERT INTO conversation_goal_audits(audit_id,conversation_id,goal_id,goal_revision,executor_turn_id,current_run_id,status,created_at,updated_at) VALUES('audit','parent','goal',2,'turn','run','queued','t','t');"#,
        )
        .execute(&pool)
        .await
        .unwrap();

        assert_eq!(reconcile_audits_after_restart(&pool).await.unwrap(), 1);
        let goal: (String, i64, String) =
            sqlx::query_as("SELECT status,revision,objective FROM conversation_goals")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(goal, ("paused".into(), 2, "Finish".into()));
        let audit: String = sqlx::query_scalar("SELECT status FROM conversation_goal_audits")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(audit, "interrupted");
    }
}
