//! The standalone initializer must match Macro's actual migration chain.
use super::*;
use sqlx::{Connection, SqlitePool};

async fn objects(pool: &SqlitePool) -> Vec<(String, String, String, String)> {
    sqlx::query_as("SELECT type,name,tbl_name,coalesce(sql,'') FROM sqlite_schema WHERE (tbl_name LIKE 'engine_flow030_%' OR tbl_name LIKE 'engine_start030_%') AND name NOT GLOB 'macro_operate_*' ORDER BY type,name")
        .fetch_all(pool).await.unwrap()
}
async fn constraint_probe(pool: &SqlitePool) {
    let mut db = pool.acquire().await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("PRAGMA foreign_keys")
            .fetch_one(&mut *db)
            .await
            .unwrap(),
        1
    );
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await.unwrap();
    sqlx::query("INSERT INTO engine_flow030_runs VALUES('schema-system','schema-run','schema-snapshot','schema-epoch','{}','{}','{}')").execute(&mut *tx).await.unwrap();
    sqlx::query("INSERT INTO engine_start030_requests VALUES('schema-request','{\"entry\":{\"deliveryId\":\"schema-delivery\"}}','schema-system','schema-run','schema-snapshot','schema-epoch','{}','{}')").execute(&mut *tx).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, String>(
            "SELECT system_id FROM engine_start030_entries WHERE delivery_id='schema-delivery'"
        )
        .fetch_one(&mut *tx)
        .await
        .unwrap(),
        "schema-system"
    );
    assert!(sqlx::query(
        "UPDATE engine_start030_requests SET capture_json='[]' WHERE request_id='schema-request'"
    )
    .execute(&mut *tx)
    .await
    .is_err());
    assert!(
        sqlx::query("DELETE FROM engine_start030_entries WHERE delivery_id='schema-delivery'")
            .execute(&mut *tx)
            .await
            .is_err()
    );
    assert!(
        sqlx::query("INSERT INTO engine_start030_entries VALUES('missing-parent','absent')")
            .execute(&mut *tx)
            .await
            .is_err()
    );
    tx.rollback().await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM engine_start030_entries WHERE delivery_id='schema-delivery'"
        )
        .fetch_one(&mut *db)
        .await
        .unwrap(),
        0
    );
    assert!(sqlx::query("INSERT INTO engine_flow030_runs VALUES('invalid','invalid','invalid','invalid','invalid-json','{}','{}')").execute(&mut *db).await.is_err());
    let violations = sqlx::query("PRAGMA foreign_key_check")
        .fetch_all(&mut *db)
        .await
        .unwrap();
    assert!(violations.is_empty());
}

