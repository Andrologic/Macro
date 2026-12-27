#[cfg(test)]
mod portable_normalization_io;
// Durable agent-run persistence is implemented and tested ahead of its runtime
// orchestration wiring. Keep the dormant internal API warning-free until that
// integration makes the entry points reachable from the application.
#[allow(dead_code)]
pub mod agent_runs;
#[allow(dead_code)]
pub(crate) mod agsdl_execution;
pub(crate) mod architect_library;
pub(crate) mod chat_admission;
pub(crate) mod connect_transfer;
pub(crate) mod conversation_catalog;
#[allow(dead_code)]
pub(crate) mod conversation_content;
pub mod conversation_goals;
pub mod conversation_management;
pub(crate) mod exact_json;
mod inactive_budget;
pub(crate) mod inactive_storage;
pub(crate) mod migration_history;
#[allow(dead_code)]
pub mod models;
pub(crate) mod operate_inbox;
pub mod pilot_files;
pub mod pilot_reflections;
pub mod pilot_tools;
#[cfg(test)]
mod portable_history_proof;
mod preparation_lease;
pub mod repository;
pub(crate) mod source_capture;
pub mod tool_invocations;

use crate::ai::macro_ai;
use sqlx::sqlite::{SqliteConnectOptions, SqliteConnection, SqlitePool, SqlitePoolOptions};
use sqlx::{Connection, Row};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use tauri::{AppHandle, Manager};
use thiserror::Error;

#[derive(Error, Debug)]
pub enum DbError {
    #[error("Database error: {0}")]
    Sqlx(#[from] sqlx::Error),
    #[error("Failed to get app data directory")]
    AppDataDir,
    #[error("Validation error: {0}")]
    Validation(String),
    #[error("{0}")]
    AgsdlUpgrade(String),
    #[error(transparent)]
    Architect(#[from] crate::architect_library::Error),
    #[error("Migration error: {0}")]
    Migration(String),
}

pub type DbResult<T> = Result<T, DbError>;

/// Native proof of one validated opening, never reconstructed from a receipt.
#[derive(Clone, Debug)]
pub(crate) struct ValidatedSourceOpening {
    schema_cookie: i64,
}

impl ValidatedSourceOpening {
    pub(crate) async fn check(&self, db: &mut SqliteConnection) -> DbResult<()> {
        let current: i64 = sqlx::query_scalar("PRAGMA schema_version")
            .fetch_one(db)
            .await?;
        if current != self.schema_cookie {
            return Err(DbError::Validation("stale_revision".into()));
        }
        Ok(())
    }
}

pub(crate) async fn validate_source_opening(
    pool: &SqlitePool,
    #[cfg(test)] cleanup_started: Option<std::sync::mpsc::Sender<()>>,
) -> DbResult<ValidatedSourceOpening> {
    let mut lease = preparation_lease::Lease::new(pool.acquire().await?);
    #[cfg(test)]
    {
        lease.cleanup_started = cleanup_started;
    }
    let mut tx = lease.begin().await?;
    let opening = validate_source_schema(&mut tx).await?;
    tx.commit().await?;
    lease.committed = true;
    Ok(opening)
}

pub(crate) async fn validate_source_schema(
    tx: &mut SqliteConnection,
) -> DbResult<ValidatedSourceOpening> {
    // Establish the read snapshot before checking every relevant namespace.
    let schema_cookie: i64 = sqlx::query_scalar("PRAGMA schema_version")
        .fetch_one(&mut *tx)
        .await?;
    conversation_content::validate_schema(tx).await?;
    conversation_catalog::validate_schema(tx).await?;
    source_capture::validate_schema(tx).await?;
    chat_admission::validate_schema(tx).await?;
    connect_transfer::validate_schema(tx).await?;
    let stamps: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM schema_migrations WHERE (version=13 AND name='013_conversation_content_versions') OR (version=14 AND name='014_conversation_catalog_version') OR (version=15 AND name='015_inactive_storage') OR (version=16 AND name='016_source_capture') OR (version=17 AND name='017_chat_admission') OR (version=18 AND name='018_connect_transfer') OR (version=19 AND name='019_connect_publication')")
        .fetch_one(&mut *tx).await?;
    if stamps != 7 {
        return Err(DbError::Migration("Invalid source opening stamps".into()));
    }
    Ok(ValidatedSourceOpening { schema_cookie })
}

const MIGRATION_001_VERSION: i64 = 1;
const MIGRATION_001_NAME: &str = "001_initial";
const MIGRATION_001_SQL: &str = include_str!("migrations/001_initial.sql");
// Version 2 was shipped as `002_disable_unconfigured_default_providers` before
// that one-off migration was removed from the source tree. Existing databases
// still carry its migration record, so agent runs must use the next version.
const MIGRATION_003_VERSION: i64 = 3;
const MIGRATION_003_NAME: &str = "003_agent_runs";
const MIGRATION_003_SQL: &str = include_str!("migrations/002_agent_runs.sql");
const MIGRATION_004_VERSION: i64 = 4;
const MIGRATION_004_NAME: &str = "004_message_search";
const MIGRATION_004_SQL: &str = include_str!("migrations/004_message_search.sql");
// Stamps supported by the SQL-only pool initialization.
pub(crate) const ARGENTIC_SCHEMA_VERSION: i64 = 55;
pub(crate) const ARGENTIC_SCHEMA_NAME: &str = "055_argentic_recovery";
pub(crate) const SERVER_SPACE_SCHEMA_VERSION: i64 = 56;
pub(crate) const SERVER_SPACE_SCHEMA_NAME: &str = "056_server_space";
pub(crate) const SERVER_CONNECT_SCHEMA_VERSION: i64 = 57;
pub(crate) const SERVER_SCHEDULES_SCHEMA_VERSION: i64 = 58;
pub(crate) const SERVER_MACRO_AI_SCHEMA_VERSION: i64 = 59;
pub(crate) const SERVER_CONNECT_SCHEMA_NAME: &str = "057_server_connect";
pub(crate) const SERVER_SCHEDULES_SCHEMA_NAME: &str = "058_server_schedules";
pub(crate) const SERVER_MACRO_AI_SCHEMA_NAME: &str = "059_server_macro_ai";
#[cfg(test)]
pub(crate) const LATEST_SCHEMA_VERSION: i64 = SERVER_MACRO_AI_SCHEMA_VERSION;

pub(crate) const SUPPORTED_MIGRATION_VERSIONS: &[i64] = &[
    1,
    2,
    3,
    4,
    5,
    6,
    7,
    8,
    9,
    10,
    11,
    12,
    13,
    14,
    15,
    16,
    17,
    18,
    19,
    20,
    21,
    22,
    23,
    24,
    25,
    26,
    27,
    28,
    29,
    30,
    31,
    32,
    33,
    34,
    35,
    36,
    37,
    38,
    39,
    40,
    41,
    42,
    43,
    44,
    45,
    46,
    47,
    48,
    operate_inbox::DELETE_SCHEMA_VERSION,
    chat_admission::restored_copy::IMAGE_SCHEMA_VERSION,
    ARGENTIC_SCHEMA_VERSION,
    SERVER_SPACE_SCHEMA_VERSION,
    SERVER_CONNECT_SCHEMA_VERSION,
    SERVER_SCHEDULES_SCHEMA_VERSION,
    SERVER_MACRO_AI_SCHEMA_VERSION,
];
const MIGRATION_005_VERSION: i64 = 5;
const MIGRATION_005_NAME: &str = "005_runtime_schema";
const MIGRATION_005_CHECK_SQL: &str = include_str!("migrations/005_runtime_schema_check.sql");
const MIGRATION_006_SQL: &str = include_str!("migrations/006_generation_attempts.sql");
const MIGRATION_007_SQL: &str = include_str!("migrations/007_tool_invocations.sql");
const MIGRATION_008_SQL: &str = include_str!("migrations/008_agent_run_transitions.sql");
const MIGRATION_009_SQL: &str = include_str!("migrations/009_conversation_goals.sql");
const MIGRATION_010_SQL: &str = include_str!("migrations/010_visible_message_search.sql");

fn app_db_path(app_dir: &Path) -> PathBuf {
    app_dir.join("macro.db")
}

/// Initialize the desktop database pool in the app data directory.
pub async fn init_db(app_handle: &AppHandle) -> DbResult<SqlitePool> {
    let app_dir = app_handle
        .path()
        .app_data_dir()
        .map_err(|_| DbError::AppDataDir)?;

    let pool = open_desktop_profile(&app_dir).await?;
    // A restarted producer must install a fresh authority generation locally.
    sqlx::query("UPDATE pilot_file_authorities SET active = 0")
        .execute(&pool)
        .await?;
    pilot_files::expire_staging(&pool, &pilot_files::system_now)
        .await
        .map_err(DbError::Validation)?;
    let file_cleanup_pool = pool.clone();
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(15));
        loop {
            interval.tick().await;
            if file_cleanup_pool.is_closed() {
                break;
            }
            if let Err(error) =
                pilot_files::expire_staging(&file_cleanup_pool, &pilot_files::system_now).await
            {
                tracing::warn!(%error,"Pilot staging expiry maintenance failed");
            }
        }
    });
    reconcile_runtime_after_restart(&pool).await?;

    Ok(pool)
}

/// Run retained-copy maintenance after publishing a usable desktop profile.
pub(crate) fn schedule_architect_launch_cleanup(app: &AppHandle, pool: SqlitePool) {
    let Ok(data) = app.path().app_data_dir() else {
        return;
    };
    let host = app
        .state::<crate::config::ConfigManager>()
        .root()
        .to_owned();
    tauri::async_runtime::spawn(async move {
        if let Err(error) = crate::architect_launch::cleanup(&pool, &data, &host).await {
            tracing::warn!(error = %error.message, "Could not clean up retained Architect launch resources");
        }
    });
}

/// The startup path used by init_db, exercised with real reopened SQLite pools.
pub(crate) async fn open_desktop_profile(app_dir: &Path) -> DbResult<SqlitePool> {
    crate::fs::profile::create_private_root(app_dir)
        .map_err(|error| DbError::Migration(error.to_string()))?;
    let path = app_db_path(app_dir);
    // SQLite uses the database mode to create its WAL and shared-memory files.
    match crate::fs::profile::create_private_file(&path, false) {
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(DbError::Migration(error.to_string())),
    }
    #[cfg(unix)]
    harden_profile_database(app_dir)?;
    create_pool(&path).await
}

#[cfg(unix)]
fn harden_profile_database(app_dir: &Path) -> DbResult<()> {
    for name in ["macro.db", "macro.db-wal", "macro.db-shm"] {
        match crate::fs::profile::set_private_mode(&app_dir.join(name), false) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(DbError::Migration(error.to_string())),
        }
    }
    Ok(())
}

pub(crate) async fn reconcile_runtime_after_restart(pool: &SqlitePool) -> DbResult<()> {
    agent_runs::reconcile_active_agent_runs_after_restart(pool).await?;
    conversation_goals::reconcile_audits_after_restart(pool).await?;
    tool_invocations::reconcile_pending_after_restart(pool).await?;
    chat_admission::reconcile_after_restart(pool).await?;

    Ok(())
}

/// Create a pool for the given database path.
pub(crate) async fn create_pool(db_path: &Path) -> DbResult<SqlitePool> {
    let pool = open_pool(db_path).await?;
    run_migrations(&pool).await?;
    Ok(pool)
}

/// Startup restore changes schema/ownership only, not provider defaults or auth.
pub(crate) async fn restore_admission_hold(db_path: &Path) -> DbResult<()> {
    #[cfg(unix)]
    if let Some(app_dir) = db_path.parent() {
        harden_profile_database(app_dir)?;
    }
    let pool = open_pool(db_path).await?;
    let result = chat_admission::hold_restored_profile(&pool).await;
    pool.close().await;
    result
}

async fn open_pool(db_path: &Path) -> DbResult<SqlitePool> {
    let db_url = format!("sqlite:{}?mode=rwc", db_path.display());

    let options = SqliteConnectOptions::from_str(&db_url)?
        .create_if_missing(true)
        .foreign_keys(true)
        .pragma("recursive_triggers", "ON")
        .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal)
        .synchronous(sqlx::sqlite::SqliteSynchronous::Normal)
        // Preserve the defaults required by E's abandoned-lease shutdown.
        .optimize_on_close(false, None::<u32>)
        .busy_timeout(std::time::Duration::from_secs(30));

    let pool = SqlitePoolOptions::new()
        .min_connections(0)
        .max_connections(5)
        .connect_with(options)
        .await?;

    Ok(pool)
}

