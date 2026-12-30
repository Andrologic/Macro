//! Macro Server creates its databases without Desktop's runner. Both must give
//! the same schema, or the shared engine would not find what it expects.
use super::*;

#[path = "../../crates/macro-server/src/migrations.rs"]
mod server;

async fn schema(pool: &SqlitePool) -> Vec<(String, String, String, String)> {
    sqlx::query_as(
        "SELECT type, name, tbl_name, coalesce(sql, '') FROM sqlite_schema ORDER BY type, name",
    )
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn stamps(pool: &SqlitePool) -> Vec<(i64, String)> {
    sqlx::query_as("SELECT version, name FROM schema_migrations ORDER BY version")
        .fetch_all(pool)
        .await
        .unwrap()
}

/// A Desktop profile once its Architect library has been converted.
async fn converted_desktop(path: &Path) -> SqlitePool {
    let pool = create_pool(path).await.unwrap();
    let mut tx = pool.begin().await.unwrap();
    architect_library::storage_index::begin_cutover(&mut tx)
        .await
        .unwrap();
    architect_library::storage_index::finish_cutover(&mut tx)
        .await
        .unwrap();
    crate::architect_launch::migrate(&mut tx).await.unwrap();
    tx.commit().await.unwrap();
    pool
}

#[tokio::test]
async fn a_new_space_has_the_schema_of_a_converted_desktop_profile() {
    let temp = tempfile::tempdir().unwrap();
    let desktop = converted_desktop(&temp.path().join("desktop.db")).await;
    let path = temp.path().join("space.db");
    let space = open_pool(&path).await.unwrap();
    let mut tx = space.begin().await.unwrap();
    server::create_journals(&mut tx).await.unwrap();
    server::apply(&mut tx, 0).await.unwrap();
    tx.commit().await.unwrap();

    let expected = schema(&desktop).await;
    for (actual, expected) in schema(&space).await.iter().zip(&expected) {
        assert_eq!(actual, expected);
    }
    assert_eq!(schema(&space).await.len(), expected.len());
    assert_eq!(stamps(&space).await, stamps(&desktop).await);

    // Desktop's runner accepts the database and has nothing left to install.
    space.close().await;
    let reopened = create_pool(&path).await.unwrap();
    assert_eq!(schema(&reopened).await, expected);
    assert_eq!(stamps(&reopened).await, stamps(&desktop).await);
}

#[tokio::test]
async fn desktop_never_fills_the_server_tables() {
    let temp = tempfile::tempdir().unwrap();
    let pool = converted_desktop(&temp.path().join("desktop.db")).await;
    let tables: Vec<String> = sqlx::query_scalar(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name GLOB 'server_*'",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(tables.len(), 16);
    for table in tables {
        let count: i64 =
            sqlx::query_scalar(sqlx::AssertSqlSafe(format!("SELECT count(*) FROM {table}")))
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(count, 0, "{table}");
    }
}

#[tokio::test]
async fn an_existing_profile_gains_the_server_tables_and_keeps_its_library() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("desktop.db");
    let pool = converted_desktop(&path).await;
    let expected = schema(&pool).await;
    let mut db = pool.acquire().await.unwrap();
    migration_history::remove_server_macro_ai_reference_schema(&mut db)
        .await
        .unwrap();
    migration_history::remove_server_schedules_reference_schema(&mut db)
        .await
        .unwrap();
    migration_history::remove_server_connect_reference_schema(&mut db)
        .await
        .unwrap();
    migration_history::remove_server_space_reference_schema(&mut db)
        .await
        .unwrap();
    sqlx::raw_sql(
        "DELETE FROM schema_migrations WHERE version >= 56;
         INSERT INTO architect_projects (id, name) VALUES ('synthetic', 'Synthetic');",
    )
    .execute(&mut *db)
    .await
    .unwrap();
    drop(db);
    pool.close().await;

    let upgraded = create_pool(&path).await.unwrap();
    assert_eq!(schema(&upgraded).await, expected);
    let projects: i64 =
        sqlx::query_scalar("SELECT count(*) FROM architect_projects WHERE id = 'synthetic'")
            .fetch_one(&upgraded)
            .await
            .unwrap();
    assert_eq!(projects, 1);
}

#[tokio::test]
async fn a_version_56_space_gains_the_connect_tables_and_keeps_its_rows() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("space.db");
    let space = open_pool(&path).await.unwrap();
    let mut tx = space.begin().await.unwrap();
    server::create_journals(&mut tx).await.unwrap();
    server::apply(&mut tx, 0).await.unwrap();
    let expected: Vec<(String, String)> =
        sqlx::query_as("SELECT name, coalesce(sql, '') FROM sqlite_schema ORDER BY name")
            .fetch_all(&mut *tx)
            .await
            .unwrap();
    migration_history::remove_server_macro_ai_reference_schema(&mut tx)
        .await
        .unwrap();
    migration_history::remove_server_schedules_reference_schema(&mut tx)
        .await
        .unwrap();
    migration_history::remove_server_connect_reference_schema(&mut tx)
        .await
        .unwrap();
    sqlx::raw_sql(
        "DELETE FROM schema_migrations WHERE version >= 57;
         INSERT INTO server_space (singleton, space_id) VALUES (1, 'k3v7q2mzt5xw4hbn6rjc2ydfap');",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    let applied: i64 = sqlx::query_scalar("SELECT count(*) FROM schema_migrations")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    server::apply(&mut tx, applied as usize).await.unwrap();
    let upgraded: Vec<(String, String)> =
        sqlx::query_as("SELECT name, coalesce(sql, '') FROM sqlite_schema ORDER BY name")
            .fetch_all(&mut *tx)
            .await
            .unwrap();
    assert_eq!(upgraded, expected);
    let kept: String = sqlx::query_scalar("SELECT space_id FROM server_space")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(kept, "k3v7q2mzt5xw4hbn6rjc2ydfap");
}

#[tokio::test]
async fn a_version_58_space_gains_macro_ai_without_any_limit() {
    let temp = tempfile::tempdir().unwrap();
    let space = open_pool(&temp.path().join("space.db")).await.unwrap();
    let mut tx = space.begin().await.unwrap();
    server::create_journals(&mut tx).await.unwrap();
    server::apply(&mut tx, 0).await.unwrap();
    let schema = "SELECT name, coalesce(sql, '') FROM sqlite_schema ORDER BY name";
    let expected: Vec<(String, String)> = sqlx::query_as(schema).fetch_all(&mut *tx).await.unwrap();
    migration_history::remove_server_macro_ai_reference_schema(&mut tx)
        .await
        .unwrap();
    sqlx::raw_sql(
        "DELETE FROM schema_migrations WHERE version >= 59;
         INSERT INTO server_space (singleton, space_id, clock_floor_ms)
             VALUES (1, 'k3v7q2mzt5xw4hbn6rjc2ydfap', 42);",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    let applied: i64 = sqlx::query_scalar("SELECT count(*) FROM schema_migrations")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    server::apply(&mut tx, applied as usize).await.unwrap();
    let upgraded: Vec<(String, String)> = sqlx::query_as(schema).fetch_all(&mut *tx).await.unwrap();
    assert_eq!(upgraded, expected);
    // The product has not chosen a value, so the migration must not either.
    let kept: (i64, i64) = sqlx::query_as(
        "SELECT clock_floor_ms, (SELECT count(*) FROM server_macro_ai_limits) FROM server_space",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(kept, (42, 0));
}