#[tokio::test]
async fn standalone_post042_matches_migrated_macro_schema_and_constraints() {
    let temp = tempfile::tempdir().unwrap();
    let macro_pool = create_pool(&temp.path().join("macro.sqlite"))
        .await
        .unwrap();
    let standalone_file = argentic_runtime::sqlite::create_file(&temp.path().join("engine.sqlite"))
        .await
        .unwrap();
    let standalone_memory = argentic_runtime::sqlite::memory().await.unwrap();
    let before: Vec<(i64, String, String)> =
        sqlx::query_as("SELECT version,name,applied_at FROM schema_migrations ORDER BY version")
            .fetch_all(&macro_pool)
            .await
            .unwrap();
    let pre_052 = create_pool(&temp.path().join("macro-pre-052.sqlite"))
        .await
        .unwrap();
    operate_inbox::remove_delete_reference_schema(&mut pre_052.acquire().await.unwrap())
        .await
        .unwrap();
    let expected = objects(&pre_052).await;
    assert!(!expected.is_empty());
    // These are optional journals, accelerators, and their supporting objects.
    // The embedded app still compares every object in the shared schema.
    for pool in [&standalone_file, &standalone_memory] {
        let (extensions, shared): (Vec<_>, Vec<_>) =
            objects(pool)
                .await
                .into_iter()
                .partition(|(_, name, table, _)| {
                    matches!(
                        table.as_str(),
                        "engine_flow030_agent_mcp_http_intents"
                            | "engine_flow030_private_mcp"
                            | "engine_flow030_previous_owners"
                            | "engine_flow030_interruption_clock"
                            | "engine_flow030_clock_checkpoints_v1"
                            | "engine_flow030_clock_deltas_v1"
                            | "engine_flow030_event_records_v1"
                    ) || name.starts_with("engine_human_observation_")
                        || matches!(
                            name.as_str(),
                            "engine_flow030_clock_answers_v1"
                                | "engine_flow030_diagnostics_v1"
                                | "engine_flow030_live_clock_requests_v1"
                                | "engine_flow030_live_clock_works_v1"
                        )
                });
        // The standalone runtime attaches additional observers and lookup
        // indexes to shared tables. Check their exact inventory separately
        // so an unexpected trigger or a missing shared object still fails.
        let (standalone, shared): (Vec<_>, Vec<_>) =
            shared
                .into_iter()
                .partition(|(kind, name, _, _)| match kind.as_str() {
                    "trigger" => {
                        name.starts_with("engine_change_")
                            || name == "engine_start_request_link_insert"
                    }
                    "index" => matches!(
                        name.as_str(),
                        "engine_flow030_human_event_request_v1"
                            | "engine_start_claimed_delivery"
                            | "engine_start_displaced_keys"
                    ),
                    _ => false,
                });
        assert_eq!(
            standalone
                .iter()
                .map(|(_, name, _, _)| name.as_str())
                .collect::<Vec<_>>(),
            [
                "engine_flow030_human_event_request_v1",
                "engine_start_claimed_delivery",
                "engine_start_displaced_keys",
                "engine_change_admission",
                "engine_change_answer",
                "engine_change_call",
                "engine_change_flow",
                "engine_change_handoff",
                "engine_change_human_clock",
                "engine_change_interrupted",
                "engine_change_owner",
                "engine_change_request",
                "engine_change_resolution",
                "engine_change_start",
                "engine_change_stop_resolution",
                "engine_change_submission",
                "engine_change_work",
                "engine_start_request_link_insert",
            ]
        );
        assert_eq!(shared, expected);
        assert!(extensions
            .iter()
            .any(|(_, name, _, _)| name == "engine_flow030_event_records_v1"));
        assert!(extensions
            .iter()
            .any(|(_, name, _, _)| name == "engine_flow030_clock_checkpoints_v1"));
    }
    for pool in [&macro_pool, &pre_052, &standalone_file, &standalone_memory] {
        constraint_probe(pool).await;
    }
    let after = sqlx::query_as::<_, (i64, String, String)>(
        "SELECT version,name,applied_at FROM schema_migrations ORDER BY version",
    )
    .fetch_all(&macro_pool)
    .await
    .unwrap();
    assert_eq!(before, after);
    macro_pool.close().await;
    pre_052.close().await;
    standalone_file.close().await;
    standalone_memory.close().await;
}

#[tokio::test]
async fn macro_retains_call_clock_and_retirement_migration_ids() {
    let temp = tempfile::tempdir().unwrap();
    let pool = crate::db::create_pool(&temp.path().join("migrations.db"))
        .await
        .unwrap();
    let migrations: Vec<(i64, String)> = sqlx::query_as(
        "SELECT version,name FROM schema_migrations WHERE version BETWEEN 39 AND 42 ORDER BY version",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        migrations,
        vec![
            (39, "039_execution_call_protocol030".into()),
            (40, "040_execution_flow_human_clock030".into()),
            (41, "041_execution_flow_interrupted030".into()),
            (42, "042_retire_execution020".into())
        ]
    );
}

#[tokio::test]
async fn macro_052_retention_guards_require_matching_delete_authorization() {
    let temp = tempfile::tempdir().unwrap();
    let pool = create_pool(&temp.path().join("macro.sqlite"))
        .await
        .unwrap();
    let mut tx = pool.begin().await.unwrap();
    sqlx::raw_sql(r#"
        INSERT INTO engine_flow030_runs VALUES ('first','flow-1','snapshot','epoch','{}','{}','{}');
        INSERT INTO engine_flow030_runs VALUES ('second','flow-2','snapshot','epoch','{}','{}','{}');
        INSERT INTO engine_start030_requests VALUES ('first','{"entry":{"deliveryId":"one"}}','first','flow-1','snapshot','epoch','{}','{}');
        INSERT INTO engine_start030_requests VALUES ('second','{"entry":{"deliveryId":"two"}}','second','flow-2','snapshot','epoch','{}','{}');
        INSERT INTO operate_run_deletions VALUES ('first','flow-1');
    "#).execute(&mut *tx).await.unwrap();

    assert!(
        sqlx::query("DELETE FROM engine_start030_entries WHERE delivery_id='two'")
            .execute(&mut *tx)
            .await
            .is_err()
    );
    assert_eq!(
        sqlx::query("DELETE FROM engine_start030_entries WHERE delivery_id='one'")
            .execute(&mut *tx)
            .await
            .unwrap()
            .rows_affected(),
        1
    );
    tx.rollback().await.unwrap();
}