/// Run database migrations
async fn run_migrations(pool: &SqlitePool) -> DbResult<()> {
    let migration_pool = pool.clone();
    tokio::task::spawn_blocking(move || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|error| DbError::Migration(error.to_string()))?
            .block_on(run_migrations_local(migration_pool))
    })
    .await
    .map_err(|error| DbError::Migration(format!("Migration task failed: {error}")))?
}

async fn run_migrations_local(pool: SqlitePool) -> DbResult<()> {
    let mut connection = pool.acquire().await?;
    sqlx::query("BEGIN IMMEDIATE")
        .execute(&mut *connection)
        .await?;

    let migration_result = async {
        run_migrations_on_connection(&mut connection).await?;
        insert_default_providers(&mut connection).await?;
        insert_default_speech_provider(&mut connection).await
    }
    .await;
    match migration_result {
        Ok(()) => {
            sqlx::query("COMMIT").execute(&mut *connection).await?;
            Ok(())
        }
        Err(error) => {
            let _ = sqlx::query("ROLLBACK").execute(&mut *connection).await;
            Err(error)
        }
    }
}

async fn run_migrations_on_connection(connection: &mut SqliteConnection) -> DbResult<()> {
    if !table_exists(connection, "schema_migrations".to_string()).await? {
        ensure_schema_migrations_table(connection).await?;
    }

    let user_tables = list_user_tables(connection).await?;
    migration_history::normalize(connection).await?;
    let applied_migrations = list_applied_migrations(connection).await?;
    validate_migration_history(&applied_migrations)?;
    let is_legacy_database = !user_tables.is_empty() && applied_migrations.is_empty();

    if user_tables.is_empty() {
        if !applied_migrations.contains(&MIGRATION_001_VERSION) {
            apply_migration(
                connection,
                MIGRATION_001_VERSION,
                MIGRATION_001_NAME.to_string(),
                MIGRATION_001_SQL.to_string(),
            )
            .await?;
        }
    } else if is_legacy_database {
        upgrade_legacy_schema_to_baseline(connection).await?;
        stamp_migration(
            connection,
            MIGRATION_001_VERSION,
            MIGRATION_001_NAME.to_string(),
        )
        .await?;
    }

    // Older stamped databases can still lack runtime columns. Reconcile them once,
    // before migrations 3/4 which depend on those tables, then stamp 5 only after
    // the entire transition has succeeded in the surrounding transaction.
    // Local Pilot builds also stamped version 5, with a different migration.
    // Preserve those databases and complete the published runtime schema first.
    let version_five_name =
        sqlx::query_scalar::<_, String>("SELECT name FROM schema_migrations WHERE version = 5")
            .fetch_optional(&mut *connection)
            .await?;
    let needs_runtime_schema = !applied_migrations.contains(&MIGRATION_005_VERSION)
        || version_five_name.as_deref() == Some("005_pilot_tool_trace_revisions");
    if needs_runtime_schema && !is_legacy_database {
        reconcile_runtime_schema_v5(connection).await?;
    }

    if !list_applied_migrations(connection)
        .await?
        .contains(&MIGRATION_003_VERSION)
    {
        apply_migration(
            connection,
            MIGRATION_003_VERSION,
            MIGRATION_003_NAME.to_string(),
            MIGRATION_003_SQL.to_string(),
        )
        .await?;
    }

    if !list_applied_migrations(connection)
        .await?
        .contains(&MIGRATION_004_VERSION)
    {
        apply_migration(
            connection,
            MIGRATION_004_VERSION,
            MIGRATION_004_NAME.to_string(),
            MIGRATION_004_SQL.to_string(),
        )
        .await?;
    }

    if needs_runtime_schema {
        sqlx::raw_sql(MIGRATION_005_CHECK_SQL)
            .execute(&mut *connection)
            .await?;
        if sqlx::query("PRAGMA foreign_key_check")
            .fetch_optional(&mut *connection)
            .await?
            .is_some()
        {
            return Err(DbError::Migration(
                "Foreign key violations prevent runtime schema migration".to_string(),
            ));
        }
        let search_triggers = sqlx::query_scalar::<_, i64>(
            r#"SELECT COUNT(*) FROM sqlite_master
               WHERE type = 'trigger' AND tbl_name = 'messages'
                 AND name IN ('messages_search_insert', 'messages_search_delete', 'messages_search_update')"#,
        )
        .fetch_one(&mut *connection)
        .await?;
        if search_triggers != 3 {
            return Err(DbError::Migration(
                "Incomplete message search migration".to_string(),
            ));
        }
        stamp_migration(
            connection,
            MIGRATION_005_VERSION,
            MIGRATION_005_NAME.to_string(),
        )
        .await?;
        if version_five_name.as_deref() == Some("005_pilot_tool_trace_revisions") {
            let updated =
                sqlx::query("UPDATE schema_migrations SET name = ? WHERE version = ? AND name = ?")
                    .bind(MIGRATION_005_NAME)
                    .bind(MIGRATION_005_VERSION)
                    .bind("005_pilot_tool_trace_revisions")
                    .execute(&mut *connection)
                    .await?;
            if updated.rows_affected() != 1 {
                return Err(DbError::Migration(
                    "Failed to normalize the local Pilot version-5 migration record".to_string(),
                ));
            }
        }
    }

    if !list_applied_migrations(connection).await?.contains(&6) {
        apply_migration(
            connection,
            6,
            "006_generation_attempts".to_string(),
            MIGRATION_006_SQL.to_string(),
        )
        .await?;
    }

    if !list_applied_migrations(connection).await?.contains(&7) {
        apply_migration(
            connection,
            7,
            "007_tool_invocations".to_string(),
            MIGRATION_007_SQL.to_string(),
        )
        .await?;
    }

    if !list_applied_migrations(connection).await?.contains(&8) {
        apply_migration(
            connection,
            8,
            "008_agent_run_transitions".to_string(),
            MIGRATION_008_SQL.to_string(),
        )
        .await?;
    }

    if !list_applied_migrations(connection).await?.contains(&9) {
        apply_migration(
            connection,
            9,
            "009_conversation_goals".to_string(),
            MIGRATION_009_SQL.to_string(),
        )
        .await?;
    }

    for (version, name, sql) in [
        (
            10,
            "010_pilot_tool_trace_revisions",
            include_str!("migrations/006_pilot_tool_trace_revisions.sql"),
        ),
        (
            11,
            "011_conversation_management",
            include_str!("migrations/007_conversation_management.sql"),
        ),
        (
            12,
            "012_pilot_files",
            include_str!("migrations/012_pilot_files.sql"),
        ),
        (
            13,
            "013_conversation_content_versions",
            include_str!("migrations/013_conversation_content_versions.sql"),
        ),
        (
            14,
            "014_conversation_catalog_version",
            include_str!("migrations/014_conversation_catalog_version.sql"),
        ),
        (
            15,
            "015_inactive_storage",
            include_str!("migrations/015_inactive_storage.sql"),
        ),
        (
            16,
            "016_source_capture",
            include_str!("migrations/016_source_capture.sql"),
        ),
        (
            17,
            "017_chat_admission",
            include_str!("migrations/017_chat_admission.sql"),
        ),
        (
            18,
            "018_connect_transfer",
            include_str!("migrations/018_connect_transfer.sql"),
        ),
        (
            19,
            "019_connect_publication",
            include_str!("migrations/019_connect_publication.sql"),
        ),
    ] {
        if !list_applied_migrations(connection)
            .await?
            .contains(&version)
        {
            apply_migration(connection, version, name.to_string(), sql.to_string()).await?;
        }
    }

    if !list_applied_migrations(connection).await?.contains(&20) {
        apply_migration(
            connection,
            20,
            "020_tool_results".into(),
            include_str!("migrations/010_tool_results.sql").into(),
        )
        .await?;
    }
    if !list_applied_migrations(connection).await?.contains(&21) {
        apply_migration(
            connection,
            21,
            "021_agsdl_execution".into(),
            include_str!("migrations/011_agsdl_execution.sql").into(),
        )
        .await?;
    }
    if !list_applied_migrations(connection).await?.contains(&22) {
        apply_migration(
            connection,
            22,
            "022_execution_host".into(),
            include_str!("migrations/012_execution_host.sql").into(),
        )
        .await?;
    }
    if !list_applied_migrations(connection).await?.contains(&23) {
        apply_migration(
            connection,
            23,
            "023_execution_ui_intents".into(),
            include_str!("migrations/013_execution_ui_intents.sql").into(),
        )
        .await?;
    }
    if !list_applied_migrations(connection).await?.contains(&24) {
        apply_migration(
            connection,
            24,
            "024_execution_process_receipts".into(),
            include_str!("migrations/014_execution_process_receipts.sql").into(),
        )
        .await?;
    }
    if !list_applied_migrations(connection).await?.contains(&25) {
        apply_migration(
            connection,
            25,
            "025_visible_message_search".into(),
            include_str!("migrations/010_visible_message_search.sql").into(),
        )
        .await?;
    }
    if !list_applied_migrations(connection).await?.contains(&26) {
        apply_migration(
            connection,
            26,
            "026_execution_native_operations".into(),
            include_str!("migrations/016_execution_native_operations.sql").into(),
        )
        .await?;
    }
    for (version, name, sql) in [
        (
            27,
            "027_execution_work_protocol",
            include_str!("migrations/017_execution_work_protocol.sql"),
        ),
        (
            28,
            "028_execution_work_admission",
            include_str!("migrations/018_execution_work_admission.sql"),
        ),
        (
            29,
            "029_execution_human_public",
            include_str!("migrations/029_execution_human_public.sql"),
        ),
        (
            30,
            "030_execution_flow",
            include_str!("migrations/030_execution_flow.sql"),
        ),
        (
            31,
            "031_execution_start_entry",
            include_str!("migrations/031_execution_start_entry.sql"),
        ),
        (
            32,
            "032_execution_ui_intent_start030",
            include_str!("migrations/032_execution_ui_intent_start030.sql"),
        ),
        (
            33,
            "033_execution_flow_owner030",
            include_str!("migrations/033_execution_flow_owner030.sql"),
        ),
        (
            34,
            "034_execution_flow_preparations030",
            include_str!("migrations/034_execution_flow_preparations030.sql"),
        ),
        (
            35,
            "035_execution_flow_no_admission030",
            include_str!("migrations/035_execution_flow_no_admission030.sql"),
        ),
        (
            36,
            "036_execution_flow_work_protocol030",
            include_str!("migrations/036_execution_flow_work_protocol030.sql"),
        ),
        (
            37,
            "037_execution_route_attestations030",
            include_str!("migrations/037_execution_route_attestations030.sql"),
        ),
        (
            38,
            "038_execution_system_stop030",
            include_str!("migrations/038_execution_system_stop030.sql"),
        ),
        (
            39,
            "039_execution_call_protocol030",
            include_str!("migrations/039_execution_call_protocol030.sql"),
        ),
        (
            40,
            "040_execution_flow_human_clock030",
            include_str!("migrations/040_execution_flow_human_clock030.sql"),
        ),
        (
            41,
            "041_execution_flow_interrupted030",
            include_str!("migrations/041_execution_flow_interrupted030.sql"),
        ),
        (
            42,
            "042_retire_execution020",
            include_str!("migrations/042_retire_execution020.sql"),
        ),
        (
            43,
            "043_connect_archive_lifecycle",
            include_str!("migrations/020_connect_archive_lifecycle.sql"),
        ),
        (
            44,
            "044_connect_target_abort",
            include_str!("migrations/021_connect_target_abort.sql"),
        ),
        (
            45,
            "045_connect_target_activation",
            include_str!("migrations/022_connect_target_activation.sql"),
        ),
        (
            46,
            "046_architect_library",
            include_str!("migrations/046_architect_library.sql"),
        ),
        (
            47,
            "047_architect_legacy_import",
            include_str!("migrations/047_architect_legacy_import.sql"),
        ),
        (
            48,
            "048_operate_inbox",
            include_str!("migrations/048_operate_inbox.sql"),
        ),
        (
            operate_inbox::DELETE_SCHEMA_VERSION,
            operate_inbox::DELETE_SCHEMA_NAME,
            include_str!("migrations/052_operate_delete.sql"),
        ),
        (
            chat_admission::restored_copy::IMAGE_SCHEMA_VERSION,
            chat_admission::restored_copy::IMAGE_SCHEMA_NAME,
            include_str!("migrations/054_restored_copy_images.sql"),
        ),
        (
            ARGENTIC_SCHEMA_VERSION,
            ARGENTIC_SCHEMA_NAME,
            include_str!("migrations/055_argentic_recovery.sql"),
        ),
        (
            SERVER_SPACE_SCHEMA_VERSION,
            SERVER_SPACE_SCHEMA_NAME,
            include_str!("migrations/056_server_space.sql"),
        ),
        (
            SERVER_CONNECT_SCHEMA_VERSION,
            SERVER_CONNECT_SCHEMA_NAME,
            include_str!("migrations/057_server_connect.sql"),
        ),
        (
            SERVER_SCHEDULES_SCHEMA_VERSION,
            SERVER_SCHEDULES_SCHEMA_NAME,
            include_str!("migrations/058_server_schedules.sql"),
        ),
        (
            SERVER_MACRO_AI_SCHEMA_VERSION,
            SERVER_MACRO_AI_SCHEMA_NAME,
            include_str!("migrations/059_server_macro_ai.sql"),
        ),
    ] {
        if !list_applied_migrations(connection)
            .await?
            .contains(&version)
        {
            apply_migration(connection, version, name.to_string(), sql.to_string()).await?;
        }
    }
    conversation_content::validate_schema(connection).await?;
    conversation_catalog::validate_schema(connection).await?;
    source_capture::validate_schema(connection).await?;
    chat_admission::validate_schema(connection).await?;
    connect_transfer::validate_schema(connection).await?;
    // C3 profiles may already have cut over their library without migrations 050/051.
    // Fresh and legacy profiles install both in the Architect cutover transaction.
    if applied_migrations.contains(&architect_library::storage_index::VERSION) {
        crate::architect_launch::migrate(connection).await?;
    }

    Ok(())
}

// Version 2 is optional: it was a shipped data migration, not a schema dependency.
fn validate_migration_history(applied: &HashSet<i64>) -> DbResult<()> {
    if applied.iter().any(|version| {
        *version != architect_library::storage_index::VERSION
            && *version != crate::architect_launch::SCHEMA_VERSION
            && *version != crate::architect_launch::OWNER_SCHEMA_VERSION
            && *version != crate::architect_launch::SCHEDULE_SCHEMA_VERSION
            && !SUPPORTED_MIGRATION_VERSIONS.contains(version)
    }) || (!applied.is_empty() && !applied.contains(&1))
        || (applied.contains(&4) && !applied.contains(&3))
        || (applied.contains(&5) && !applied.contains(&4))
        || (applied.contains(&6) && !applied.contains(&5))
        || (applied.contains(&7) && !applied.contains(&6))
        || (applied.contains(&8) && !applied.contains(&7))
        || (applied.contains(&9) && !applied.contains(&8))
        || (applied.contains(&10) && !applied.contains(&5))
        || (applied.contains(&11) && !applied.contains(&10))
        || (applied.contains(&12) && !applied.contains(&11))
        || (applied.contains(&13) && !applied.contains(&12))
        || (applied.contains(&14) && !applied.contains(&13))
        || (applied.contains(&15) && !applied.contains(&14))
        || (applied.contains(&16) && !applied.contains(&15))
        || (applied.contains(&17) && !applied.contains(&16))
        || (applied.contains(&18) && !applied.contains(&17))
        || (applied.contains(&architect_library::storage_index::VERSION) && !applied.contains(&48))
        || (applied.contains(&crate::architect_launch::SCHEMA_VERSION)
            && !applied.contains(&architect_library::storage_index::VERSION))
        || (applied.contains(&crate::architect_launch::OWNER_SCHEMA_VERSION)
            && !applied.contains(&crate::architect_launch::SCHEMA_VERSION))
        || (applied.contains(&crate::architect_launch::SCHEDULE_SCHEMA_VERSION)
            && !applied.contains(&crate::architect_launch::OWNER_SCHEMA_VERSION))
        || (applied.contains(&operate_inbox::DELETE_SCHEMA_VERSION) && !applied.contains(&48))
        || (applied.contains(&SERVER_SPACE_SCHEMA_VERSION) && !applied.contains(&46))
        || (applied.contains(&SERVER_CONNECT_SCHEMA_VERSION)
            && !applied.contains(&SERVER_SPACE_SCHEMA_VERSION))
        || (applied.contains(&SERVER_SCHEDULES_SCHEMA_VERSION)
            && !applied.contains(&SERVER_CONNECT_SCHEMA_VERSION))
        || (applied.contains(&SERVER_MACRO_AI_SCHEMA_VERSION)
            && !applied.contains(&SERVER_SCHEDULES_SCHEMA_VERSION))
        || (applied.contains(&48) && !applied.contains(&47))
        || (applied.contains(&47) && !applied.contains(&46))
        || (applied.contains(&19) && !applied.contains(&18))
    {
        return Err(DbError::Migration(
            "Unsupported or inconsistent migration history; database left unchanged".to_string(),
        ));
    }
    Ok(())
}

async fn ensure_schema_migrations_table(connection: &mut SqliteConnection) -> DbResult<()> {
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at TEXT NOT NULL
        );
        "#,
    )
    .execute(&mut *connection)
    .await?;

    Ok(())
}

async fn list_user_tables(connection: &mut SqliteConnection) -> DbResult<Vec<String>> {
    let rows = sqlx::query(
        r#"
        SELECT name
        FROM sqlite_master
        WHERE type = 'table'
          AND name NOT LIKE 'sqlite_%'
          AND name <> 'schema_migrations'
        ORDER BY name ASC
        "#,
    )
    .fetch_all(&mut *connection)
    .await?;

    Ok(rows
        .into_iter()
        .map(|row| row.get::<String, _>("name"))
        .collect())
}

async fn list_applied_migrations(connection: &mut SqliteConnection) -> DbResult<HashSet<i64>> {
    let rows = sqlx::query("SELECT version FROM schema_migrations")
        .fetch_all(&mut *connection)
        .await?;

    Ok(rows
        .into_iter()
        .map(|row| row.get::<i64, _>("version"))
        .collect())
}

pub(crate) async fn apply_migration(
    connection: &mut SqliteConnection,
    version: i64,
    name: String,
    sql: String,
) -> DbResult<()> {
    // Migration SQL is bundled with the application, never provided by a user.
    sqlx::raw_sql(sqlx::AssertSqlSafe(sql))
        .execute(&mut *connection)
        .await?;
    stamp_migration(&mut *connection, version, name).await
}

async fn stamp_migration(
    connection: &mut SqliteConnection,
    version: i64,
    name: String,
) -> DbResult<()> {
    let applied_at = chrono::Utc::now().to_rfc3339();
    sqlx::query(
        r#"
        INSERT OR IGNORE INTO schema_migrations (version, name, applied_at)
        VALUES (?, ?, ?)
        "#,
    )
    .bind(version)
    .bind(&name)
    .bind(applied_at)
    .execute(&mut *connection)
    .await?;

    Ok(())
}

async fn table_columns(
    connection: &mut SqliteConnection,
    table: String,
) -> DbResult<HashSet<String>> {
    let pragma = format!("PRAGMA table_info({})", table);
    // Callers pass internal migration table names, not user input.
    let rows = sqlx::query(sqlx::AssertSqlSafe(pragma))
        .fetch_all(&mut *connection)
        .await?;

    Ok(rows
        .into_iter()
        .map(|row| row.get::<String, _>("name"))
        .collect())
}

async fn table_exists(connection: &mut SqliteConnection, table: String) -> DbResult<bool> {
    let count = sqlx::query_scalar::<_, i64>(
        r#"
        SELECT COUNT(*)
        FROM sqlite_master
        WHERE type = 'table' AND name = ?
        "#,
    )
    .bind(table)
    .fetch_one(&mut *connection)
    .await?;

    Ok(count > 0)
}

async fn upgrade_legacy_schema_to_baseline(connection: &mut SqliteConnection) -> DbResult<()> {
    reconcile_runtime_schema_v5(connection).await
}

// Frozen compatibility transition for version 5 and unversioned legacy adoption.
// Keep these helpers stable. Future schema changes belong to a new migration.
async fn reconcile_runtime_schema_v5(connection: &mut SqliteConnection) -> DbResult<()> {
    ensure_legacy_conversations(&mut *connection).await?;
    ensure_legacy_messages(&mut *connection).await?;
    ensure_conversation_compactions(&mut *connection).await?;
    ensure_legacy_settings(&mut *connection).await?;
    ensure_legacy_git_tables(&mut *connection).await?;
    ensure_legacy_provider_configs(&mut *connection).await?;
    ensure_legacy_ai_models(&mut *connection).await?;
    ensure_legacy_provider_settings(&mut *connection).await?;
    ensure_legacy_speech_provider_configs(&mut *connection).await?;
    ensure_legacy_app_settings(&mut *connection).await?;
    ensure_legacy_terminal_tabs(&mut *connection).await?;
    ensure_legacy_project_context_states(&mut *connection).await?;
    ensure_legacy_session_context_state(&mut *connection).await?;
    ensure_architect_plan_conversation_sync(&mut *connection).await?;
    ensure_conversation_citations(&mut *connection).await?;
    ensure_conversation_toolbox_state(&mut *connection).await?;

    Ok(())
}

async fn ensure_legacy_conversations(connection: &mut SqliteConnection) -> DbResult<()> {
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS conversations (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            description TEXT,
            scope_mode TEXT NOT NULL DEFAULT 'Chat',
            task_id TEXT,
            group_id TEXT,
            project_id TEXT,
            provider_id TEXT,
            model_id TEXT,
            reasoning_effort TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            last_message TEXT,
            message_count INTEGER DEFAULT 0,
            is_pinned INTEGER DEFAULT 0
        );
        "#,
    )
    .execute(&mut *connection)
    .await?;

    let columns = table_columns(&mut *connection, "conversations".to_string()).await?;
    if !columns.contains("description") {
        sqlx::query("ALTER TABLE conversations ADD COLUMN description TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("task_id") {
        sqlx::query("ALTER TABLE conversations ADD COLUMN task_id TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("group_id") {
        sqlx::query("ALTER TABLE conversations ADD COLUMN group_id TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("project_id") {
        sqlx::query("ALTER TABLE conversations ADD COLUMN project_id TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("provider_id") {
        sqlx::query("ALTER TABLE conversations ADD COLUMN provider_id TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("model_id") {
        sqlx::query("ALTER TABLE conversations ADD COLUMN model_id TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("reasoning_effort") {
        sqlx::query("ALTER TABLE conversations ADD COLUMN reasoning_effort TEXT")
            .execute(&mut *connection)
            .await?;
    }
    let scope_mode_was_added = !columns.contains("scope_mode");
    if scope_mode_was_added {
        sqlx::query("ALTER TABLE conversations ADD COLUMN scope_mode TEXT NOT NULL DEFAULT 'Chat'")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("created_at") {
        sqlx::query("ALTER TABLE conversations ADD COLUMN created_at TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("is_pinned") {
        sqlx::query("ALTER TABLE conversations ADD COLUMN is_pinned INTEGER DEFAULT 0")
            .execute(&mut *connection)
            .await?;
    }

    sqlx::query(
        r#"
        UPDATE conversations
        SET created_at = COALESCE(NULLIF(TRIM(created_at), ''), updated_at, CURRENT_TIMESTAMP)
        WHERE created_at IS NULL OR TRIM(created_at) = ''
        "#,
    )
    .execute(&mut *connection)
    .await?;

    backfill_conversation_scope_mode(&mut *connection, scope_mode_was_added).await?;

    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_conversations_scope_mode
        ON conversations(scope_mode, updated_at DESC);
        "#,
    )
    .execute(&mut *connection)
    .await?;
    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_conversations_project_scope
        ON conversations(project_id, updated_at DESC);
        "#,
    )
    .execute(&mut *connection)
    .await?;
    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_conversations_group_scope
        ON conversations(group_id, updated_at DESC);
        "#,
    )
    .execute(&mut *connection)
    .await?;
    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_conversations_task_scope
        ON conversations(task_id, updated_at DESC);
        "#,
    )
    .execute(&mut *connection)
    .await?;

    Ok(())
}

async fn ensure_legacy_messages(connection: &mut SqliteConnection) -> DbResult<()> {
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS messages (
            id TEXT PRIMARY KEY,
            conversation_id TEXT NOT NULL,
            turn_id TEXT,
            role TEXT NOT NULL,
            content TEXT NOT NULL,
            created_at TEXT NOT NULL,
            token_count INTEGER,
            tool_traces_json TEXT,
            hidden_context TEXT,
            provider_input_items_json TEXT,
            provider_turn_state_json TEXT,
            context_refs_json TEXT,
            completion_reason TEXT,
            FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
        );
        "#,
    )
    .execute(&mut *connection)
    .await?;

    let columns = table_columns(&mut *connection, "messages".to_string()).await?;
    if !columns.contains("created_at") {
        sqlx::query("ALTER TABLE messages ADD COLUMN created_at TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("turn_id") {
        sqlx::query("ALTER TABLE messages ADD COLUMN turn_id TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("token_count") {
        sqlx::query("ALTER TABLE messages ADD COLUMN token_count INTEGER")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("tool_traces_json") {
        sqlx::query("ALTER TABLE messages ADD COLUMN tool_traces_json TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("hidden_context") {
        sqlx::query("ALTER TABLE messages ADD COLUMN hidden_context TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("provider_input_items_json") {
        sqlx::query("ALTER TABLE messages ADD COLUMN provider_input_items_json TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("provider_turn_state_json") {
        sqlx::query("ALTER TABLE messages ADD COLUMN provider_turn_state_json TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("context_refs_json") {
        sqlx::query("ALTER TABLE messages ADD COLUMN context_refs_json TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("completion_reason") {
        sqlx::query("ALTER TABLE messages ADD COLUMN completion_reason TEXT")
            .execute(&mut *connection)
            .await?;
    }

    if columns.contains("timestamp") {
        sqlx::query(
            r#"
            UPDATE messages
            SET created_at = COALESCE(NULLIF(TRIM(created_at), ''), timestamp, CURRENT_TIMESTAMP)
            WHERE created_at IS NULL OR TRIM(created_at) = ''
            "#,
        )
        .execute(&mut *connection)
        .await?;
    } else {
        sqlx::query(
            r#"
            UPDATE messages
            SET created_at = COALESCE(NULLIF(TRIM(created_at), ''), CURRENT_TIMESTAMP)
            WHERE created_at IS NULL OR TRIM(created_at) = ''
            "#,
        )
        .execute(&mut *connection)
        .await?;
    }

    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_messages_conversation
        ON messages(conversation_id);
        "#,
    )
    .execute(&mut *connection)
    .await?;

    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_messages_conversation_turn
        ON messages(conversation_id, turn_id);
        "#,
    )
    .execute(&mut *connection)
    .await?;
    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_messages_conversation_created_at_id
        ON messages(conversation_id, created_at, id);
        "#,
    )
    .execute(&mut *connection)
    .await?;
    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_messages_created_at_id
        ON messages(created_at, id);
        "#,
    )
    .execute(&mut *connection)
    .await?;

    Ok(())
}

async fn ensure_architect_plan_conversation_sync(
    connection: &mut SqliteConnection,
) -> DbResult<()> {
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS architect_plan_conversation_sync (
            conversation_id TEXT PRIMARY KEY,
            plan_id TEXT NOT NULL,
            target_branch TEXT NOT NULL,
            transcript_revision TEXT,
            message_count INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
        );
        "#,
    )
    .execute(&mut *connection)
    .await?;

    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_architect_plan_conversation_sync_plan
        ON architect_plan_conversation_sync(plan_id, target_branch, updated_at DESC);
        "#,
    )
    .execute(&mut *connection)
    .await?;

    Ok(())
}

async fn ensure_conversation_citations(connection: &mut SqliteConnection) -> DbResult<()> {
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS conversation_citations (
            id TEXT PRIMARY KEY,
            conversation_id TEXT NOT NULL,
            message_id TEXT NOT NULL,
            type TEXT NOT NULL,
            scope TEXT NOT NULL,
            source TEXT NOT NULL,
            title TEXT NOT NULL,
            snippet TEXT,
            content TEXT,
            url TEXT,
            favicon TEXT,
            path TEXT,
            language TEXT,
            size_bytes INTEGER,
            kind TEXT,
            reason TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
        );
        "#,
    )
    .execute(&mut *connection)
    .await?;

    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_conversation_citations_conversation
        ON conversation_citations(conversation_id, updated_at DESC, id ASC);
        "#,
    )
    .execute(&mut *connection)
    .await?;

    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_conversation_citations_message
        ON conversation_citations(conversation_id, message_id);
        "#,
    )
    .execute(&mut *connection)
    .await?;

    Ok(())
}

async fn ensure_conversation_toolbox_state(connection: &mut SqliteConnection) -> DbResult<()> {
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS conversation_toolbox_state (
            conversation_id TEXT PRIMARY KEY,
            composer_context_refs_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
        );
        "#,
    )
    .execute(&mut *connection)
    .await?;

    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_conversation_toolbox_state_updated_at
        ON conversation_toolbox_state(updated_at DESC);
        "#,
    )
    .execute(&mut *connection)
    .await?;

    Ok(())
}

async fn ensure_conversation_compactions(connection: &mut SqliteConnection) -> DbResult<()> {
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS conversation_compactions (
            conversation_id TEXT PRIMARY KEY,
            up_to_message_id TEXT NOT NULL,
            summary_text TEXT NOT NULL,
            tool_digest_json TEXT NOT NULL,
            used_source_passage_ids_json TEXT NOT NULL,
            interesting_source_passage_ids_json TEXT NOT NULL,
            estimated_tokens_before INTEGER NOT NULL,
            estimated_tokens_after INTEGER NOT NULL,
            fingerprint TEXT NOT NULL,
            version INTEGER NOT NULL DEFAULT 1,
            pruned_tool_context_message_ids_json TEXT NOT NULL DEFAULT '[]',
            reserved_tokens INTEGER,
            footprint_before_json TEXT,
            footprint_after_json TEXT,
            degraded_reason TEXT,
            compaction_kind TEXT,
            compaction_pass TEXT,
            summary_format_version INTEGER,
            summary_source TEXT,
            policy_version INTEGER,
            fingerprint_inputs_json TEXT,
            source_hashes_json TEXT,
            model_context_window_tokens INTEGER,
            provider_id TEXT,
            model_id TEXT,
            checkpoint_health TEXT,
            last_trigger TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
        );
        "#,
    )
    .execute(&mut *connection)
    .await?;

    let columns = table_columns(&mut *connection, "conversation_compactions".to_string()).await?;
    if !columns.contains("version") {
        sqlx::query("ALTER TABLE conversation_compactions ADD COLUMN version INTEGER DEFAULT 1")
            .execute(&mut *connection)
            .await?;
    }
    let optional_columns = [
        (
            "pruned_tool_context_message_ids_json",
            "TEXT NOT NULL DEFAULT '[]'",
        ),
        ("reserved_tokens", "INTEGER"),
        ("footprint_before_json", "TEXT"),
        ("footprint_after_json", "TEXT"),
        ("degraded_reason", "TEXT"),
        ("compaction_kind", "TEXT"),
        ("compaction_pass", "TEXT"),
        ("summary_format_version", "INTEGER"),
        ("summary_source", "TEXT"),
        ("policy_version", "INTEGER"),
        ("fingerprint_inputs_json", "TEXT"),
        ("source_hashes_json", "TEXT"),
        ("model_context_window_tokens", "INTEGER"),
        ("provider_id", "TEXT"),
        ("model_id", "TEXT"),
        ("checkpoint_health", "TEXT"),
        ("last_trigger", "TEXT"),
    ];
    for (column, definition) in optional_columns {
        if !columns.contains(column) {
            let statement = format!(
                "ALTER TABLE conversation_compactions ADD COLUMN {} {}",
                column, definition
            );
            // Both the column name and definition come from the fixed allowlist above.
            sqlx::query(sqlx::AssertSqlSafe(statement))
                .execute(&mut *connection)
                .await?;
        }
    }

    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_conversation_compactions_updated_at
        ON conversation_compactions(updated_at DESC);
        "#,
    )
    .execute(&mut *connection)
    .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS conversation_compaction_events (
            id TEXT PRIMARY KEY,
            conversation_id TEXT NOT NULL,
            trigger TEXT NOT NULL,
            provider_id TEXT,
            model_id TEXT,
            model_context_window_tokens INTEGER,
            tokens_before INTEGER,
            tokens_after INTEGER,
            status TEXT NOT NULL,
            error_code TEXT,
            reason TEXT,
            metadata_json TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
        );
        "#,
    )
    .execute(&mut *connection)
    .await?;

    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_conversation_compaction_events_conversation
        ON conversation_compaction_events(conversation_id, created_at DESC);
        "#,
    )
    .execute(&mut *connection)
    .await?;

    Ok(())
}

async fn ensure_legacy_settings(connection: &mut SqliteConnection) -> DbResult<()> {
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        "#,
    )
    .execute(&mut *connection)
    .await?;

    Ok(())
}

async fn ensure_legacy_git_tables(connection: &mut SqliteConnection) -> DbResult<()> {
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS git_repositories (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            path TEXT NOT NULL,
            default_branch TEXT,
            last_commit TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        "#,
    )
    .execute(&mut *connection)
    .await?;

    sqlx::query(
        r#"
        UPDATE git_repositories
        SET created_at = COALESCE(NULLIF(TRIM(created_at), ''), CURRENT_TIMESTAMP),
            updated_at = COALESCE(NULLIF(TRIM(updated_at), ''), created_at, CURRENT_TIMESTAMP)
        WHERE created_at IS NULL OR TRIM(created_at) = ''
           OR updated_at IS NULL OR TRIM(updated_at) = ''
        "#,
    )
    .execute(&mut *connection)
    .await?;

    sqlx::query(
        r#"
        CREATE UNIQUE INDEX IF NOT EXISTS idx_git_repositories_path
        ON git_repositories(path);
        "#,
    )
    .execute(&mut *connection)
    .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS git_worktrees (
            id TEXT PRIMARY KEY,
            repo_id TEXT NOT NULL,
            project_id TEXT NOT NULL,
            task_id TEXT NOT NULL,
            worktree_name TEXT NOT NULL,
            path TEXT NOT NULL,
            branch TEXT NOT NULL,
            head_commit TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            last_used_at TEXT,
            is_active INTEGER DEFAULT 1,
            is_prunable INTEGER DEFAULT 0,
            FOREIGN KEY (repo_id) REFERENCES git_repositories(id) ON DELETE CASCADE
        );
        "#,
    )
    .execute(&mut *connection)
    .await?;

    sqlx::query(
        r#"
        UPDATE git_worktrees
        SET created_at = COALESCE(NULLIF(TRIM(created_at), ''), CURRENT_TIMESTAMP),
            updated_at = COALESCE(NULLIF(TRIM(updated_at), ''), created_at, CURRENT_TIMESTAMP)
        WHERE created_at IS NULL OR TRIM(created_at) = ''
           OR updated_at IS NULL OR TRIM(updated_at) = ''
        "#,
    )
    .execute(&mut *connection)
    .await?;

    sqlx::query(
        r#"
        CREATE UNIQUE INDEX IF NOT EXISTS idx_git_worktrees_path
        ON git_worktrees(path);
        "#,
    )
    .execute(&mut *connection)
    .await?;
    sqlx::query(
        r#"
        CREATE UNIQUE INDEX IF NOT EXISTS idx_git_worktrees_task
        ON git_worktrees(repo_id, task_id);
        "#,
    )
    .execute(&mut *connection)
    .await?;

    Ok(())
}

async fn ensure_legacy_provider_configs(connection: &mut SqliteConnection) -> DbResult<()> {
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS provider_configs (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            provider_type TEXT NOT NULL,
            base_url TEXT NOT NULL,
            api_key TEXT,
            has_stored_api_key INTEGER NOT NULL DEFAULT 0,
            is_enabled INTEGER DEFAULT 1,
            is_local INTEGER DEFAULT 0,
            auth_status TEXT,
            auth_source TEXT,
            plan_type TEXT,
            account_label TEXT,
            token_expires_at TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        "#,
    )
    .execute(&mut *connection)
    .await?;

    let columns = table_columns(&mut *connection, "provider_configs".to_string()).await?;
    if !columns.contains("created_at") {
        sqlx::query("ALTER TABLE provider_configs ADD COLUMN created_at TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("updated_at") {
        sqlx::query("ALTER TABLE provider_configs ADD COLUMN updated_at TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("api_key") {
        sqlx::query("ALTER TABLE provider_configs ADD COLUMN api_key TEXT")
            .execute(&mut *connection)
            .await?;
    }
    let has_stored_api_key = columns.contains("has_stored_api_key");
    if !has_stored_api_key {
        sqlx::query(
            "ALTER TABLE provider_configs ADD COLUMN has_stored_api_key INTEGER NOT NULL DEFAULT 0",
        )
        .execute(&mut *connection)
        .await?;
    }
    if !columns.contains("auth_status") {
        sqlx::query("ALTER TABLE provider_configs ADD COLUMN auth_status TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("auth_source") {
        sqlx::query("ALTER TABLE provider_configs ADD COLUMN auth_source TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("plan_type") {
        sqlx::query("ALTER TABLE provider_configs ADD COLUMN plan_type TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("account_label") {
        sqlx::query("ALTER TABLE provider_configs ADD COLUMN account_label TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("token_expires_at") {
        sqlx::query("ALTER TABLE provider_configs ADD COLUMN token_expires_at TEXT")
            .execute(&mut *connection)
            .await?;
    }

    if !has_stored_api_key {
        sqlx::query(
            r#"
            UPDATE provider_configs
            SET has_stored_api_key = CASE
                WHEN api_key IS NOT NULL AND TRIM(api_key) <> '' THEN 1
                ELSE 0
            END
            "#,
        )
        .execute(&mut *connection)
        .await?;
    }

    sqlx::query(
        r#"
        UPDATE provider_configs
        SET created_at = COALESCE(NULLIF(TRIM(created_at), ''), CURRENT_TIMESTAMP),
            updated_at = COALESCE(NULLIF(TRIM(updated_at), ''), created_at, CURRENT_TIMESTAMP)
        WHERE created_at IS NULL OR TRIM(created_at) = ''
           OR updated_at IS NULL OR TRIM(updated_at) = ''
        "#,
    )
    .execute(&mut *connection)
    .await?;

    Ok(())
}

async fn ensure_legacy_ai_models(connection: &mut SqliteConnection) -> DbResult<()> {
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS ai_models (
            id TEXT PRIMARY KEY,
            provider_id TEXT NOT NULL,
            model_id TEXT NOT NULL,
            name TEXT NOT NULL,
            description TEXT,
            owned_by TEXT,
            pricing_prompt TEXT,
            pricing_completion TEXT,
            pricing_request TEXT,
            reasoning_efforts_json TEXT,
            default_reasoning_effort TEXT,
            context_window_tokens INTEGER,
            input_limit_tokens INTEGER,
            output_limit_tokens INTEGER,
            context_window_source TEXT,
            context_limits_updated_at TEXT,
            is_enabled INTEGER DEFAULT 1,
            is_manual INTEGER DEFAULT 0,
            first_seen_at TEXT NOT NULL,
            last_seen_at TEXT NOT NULL,
            FOREIGN KEY (provider_id) REFERENCES provider_configs(id) ON DELETE CASCADE
        );
        "#,
    )
    .execute(&mut *connection)
    .await?;

    let columns = table_columns(&mut *connection, "ai_models".to_string()).await?;
    if !columns.contains("first_seen_at") {
        sqlx::query("ALTER TABLE ai_models ADD COLUMN first_seen_at TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("last_seen_at") {
        sqlx::query("ALTER TABLE ai_models ADD COLUMN last_seen_at TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("is_manual") {
        sqlx::query("ALTER TABLE ai_models ADD COLUMN is_manual INTEGER DEFAULT 0")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("reasoning_efforts_json") {
        sqlx::query("ALTER TABLE ai_models ADD COLUMN reasoning_efforts_json TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("default_reasoning_effort") {
        sqlx::query("ALTER TABLE ai_models ADD COLUMN default_reasoning_effort TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("context_window_tokens") {
        sqlx::query("ALTER TABLE ai_models ADD COLUMN context_window_tokens INTEGER")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("input_limit_tokens") {
        sqlx::query("ALTER TABLE ai_models ADD COLUMN input_limit_tokens INTEGER")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("output_limit_tokens") {
        sqlx::query("ALTER TABLE ai_models ADD COLUMN output_limit_tokens INTEGER")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("context_window_source") {
        sqlx::query("ALTER TABLE ai_models ADD COLUMN context_window_source TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("context_limits_updated_at") {
        sqlx::query("ALTER TABLE ai_models ADD COLUMN context_limits_updated_at TEXT")
            .execute(&mut *connection)
            .await?;
    }

    sqlx::query(
        r#"
        UPDATE ai_models
        SET first_seen_at = COALESCE(NULLIF(TRIM(first_seen_at), ''), CURRENT_TIMESTAMP),
            last_seen_at = COALESCE(NULLIF(TRIM(last_seen_at), ''), first_seen_at, CURRENT_TIMESTAMP)
        WHERE first_seen_at IS NULL OR TRIM(first_seen_at) = ''
           OR last_seen_at IS NULL OR TRIM(last_seen_at) = ''
        "#,
    )
    .execute(&mut *connection)
    .await?;

    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_ai_models_provider
        ON ai_models(provider_id);
        "#,
    )
    .execute(&mut *connection)
    .await?;

    Ok(())
}

async fn ensure_legacy_provider_settings(connection: &mut SqliteConnection) -> DbResult<()> {
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS provider_settings (
            provider_id TEXT PRIMARY KEY,
            filter_free_models INTEGER DEFAULT 0,
            copilot_send_timeout_ms INTEGER,
            FOREIGN KEY (provider_id) REFERENCES provider_configs(id) ON DELETE CASCADE
        );
        "#,
    )
    .execute(&mut *connection)
    .await?;

    let columns = table_columns(&mut *connection, "provider_settings".to_string()).await?;
    if !columns.contains("copilot_send_timeout_ms") {
        sqlx::query(
            r#"
            ALTER TABLE provider_settings
            ADD COLUMN copilot_send_timeout_ms INTEGER
            "#,
        )
        .execute(&mut *connection)
        .await?;
    }

    Ok(())
}

async fn ensure_legacy_speech_provider_configs(connection: &mut SqliteConnection) -> DbResult<()> {
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS speech_provider_configs (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            provider_type TEXT NOT NULL,
            base_url TEXT NOT NULL,
            model TEXT NOT NULL,
            has_stored_api_key INTEGER NOT NULL DEFAULT 0,
            is_enabled INTEGER DEFAULT 1,
            is_local INTEGER DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        "#,
    )
    .execute(&mut *connection)
    .await?;

    Ok(())
}

async fn ensure_legacy_app_settings(connection: &mut SqliteConnection) -> DbResult<()> {
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS app_settings (
            key TEXT PRIMARY KEY,
            value_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        "#,
    )
    .execute(&mut *connection)
    .await?;

    Ok(())
}

async fn ensure_legacy_terminal_tabs(connection: &mut SqliteConnection) -> DbResult<()> {
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS terminal_tabs (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            task_id TEXT,
            project_id TEXT NOT NULL,
            project_name TEXT NOT NULL,
            mount_name TEXT NOT NULL,
            workspace_path TEXT NOT NULL,
            cwd TEXT NOT NULL,
            title TEXT NOT NULL,
            prompt_context_json TEXT,
            status TEXT NOT NULL,
            snapshot TEXT NOT NULL DEFAULT '',
            last_command TEXT,
            last_exit_code INTEGER,
            generation INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        "#,
    )
    .execute(&mut *connection)
    .await?;

    let columns = table_columns(&mut *connection, "terminal_tabs".to_string()).await?;
    if !columns.contains("created_at") {
        sqlx::query("ALTER TABLE terminal_tabs ADD COLUMN created_at TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("updated_at") {
        sqlx::query("ALTER TABLE terminal_tabs ADD COLUMN updated_at TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("prompt_context_json") {
        sqlx::query("ALTER TABLE terminal_tabs ADD COLUMN prompt_context_json TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("generation") {
        sqlx::query("ALTER TABLE terminal_tabs ADD COLUMN generation INTEGER NOT NULL DEFAULT 0")
            .execute(&mut *connection)
            .await?;
    }

    sqlx::query(
        r#"
        UPDATE terminal_tabs
        SET created_at = COALESCE(NULLIF(TRIM(created_at), ''), CURRENT_TIMESTAMP),
            updated_at = COALESCE(NULLIF(TRIM(updated_at), ''), created_at, CURRENT_TIMESTAMP)
        WHERE created_at IS NULL OR TRIM(created_at) = ''
           OR updated_at IS NULL OR TRIM(updated_at) = ''
        "#,
    )
    .execute(&mut *connection)
    .await?;

    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_terminal_tabs_updated_at
        ON terminal_tabs(updated_at DESC);
        "#,
    )
    .execute(&mut *connection)
    .await?;
    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_terminal_tabs_task_project
        ON terminal_tabs(task_id, project_id);
        "#,
    )
    .execute(&mut *connection)
    .await?;

    Ok(())
}

async fn ensure_legacy_project_context_states(connection: &mut SqliteConnection) -> DbResult<()> {
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS project_context_states (
            project_id TEXT PRIMARY KEY,
            group_id TEXT,
            focus_project_id TEXT,
            last_plan_id TEXT,
            last_task_id TEXT,
            architect_conversation_id TEXT,
            implement_conversation_id TEXT,
            updated_at TEXT NOT NULL
        );
        "#,
    )
    .execute(&mut *connection)
    .await?;

    let columns = table_columns(&mut *connection, "project_context_states".to_string()).await?;
    if !columns.contains("updated_at") {
        sqlx::query("ALTER TABLE project_context_states ADD COLUMN updated_at TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("group_id") {
        sqlx::query("ALTER TABLE project_context_states ADD COLUMN group_id TEXT")
            .execute(&mut *connection)
            .await?;
    }
    if !columns.contains("focus_project_id") {
        sqlx::query("ALTER TABLE project_context_states ADD COLUMN focus_project_id TEXT")
            .execute(&mut *connection)
            .await?;
    }

    sqlx::query(
        r#"
        UPDATE project_context_states
        SET updated_at = COALESCE(NULLIF(TRIM(updated_at), ''), CURRENT_TIMESTAMP)
        WHERE updated_at IS NULL OR TRIM(updated_at) = ''
        "#,
    )
    .execute(&mut *connection)
    .await?;

    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_project_context_state_updated_at
        ON project_context_states(updated_at DESC);
        "#,
    )
    .execute(&mut *connection)
    .await?;

    Ok(())
}

async fn ensure_legacy_session_context_state(connection: &mut SqliteConnection) -> DbResult<()> {
    if !table_exists(&mut *connection, "session_context_state".to_string()).await? {
        sqlx::query(
            r#"
            CREATE TABLE session_context_state (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                selected_group_id TEXT,
                selected_project_id TEXT,
                mode TEXT,
                updated_at TEXT NOT NULL
            );
            "#,
        )
        .execute(&mut *connection)
        .await?;
    } else {
        let columns = table_columns(&mut *connection, "session_context_state".to_string()).await?;
        if !columns.contains("updated_at") {
            sqlx::query("ALTER TABLE session_context_state ADD COLUMN updated_at TEXT")
                .execute(&mut *connection)
                .await?;
        }

        sqlx::query(
            r#"
            UPDATE session_context_state
            SET updated_at = COALESCE(NULLIF(TRIM(updated_at), ''), CURRENT_TIMESTAMP)
            WHERE updated_at IS NULL OR TRIM(updated_at) = ''
            "#,
        )
        .execute(&mut *connection)
        .await?;
    }

    Ok(())
}

async fn backfill_conversation_scope_mode(
    connection: &mut SqliteConnection,
    force_reclassify_all_rows: bool,
) -> DbResult<()> {
    let query = if force_reclassify_all_rows {
        r#"
        UPDATE conversations
        SET scope_mode = CASE
            WHEN task_id IS NOT NULL AND TRIM(task_id) <> '' THEN 'Implement'
            WHEN (group_id IS NOT NULL AND TRIM(group_id) <> '') OR (project_id IS NOT NULL AND TRIM(project_id) <> '') THEN 'Architect'
            ELSE 'Chat'
        END
        "#
    } else {
        r#"
        UPDATE conversations
        SET scope_mode = CASE
            WHEN task_id IS NOT NULL AND TRIM(task_id) <> '' THEN 'Implement'
            WHEN (group_id IS NOT NULL AND TRIM(group_id) <> '') OR (project_id IS NOT NULL AND TRIM(project_id) <> '') THEN 'Architect'
            ELSE 'Chat'
        END
        WHERE scope_mode IS NULL
           OR TRIM(scope_mode) = ''
           OR scope_mode NOT IN ('Chat', 'Architect', 'Implement')
        "#
    };

    sqlx::query(query).execute(&mut *connection).await?;

    Ok(())
}

async fn insert_default_providers(connection: &mut SqliteConnection) -> DbResult<()> {
    let default_providers = vec![
        (
            "macro-ai",
            "Andrologic",
            "openai",
            "https://lmstudio.andrologic.ai/v1",
            false,
            true,
        ),
        (
            "chatgpt",
            "ChatGPT",
            "chatgpt",
            "https://chatgpt.com/backend-api",
            false,
            false,
        ),
        (
            "copilot",
            "GitHub Copilot",
            "copilot",
            "copilot://cli",
            false,
            false,
        ),
        (
            "openai",
            "OpenAI",
            "openai",
            "https://api.openai.com/v1",
            false,
            false,
        ),
        (
            "zai",
            "z.ai",
            "openai",
            "https://api.z.ai/api/coding/paas/v4",
            false,
            false,
        ),
        (
            "anthropic",
            "Anthropic",
            "anthropic",
            "https://api.anthropic.com/v1",
            false,
            false,
        ),
        (
            "openrouter",
            "OpenRouter",
            "openrouter",
            "https://openrouter.ai/api/v1",
            false,
            false,
        ),
        (
            "minimax",
            "MiniMax",
            "openai",
            "https://api.minimax.io/v1",
            false,
            false,
        ),
        (
            "opencode-go",
            "OpenCode Go",
            "openai",
            "https://opencode.ai/zen/go/v1",
            false,
            false,
        ),
        (
            "ollama",
            "Ollama",
            "ollama",
            "http://localhost:11434/v1",
            true,
            false,
        ),
        (
            "lmstudio",
            "LM Studio",
            "lmstudio",
            "http://localhost:1234/v1",
            true,
            false,
        ),
    ];

    for (id, name, provider_type, base_url, is_local, is_enabled) in default_providers {
        let now = chrono::Utc::now().to_rfc3339();
        sqlx::query(
            r#"
            INSERT OR IGNORE INTO provider_configs (id, name, provider_type, base_url, is_local, is_enabled, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            "#,
        )
        .bind(id)
        .bind(name)
        .bind(provider_type)
        .bind(base_url)
        .bind(is_local as i32)
        .bind(is_enabled as i32)
        .bind(&now)
        .bind(&now)
        .execute(&mut *connection)
        .await?;
    }

    Ok(())
}

async fn insert_default_speech_provider(connection: &mut SqliteConnection) -> DbResult<()> {
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query(
        r#"
        INSERT INTO speech_provider_configs (
            id, name, provider_type, base_url, model, has_stored_api_key,
            is_enabled, is_local, created_at, updated_at
        )
        VALUES (?, ?, 'openai-compatible', ?, ?, 0, 1, 0, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            provider_type = excluded.provider_type,
            base_url = excluded.base_url,
            model = excluded.model,
            is_enabled = 1,
            is_local = 0,
            updated_at = excluded.updated_at
        "#,
    )
    .bind(macro_ai::SPEECH_PROVIDER_ID)
    .bind(macro_ai::PROVIDER_NAME)
    .bind(macro_ai::PROVIDER_BASE_URL)
    .bind(macro_ai::SPEECH_MODEL_ID)
    .bind(&now)
    .bind(&now)
    .execute(&mut *connection)
    .await?;

    sqlx::query(
        r#"
        INSERT OR IGNORE INTO speech_provider_configs (
            id, name, provider_type, base_url, model, has_stored_api_key,
            is_enabled, is_local, created_at, updated_at
        )
        VALUES ('openai-speech', 'OpenAI', 'openai-compatible',
                'https://api.openai.com/v1', 'gpt-4o-mini-transcribe', 0, 0, 0, ?, ?)
        "#,
    )
    .bind(&now)
    .bind(&now)
    .execute(&mut *connection)
    .await?;

    sqlx::query(
        "UPDATE speech_provider_configs SET is_enabled = 0 WHERE id = 'openai-speech' AND has_stored_api_key = 0",
    )
    .execute(&mut *connection)
    .await?;

    Ok(())
}

#[cfg(test)]
pub(crate) mod migration_tests;

#[cfg(test)]
mod tests {
    use super::{
        app_db_path, apply_migration, create_pool, ensure_schema_migrations_table, stamp_migration,
        table_columns, MIGRATION_001_NAME, MIGRATION_001_SQL, MIGRATION_001_VERSION,
    };
    use crate::ai::macro_ai;
    use sqlx::Row;
    use std::path::Path;
    use tempfile::TempDir;

    async fn create_legacy_conversations_table(pool: &sqlx::SqlitePool, extra_columns: &[&str]) {
        let mut columns = vec![
            "id TEXT PRIMARY KEY".to_string(),
            "title TEXT NOT NULL".to_string(),
            "created_at TEXT NOT NULL".to_string(),
            "updated_at TEXT NOT NULL".to_string(),
            "last_message TEXT".to_string(),
            "message_count INTEGER DEFAULT 0".to_string(),
            "is_pinned INTEGER DEFAULT 0".to_string(),
        ];
        columns.extend(extra_columns.iter().map(|column| (*column).to_string()));

        let statement = format!(
            "CREATE TABLE conversations (\n    {}\n)",
            columns.join(",\n    ")
        );

        sqlx::query(sqlx::AssertSqlSafe(statement))
            .execute(pool)
            .await
            .expect("create legacy conversations");
    }

    async fn seed_legacy_conversation(pool: &sqlx::SqlitePool, columns: &[&str], values_sql: &str) {
        let mut insert_columns = vec![
            "id",
            "title",
            "created_at",
            "updated_at",
            "message_count",
            "is_pinned",
        ];
        insert_columns.extend(columns.iter().copied());

        let statement = format!(
            "INSERT INTO conversations ({}) VALUES {}",
            insert_columns.join(", "),
            values_sql
        );

        sqlx::query(sqlx::AssertSqlSafe(statement))
            .execute(pool)
            .await
            .expect("seed legacy conversations");
    }

    async fn assert_conversation_scopes_and_indexes(
        pool: &sqlx::SqlitePool,
        expected_scopes: &[(&str, &str)],
    ) {
        let rows = sqlx::query(
            r#"
            SELECT id, scope_mode
            FROM conversations
            ORDER BY id ASC
            "#,
        )
        .fetch_all(pool)
        .await
        .expect("scope rows");

        let scopes = rows
            .into_iter()
            .map(|row| {
                (
                    row.get::<String, _>("id"),
                    row.get::<String, _>("scope_mode"),
                )
            })
            .collect::<Vec<_>>();

        let expected = expected_scopes
            .iter()
            .map(|(id, scope)| ((*id).to_string(), (*scope).to_string()))
            .collect::<Vec<_>>();

        assert_eq!(scopes, expected);

        let scope_mode_exists = sqlx::query(
            r#"
            SELECT COUNT(*) AS count
            FROM pragma_table_info('conversations')
            WHERE name = 'scope_mode'
            "#,
        )
        .fetch_one(pool)
        .await
        .expect("scope_mode pragma")
        .get::<i64, _>("count");
        assert_eq!(scope_mode_exists, 1);

        let index_names = sqlx::query(
            r#"
            SELECT name
            FROM sqlite_master
            WHERE type = 'index'
              AND name IN (
                'idx_conversations_scope_mode',
                'idx_conversations_project_scope',
                'idx_conversations_group_scope',
                'idx_conversations_task_scope'
              )
            ORDER BY name ASC
            "#,
        )
        .fetch_all(pool)
        .await
        .expect("index lookup")
        .into_iter()
        .map(|row| row.get::<String, _>("name"))
        .collect::<Vec<_>>();

        assert_eq!(
            index_names,
            vec![
                "idx_conversations_group_scope".to_string(),
                "idx_conversations_project_scope".to_string(),
                "idx_conversations_scope_mode".to_string(),
                "idx_conversations_task_scope".to_string(),
            ]
        );
    }

    async fn assert_migration_001_applied(pool: &sqlx::SqlitePool) {
        let row = sqlx::query(
            r#"
            SELECT version, name
            FROM schema_migrations
            WHERE version = 1
            "#,
        )
        .fetch_one(pool)
        .await
        .expect("migration 001 row");

        assert_eq!(row.get::<i64, _>("version"), 1);
        assert_eq!(row.get::<String, _>("name"), "001_initial");
    }

    async fn assert_agent_runs_migration_applied(pool: &sqlx::SqlitePool) {
        let row = sqlx::query("SELECT name FROM schema_migrations WHERE version = 3")
            .fetch_one(pool)
            .await
            .expect("migration 003 row");
        assert_eq!(row.get::<String, _>("name"), "003_agent_runs");
    }

    async fn assert_message_search_migration_applied(pool: &sqlx::SqlitePool) {
        let row = sqlx::query("SELECT name FROM schema_migrations WHERE version = 4")
            .fetch_one(pool)
            .await
            .expect("migration 004 row");
        assert_eq!(row.get::<String, _>("name"), "004_message_search");
    }

    async fn apply_baseline_in_transaction(pool: &sqlx::SqlitePool) {
        let mut transaction = pool.begin().await.expect("begin baseline transaction");
        ensure_schema_migrations_table(&mut *transaction)
            .await
            .expect("schema migrations table");
        apply_migration(
            &mut *transaction,
            MIGRATION_001_VERSION,
            MIGRATION_001_NAME.to_string(),
            MIGRATION_001_SQL.to_string(),
        )
        .await
        .expect("apply baseline");
        transaction
            .commit()
            .await
            .expect("commit baseline transaction");
    }

    async fn stamp_baseline_in_transaction(pool: &sqlx::SqlitePool) {
        let mut transaction = pool.begin().await.expect("begin stamp transaction");
        ensure_schema_migrations_table(&mut *transaction)
            .await
            .expect("schema migrations table");
        stamp_migration(
            &mut *transaction,
            MIGRATION_001_VERSION,
            MIGRATION_001_NAME.to_string(),
        )
        .await
        .expect("stamp baseline");
        transaction
            .commit()
            .await
            .expect("commit stamp transaction");
    }

    #[test]
    fn app_db_path_is_rooted_in_app_data_dir() {
        let app_dir = Path::new("/tmp/macro-app-data");
        assert_eq!(app_db_path(app_dir), app_dir.join("macro.db"));
    }

    #[tokio::test]
    async fn create_pool_applies_sql_baseline_to_empty_db() {
        let temp_dir = TempDir::new().expect("temp dir");
        let db_path = temp_dir.path().join("macro.db");
        let pool = create_pool(&db_path).await.expect("db pool");

        let table_names = sqlx::query(
            r#"
            SELECT name
            FROM sqlite_master
            WHERE type = 'table'
              AND name IN (
                'architect_plan_conversation_sync',
                'agent_runs',
                'agent_run_transitions',
                'conversation_citations',
                'conversation_action_receipts',
                'conversation_management',
                'conversation_response_versions',
                'conversation_tool_trace_revisions',
                'conversation_toolbox_state',
                'schema_migrations',
                'conversations',
                'messages',
                'settings',
                'git_repositories',
                'git_worktrees',
                'provider_configs',
                'speech_provider_configs',
                'ai_models',
                'provider_settings',
                'app_settings',
                'terminal_tabs',
                'project_context_states',
                'session_context_state'
              )
            ORDER BY name ASC
            "#,
        )
        .fetch_all(&pool)
        .await
        .expect("table lookup")
        .into_iter()
        .map(|row| row.get::<String, _>("name"))
        .collect::<Vec<_>>();

        assert_eq!(
            table_names,
            vec![
                "agent_run_transitions".to_string(),
                "agent_runs".to_string(),
                "ai_models".to_string(),
                "app_settings".to_string(),
                "architect_plan_conversation_sync".to_string(),
                "conversation_action_receipts".to_string(),
                "conversation_citations".to_string(),
                "conversation_management".to_string(),
                "conversation_response_versions".to_string(),
                "conversation_tool_trace_revisions".to_string(),
                "conversation_toolbox_state".to_string(),
                "conversations".to_string(),
                "git_repositories".to_string(),
                "git_worktrees".to_string(),
                "messages".to_string(),
                "project_context_states".to_string(),
                "provider_configs".to_string(),
                "provider_settings".to_string(),
                "schema_migrations".to_string(),
                "session_context_state".to_string(),
                "settings".to_string(),
                "speech_provider_configs".to_string(),
                "terminal_tabs".to_string(),
            ]
        );

        assert_migration_001_applied(&pool).await;
        assert_agent_runs_migration_applied(&pool).await;
        assert_message_search_migration_applied(&pool).await;
    }

    #[tokio::test]
    async fn create_pool_upgrades_local_pilot_version_five_without_losing_its_trace_schema() {
        let temp_dir = TempDir::new().expect("temp dir");
        let db_path = temp_dir.path().join("macro.db");
        let pool = create_pool(&db_path).await.expect("initial pool");
        sqlx::query(
            "UPDATE schema_migrations SET name = '005_pilot_tool_trace_revisions' WHERE version = 5",
        )
        .execute(&pool)
        .await
        .expect("emulate local Pilot version five");
        super::migration_tests::drop_agsdl(&mut *pool.acquire().await.unwrap()).await;
        super::inactive_storage::tests::remove_reference_schema_in(
            &mut *pool.acquire().await.unwrap(),
        )
        .await;
        super::conversation_catalog::remove_reference_schema(&pool)
            .await
            .unwrap();
        super::conversation_content::remove_reference_schema(&pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM schema_migrations WHERE version >= 10")
            .execute(&pool)
            .await
            .expect("emulate a version-five migration history");
        sqlx::query("DROP INDEX idx_messages_created_at_id")
            .execute(&pool)
            .await
            .expect("emulate missing runtime index");
        pool.close().await;

        let upgraded = create_pool(&db_path).await.expect("upgrade Pilot database");
        let runtime_name: String =
            sqlx::query_scalar("SELECT name FROM schema_migrations WHERE version = 5")
                .fetch_one(&upgraded)
                .await
                .expect("normalized runtime migration stamp");
        assert_eq!(runtime_name, "005_runtime_schema");
        let pilot_name: String =
            sqlx::query_scalar("SELECT name FROM schema_migrations WHERE version = 10")
                .fetch_one(&upgraded)
                .await
                .expect("Pilot migration stamp");
        assert_eq!(pilot_name, "010_pilot_tool_trace_revisions");
        let index_count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_messages_created_at_id'",
        )
        .fetch_one(&upgraded)
        .await
        .expect("runtime index");
        assert_eq!(index_count, 1);
        let trace_count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'conversation_tool_trace_revisions'",
        )
        .fetch_one(&upgraded)
        .await
        .expect("Pilot trace table");
        assert_eq!(trace_count, 1);
    }

    #[tokio::test]
    async fn create_pool_applies_agent_run_migration_to_existing_baseline() {
        let temp_dir = TempDir::new().expect("temp dir");
        let db_path = temp_dir.path().join("macro.db");
        let db_url = format!("sqlite:{}?mode=rwc", db_path.display());
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect(&db_url)
            .await
            .expect("baseline pool");
        apply_baseline_in_transaction(&pool).await;
        sqlx::query(
            r#"
            INSERT INTO schema_migrations (version, name, applied_at)
            VALUES (2, '002_disable_unconfigured_default_providers', '2026-08-10T00:00:00Z')
            "#,
        )
        .execute(&pool)
        .await
        .expect("stamp previously shipped migration 002");
        drop(pool);

        let migrated = create_pool(&db_path).await.expect("migrated pool");
        assert_migration_001_applied(&migrated).await;
        assert_agent_runs_migration_applied(&migrated).await;
        assert_message_search_migration_applied(&migrated).await;
        let table_count = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'agent_runs'",
        )
        .fetch_one(&migrated)
        .await
        .expect("agent runs table");
        assert_eq!(table_count, 1);
    }

    #[tokio::test]
    async fn create_pool_adds_chat_bootstrap_indexes_and_architect_sync_schema() {
        let temp_dir = TempDir::new().expect("temp dir");
        let db_path = temp_dir.path().join("macro.db");
        let pool = create_pool(&db_path).await.expect("db pool");

        let index_names = sqlx::query(
            r#"
            SELECT name
            FROM sqlite_master
            WHERE type = 'index'
              AND name IN (
                'idx_messages_conversation_created_at_id',
                'idx_messages_created_at_id',
                'idx_architect_plan_conversation_sync_plan',
                'idx_conversation_citations_conversation',
                'idx_conversation_citations_message',
                'idx_conversation_toolbox_state_updated_at'
              )
            ORDER BY name ASC
            "#,
        )
        .fetch_all(&pool)
        .await
        .expect("index lookup")
        .into_iter()
        .map(|row| row.get::<String, _>("name"))
        .collect::<Vec<_>>();

        assert_eq!(
            index_names,
            vec![
                "idx_architect_plan_conversation_sync_plan".to_string(),
                "idx_conversation_citations_conversation".to_string(),
                "idx_conversation_citations_message".to_string(),
                "idx_conversation_toolbox_state_updated_at".to_string(),
                "idx_messages_conversation_created_at_id".to_string(),
                "idx_messages_created_at_id".to_string(),
            ]
        );

        let sync_columns = sqlx::query(
            r#"
            SELECT name
            FROM pragma_table_info('architect_plan_conversation_sync')
            ORDER BY cid ASC
            "#,
        )
        .fetch_all(&pool)
        .await
        .expect("sync table columns")
        .into_iter()
        .map(|row| row.get::<String, _>("name"))
        .collect::<Vec<_>>();

        assert_eq!(
            sync_columns,
            vec![
                "conversation_id".to_string(),
                "plan_id".to_string(),
                "target_branch".to_string(),
                "transcript_revision".to_string(),
                "message_count".to_string(),
                "updated_at".to_string(),
            ]
        );

        let citation_columns = sqlx::query(
            r#"
            SELECT name
            FROM pragma_table_info('conversation_citations')
            ORDER BY cid ASC
            "#,
        )
        .fetch_all(&pool)
        .await
        .expect("citation table columns")
        .into_iter()
        .map(|row| row.get::<String, _>("name"))
        .collect::<Vec<_>>();

        assert_eq!(
            citation_columns,
            vec![
                "id".to_string(),
                "conversation_id".to_string(),
                "message_id".to_string(),
                "type".to_string(),
                "scope".to_string(),
                "source".to_string(),
                "title".to_string(),
                "snippet".to_string(),
                "content".to_string(),
                "url".to_string(),
                "favicon".to_string(),
                "path".to_string(),
                "language".to_string(),
                "size_bytes".to_string(),
                "kind".to_string(),
                "reason".to_string(),
                "created_at".to_string(),
                "updated_at".to_string(),
            ]
        );

        let toolbox_columns = sqlx::query(
            r#"
            SELECT name
            FROM pragma_table_info('conversation_toolbox_state')
            ORDER BY cid ASC
            "#,
        )
        .fetch_all(&pool)
        .await
        .expect("toolbox table columns")
        .into_iter()
        .map(|row| row.get::<String, _>("name"))
        .collect::<Vec<_>>();

        assert_eq!(
            toolbox_columns,
            vec![
                "conversation_id".to_string(),
                "composer_context_refs_json".to_string(),
                "created_at".to_string(),
                "updated_at".to_string(),
            ]
        );
    }

    #[tokio::test]
    async fn create_pool_runs_git_tracking_migrations() {
        let temp_dir = TempDir::new().expect("temp dir");
        let db_path = temp_dir.path().join("macro.db");
        let pool = create_pool(&db_path).await.expect("db pool");

        let table_names = sqlx::query(
            r#"
            SELECT name
            FROM sqlite_master
            WHERE type = 'table' AND name IN ('git_repositories', 'git_worktrees')
            ORDER BY name ASC
            "#,
        )
        .fetch_all(&pool)
        .await
        .expect("table lookup")
        .into_iter()
        .map(|row| row.get::<String, _>("name"))
        .collect::<Vec<_>>();

        assert_eq!(table_names, vec!["git_repositories", "git_worktrees"]);
        assert_migration_001_applied(&pool).await;
    }

    #[tokio::test]
    async fn create_pool_inserts_managed_and_new_default_providers() {
        let temp_dir = TempDir::new().expect("temp dir");
        let db_path = temp_dir.path().join("macro.db");
        let pool = create_pool(&db_path).await.expect("db pool");

        let providers = sqlx::query(
            r#"
            SELECT id, name, provider_type, base_url, is_enabled
            FROM provider_configs
            WHERE id IN ('macro-ai', 'minimax', 'opencode-go')
            ORDER BY id ASC
            "#,
        )
        .fetch_all(&pool)
        .await
        .expect("default provider rows")
        .into_iter()
        .map(|row| {
            (
                row.get::<String, _>("id"),
                row.get::<String, _>("name"),
                row.get::<String, _>("provider_type"),
                row.get::<String, _>("base_url"),
                row.get::<i64, _>("is_enabled") != 0,
            )
        })
        .collect::<Vec<_>>();

        assert_eq!(
            providers,
            vec![
                (
                    "macro-ai".to_string(),
                    "Andrologic".to_string(),
                    "openai".to_string(),
                    "https://lmstudio.andrologic.ai/v1".to_string(),
                    true,
                ),
                (
                    "minimax".to_string(),
                    "MiniMax".to_string(),
                    "openai".to_string(),
                    "https://api.minimax.io/v1".to_string(),
                    false,
                ),
                (
                    "opencode-go".to_string(),
                    "OpenCode Go".to_string(),
                    "openai".to_string(),
                    "https://opencode.ai/zen/go/v1".to_string(),
                    false,
                ),
            ]
        );
    }

    #[tokio::test]
    async fn create_pool_inserts_and_restores_the_default_speech_providers() {
        let temp_dir = TempDir::new().expect("temp dir");
        let db_path = temp_dir.path().join("macro.db");
        let pool = create_pool(&db_path).await.expect("db pool");

        let provider = sqlx::query(
            r#"
            SELECT name, provider_type, base_url, model, has_stored_api_key, is_enabled, is_local
            FROM speech_provider_configs
            WHERE id = 'openai-speech'
            "#,
        )
        .fetch_one(&pool)
        .await
        .expect("default speech provider");
        assert_eq!(provider.get::<String, _>("name"), "OpenAI");
        assert_eq!(
            provider.get::<String, _>("provider_type"),
            "openai-compatible"
        );
        assert_eq!(
            provider.get::<String, _>("base_url"),
            "https://api.openai.com/v1"
        );
        assert_eq!(provider.get::<String, _>("model"), "gpt-4o-mini-transcribe");
        assert_eq!(provider.get::<i64, _>("has_stored_api_key"), 0);
        assert_eq!(provider.get::<i64, _>("is_enabled"), 0);
        assert_eq!(provider.get::<i64, _>("is_local"), 0);

        let managed = sqlx::query(
            r#"
            SELECT name, provider_type, base_url, model, has_stored_api_key, is_enabled, is_local
            FROM speech_provider_configs
            WHERE id = ?
            "#,
        )
        .bind(macro_ai::SPEECH_PROVIDER_ID)
        .fetch_one(&pool)
        .await
        .expect("managed Andrologic speech provider");
        assert_eq!(managed.get::<String, _>("name"), macro_ai::PROVIDER_NAME);
        assert_eq!(
            managed.get::<String, _>("provider_type"),
            "openai-compatible"
        );
        assert_eq!(
            managed.get::<String, _>("base_url"),
            macro_ai::PROVIDER_BASE_URL
        );
        assert_eq!(managed.get::<String, _>("model"), macro_ai::SPEECH_MODEL_ID);
        assert_eq!(managed.get::<i64, _>("has_stored_api_key"), 0);
        assert_eq!(managed.get::<i64, _>("is_enabled"), 1);
        assert_eq!(managed.get::<i64, _>("is_local"), 0);

        sqlx::query("DELETE FROM speech_provider_configs WHERE id IN ('openai-speech', ?)")
            .bind(macro_ai::SPEECH_PROVIDER_ID)
            .execute(&pool)
            .await
            .expect("delete default speech provider");
        drop(pool);

        let reopened = create_pool(&db_path).await.expect("reopened db pool");
        let count = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM speech_provider_configs WHERE id IN ('openai-speech', ?)",
        )
        .bind(macro_ai::SPEECH_PROVIDER_ID)
        .fetch_one(&reopened)
        .await
        .expect("restored default speech provider");
        assert_eq!(count, 2);
    }

    #[tokio::test]
    async fn create_pool_backfills_missing_new_default_providers_into_existing_runtime_db() {
        let temp_dir = TempDir::new().expect("temp dir");
        let db_path = temp_dir.path().join("macro.db");
        let pool = create_pool(&db_path).await.expect("db pool");

        sqlx::query(
            "DELETE FROM provider_configs WHERE id IN ('macro-ai', 'minimax', 'opencode-go')",
        )
        .execute(&pool)
        .await
        .expect("delete new defaults");

        drop(pool);

        let migrated_pool = create_pool(&db_path).await.expect("reopened db pool");

        let count = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM provider_configs WHERE id IN ('macro-ai', 'minimax', 'opencode-go')",
        )
        .fetch_one(&migrated_pool)
        .await
        .expect("count new defaults");

        assert_eq!(count, 3);
    }

    #[tokio::test]
    async fn create_pool_stamps_existing_runtime_schema_without_schema_migrations() {
        let temp_dir = TempDir::new().expect("temp dir");
        let db_path = temp_dir.path().join("macro.db");
        let db_url = format!("sqlite:{}?mode=rwc", db_path.display());
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect(&db_url)
            .await
            .expect("baseline pool");

        apply_baseline_in_transaction(&pool).await;

        sqlx::query("DROP TABLE schema_migrations")
            .execute(&pool)
            .await
            .expect("drop schema migrations");

        drop(pool);

        let migrated_pool = create_pool(&db_path).await.expect("migrated pool");
        assert_migration_001_applied(&migrated_pool).await;

        let reapplied_pool = create_pool(&db_path).await.expect("reapplied pool");
        assert_migration_001_applied(&reapplied_pool).await;
    }

    #[tokio::test]
    async fn create_pool_recovers_agent_run_migration_metadata_without_recreating_its_table() {
        let temp_dir = TempDir::new().expect("temp dir");
        let db_path = temp_dir.path().join("macro.db");
        let pool = create_pool(&db_path).await.expect("initial pool");
        super::migration_tests::drop_agsdl(&mut *pool.acquire().await.unwrap()).await;
        super::inactive_storage::tests::remove_reference_schema_in(
            &mut *pool.acquire().await.unwrap(),
        )
        .await;
        super::conversation_catalog::remove_reference_schema(&pool)
            .await
            .unwrap();
        super::conversation_content::remove_reference_schema(&pool)
            .await
            .unwrap();
        // Reproduce the historical agent-run schema before the later, non-idempotent
        // additive migrations. The missing metadata belongs to that schema.
        for statement in [
            "DROP TRIGGER conversation_goal_audit_run_status",
            "DROP TABLE conversation_goal_audit_runs",
            "DROP TABLE conversation_goal_audits",
            "DROP TABLE conversation_goals",
        ] {
            sqlx::query(statement).execute(&pool).await.unwrap();
        }
        sqlx::query("DROP TABLE agent_run_transitions")
            .execute(&pool)
            .await
            .expect("drop transition journal");
        sqlx::query("DROP TABLE tool_invocations")
            .execute(&pool)
            .await
            .expect("drop tool journal");
        sqlx::query("ALTER TABLE messages DROP COLUMN generation_attempts_json")
            .execute(&pool)
            .await
            .expect("drop generation attempt column");
        sqlx::query("DROP TABLE schema_migrations")
            .execute(&pool)
            .await
            .expect("drop migration metadata");
        drop(pool);

        let recovered = create_pool(&db_path)
            .await
            .expect("recover migration metadata");
        assert_migration_001_applied(&recovered).await;
        assert_agent_runs_migration_applied(&recovered).await;
        let table_count = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'agent_runs'",
        )
        .fetch_one(&recovered)
        .await
        .expect("agent runs table count");
        assert_eq!(table_count, 1);
    }

    #[tokio::test]
    async fn create_pool_backfills_additive_ai_model_columns_for_already_migrated_db() {
        let temp_dir = TempDir::new().expect("temp dir");
        let db_path = temp_dir.path().join("macro.db");
        let db_url = format!("sqlite:{}?mode=rwc", db_path.display());
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect(&db_url)
            .await
            .expect("baseline pool");

        apply_baseline_in_transaction(&pool).await;

        let columns_before = sqlx::query(
            r#"
            SELECT name
            FROM pragma_table_info('ai_models')
            ORDER BY cid ASC
            "#,
        )
        .fetch_all(&pool)
        .await
        .expect("ai_models columns before")
        .into_iter()
        .map(|row| row.get::<String, _>("name"))
        .collect::<Vec<_>>();

        assert!(!columns_before.contains(&"reasoning_efforts_json".to_string()));
        assert!(!columns_before.contains(&"default_reasoning_effort".to_string()));

        drop(pool);

        let migrated_pool = create_pool(&db_path).await.expect("migrated pool");
        let columns_after = sqlx::query(
            r#"
            SELECT name
            FROM pragma_table_info('ai_models')
            ORDER BY cid ASC
            "#,
        )
        .fetch_all(&migrated_pool)
        .await
        .expect("ai_models columns after")
        .into_iter()
        .map(|row| row.get::<String, _>("name"))
        .collect::<Vec<_>>();

        assert!(columns_after.contains(&"reasoning_efforts_json".to_string()));
        assert!(columns_after.contains(&"default_reasoning_effort".to_string()));
    }

    #[tokio::test]
    async fn create_pool_backfills_copilot_timeout_provider_setting_for_already_migrated_db() {
        let temp_dir = TempDir::new().expect("temp dir");
        let db_path = temp_dir.path().join("macro.db");
        let db_url = format!("sqlite:{}?mode=rwc", db_path.display());
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect(&db_url)
            .await
            .expect("legacy pool");

        stamp_baseline_in_transaction(&pool).await;
        sqlx::query(
            r#"
            CREATE TABLE provider_settings (
                provider_id TEXT PRIMARY KEY,
                filter_free_models INTEGER DEFAULT 0
            )
            "#,
        )
        .execute(&pool)
        .await
        .expect("legacy provider_settings");

        drop(pool);

        let migrated_pool = create_pool(&db_path).await.expect("migrated pool");
        let mut connection = migrated_pool
            .acquire()
            .await
            .expect("provider settings connection");
        let columns = table_columns(&mut *connection, "provider_settings".to_string())
            .await
            .expect("provider_settings columns");

        assert!(columns.contains("copilot_send_timeout_ms"));
    }

    #[tokio::test]
    async fn create_pool_backfills_conversation_scope_mode() {
        let temp_dir = TempDir::new().expect("temp dir");
        let db_path = temp_dir.path().join("macro.db");
        let db_url = format!("sqlite:{}?mode=rwc", db_path.display());
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect(&db_url)
            .await
            .expect("legacy pool");

        create_legacy_conversations_table(
            &pool,
            &[
                "description TEXT",
                "task_id TEXT",
                "group_id TEXT",
                "project_id TEXT",
            ],
        )
        .await;
        seed_legacy_conversation(
            &pool,
            &["description", "task_id", "group_id", "project_id"],
            r#"(
                'chat-conv', 'Chat', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0, NULL, NULL, NULL, NULL
            ), (
                'architect-conv', 'Architect', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0, NULL, NULL, 'group-1', NULL
            ), (
                'implement-conv', 'Implement', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0, NULL, 'task-1', NULL, 'project-1'
            )"#,
        )
        .await;

        drop(pool);

        let migrated_pool = create_pool(&db_path).await.expect("migrated pool");
        assert_conversation_scopes_and_indexes(
            &migrated_pool,
            &[
                ("architect-conv", "Architect"),
                ("chat-conv", "Chat"),
                ("implement-conv", "Implement"),
            ],
        )
        .await;
    }

    #[tokio::test]
    async fn create_pool_backfills_scope_mode_when_task_id_column_is_missing() {
        let temp_dir = TempDir::new().expect("temp dir");
        let db_path = temp_dir.path().join("macro.db");
        let db_url = format!("sqlite:{}?mode=rwc", db_path.display());
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect(&db_url)
            .await
            .expect("legacy pool");

        create_legacy_conversations_table(&pool, &["group_id TEXT", "project_id TEXT"]).await;
        seed_legacy_conversation(
            &pool,
            &["group_id", "project_id"],
            r#"(
                'architect-conv', 'Architect', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0, 'group-1', NULL
            ), (
                'chat-conv', 'Chat', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0, NULL, NULL
            )"#,
        )
        .await;

        drop(pool);

        let migrated_pool = create_pool(&db_path).await.expect("migrated pool");
        assert_conversation_scopes_and_indexes(
            &migrated_pool,
            &[("architect-conv", "Architect"), ("chat-conv", "Chat")],
        )
        .await;
    }

    #[tokio::test]
    async fn create_pool_backfills_scope_mode_when_group_id_column_is_missing() {
        let temp_dir = TempDir::new().expect("temp dir");
        let db_path = temp_dir.path().join("macro.db");
        let db_url = format!("sqlite:{}?mode=rwc", db_path.display());
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect(&db_url)
            .await
            .expect("legacy pool");

        create_legacy_conversations_table(&pool, &["task_id TEXT", "project_id TEXT"]).await;
        seed_legacy_conversation(
            &pool,
            &["task_id", "project_id"],
            r#"(
                'implement-conv', 'Implement', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0, 'task-1', 'project-1'
            ), (
                'architect-conv', 'Architect', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0, NULL, 'project-1'
            )"#,
        )
        .await;

        drop(pool);

        let migrated_pool = create_pool(&db_path).await.expect("migrated pool");
        assert_conversation_scopes_and_indexes(
            &migrated_pool,
            &[
                ("architect-conv", "Architect"),
                ("implement-conv", "Implement"),
            ],
        )
        .await;
    }

    #[tokio::test]
    async fn create_pool_backfills_scope_mode_when_project_id_column_is_missing() {
        let temp_dir = TempDir::new().expect("temp dir");
        let db_path = temp_dir.path().join("macro.db");
        let db_url = format!("sqlite:{}?mode=rwc", db_path.display());
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect(&db_url)
            .await
            .expect("legacy pool");

        create_legacy_conversations_table(&pool, &["task_id TEXT", "group_id TEXT"]).await;
        seed_legacy_conversation(
            &pool,
            &["task_id", "group_id"],
            r#"(
                'implement-conv', 'Implement', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0, 'task-1', NULL
            ), (
                'architect-conv', 'Architect', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0, NULL, 'group-1'
            )"#,
        )
        .await;

        drop(pool);

        let migrated_pool = create_pool(&db_path).await.expect("migrated pool");
        assert_conversation_scopes_and_indexes(
            &migrated_pool,
            &[
                ("architect-conv", "Architect"),
                ("implement-conv", "Implement"),
            ],
        )
        .await;
    }

    #[tokio::test]
    async fn create_pool_backfills_scope_mode_for_minimal_legacy_conversations_table() {
        let temp_dir = TempDir::new().expect("temp dir");
        let db_path = temp_dir.path().join("macro.db");
        let db_url = format!("sqlite:{}?mode=rwc", db_path.display());
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect(&db_url)
            .await
            .expect("legacy pool");

        create_legacy_conversations_table(&pool, &[]).await;
        seed_legacy_conversation(
            &pool,
            &[],
            r#"(
                'chat-conv', 'Chat', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0
            )"#,
        )
        .await;

        drop(pool);

        let migrated_pool = create_pool(&db_path).await.expect("migrated pool");
        assert_conversation_scopes_and_indexes(&migrated_pool, &[("chat-conv", "Chat")]).await;
    }

    #[tokio::test]
    async fn create_pool_normalizes_invalid_existing_scope_mode_values() {
        let temp_dir = TempDir::new().expect("temp dir");
        let db_path = temp_dir.path().join("macro.db");
        let db_url = format!("sqlite:{}?mode=rwc", db_path.display());
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect(&db_url)
            .await
            .expect("legacy pool");

        create_legacy_conversations_table(
            &pool,
            &[
                "scope_mode TEXT",
                "task_id TEXT",
                "group_id TEXT",
                "project_id TEXT",
            ],
        )
        .await;
        seed_legacy_conversation(
            &pool,
            &["scope_mode", "task_id", "group_id", "project_id"],
            r#"(
                'blank-scope', 'Blank', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0, '', NULL, NULL, NULL
            ), (
                'invalid-scope', 'Invalid', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, 0, 'Weird', NULL, 'group-1', NULL
            )"#,
        )
        .await;

        drop(pool);

        let migrated_pool = create_pool(&db_path).await.expect("migrated pool");
        assert_conversation_scopes_and_indexes(
            &migrated_pool,
            &[("blank-scope", "Chat"), ("invalid-scope", "Architect")],
        )
        .await;
    }
}

#[cfg(test)]
mod argentic_schema_tests;
#[cfg(test)]
mod server_schema_tests;
