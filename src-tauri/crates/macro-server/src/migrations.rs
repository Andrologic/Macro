//! Migrations of `macro.db`, in the order a new space applies them.
//!
//! Desktop owns the SQL files, and its own runner also adopts older profiles. A
//! space never has such a history, so this list is enough. A Desktop test
//! includes this file and checks that both runners produce the same schema.
use sqlx::SqliteConnection;

pub struct Migration {
    pub version: i64,
    pub name: &'static str,
    sql: &'static str,
}

macro_rules! migrations {
    ($($version:literal $name:literal $($sql:expr),+;)+) => {
        &[$(Migration { version: $version, name: $name, sql: concat!($($sql),+) }),+]
    };
}

macro_rules! file {
    ($file:literal) => {
        include_str!(concat!("../../../src/db/migrations/", $file, ".sql"))
    };
}

/// Published entries never change. New ones are appended.
pub const MIGRATIONS: &[Migration] = migrations! {
    1 "001_initial" file!("001_initial");
    3 "003_agent_runs" file!("002_agent_runs");
    4 "004_message_search" file!("004_message_search");
    5 "005_runtime_schema" file!("005_runtime_schema_fresh"), file!("005_runtime_schema_check");
    6 "006_generation_attempts" file!("006_generation_attempts");
    7 "007_tool_invocations" file!("007_tool_invocations");
    8 "008_agent_run_transitions" file!("008_agent_run_transitions");
    9 "009_conversation_goals" file!("009_conversation_goals");
    10 "010_pilot_tool_trace_revisions" file!("006_pilot_tool_trace_revisions");
    11 "011_conversation_management" file!("007_conversation_management");
    12 "012_pilot_files" file!("012_pilot_files");
    13 "013_conversation_content_versions" file!("013_conversation_content_versions");
    14 "014_conversation_catalog_version" file!("014_conversation_catalog_version");
    15 "015_inactive_storage" file!("015_inactive_storage");
    16 "016_source_capture" file!("016_source_capture");
    17 "017_chat_admission" file!("017_chat_admission");
    18 "018_connect_transfer" file!("018_connect_transfer");
    19 "019_connect_publication" file!("019_connect_publication");
    20 "020_tool_results" file!("010_tool_results");
    21 "021_agsdl_execution" file!("011_agsdl_execution");
    22 "022_execution_host" file!("012_execution_host");
    23 "023_execution_ui_intents" file!("013_execution_ui_intents");
    24 "024_execution_process_receipts" file!("014_execution_process_receipts");
    25 "025_visible_message_search" file!("010_visible_message_search");
    26 "026_execution_native_operations" file!("016_execution_native_operations");
    27 "027_execution_work_protocol" file!("017_execution_work_protocol");
    28 "028_execution_work_admission" file!("018_execution_work_admission");
    29 "029_execution_human_public" file!("029_execution_human_public");
    30 "030_execution_flow" file!("030_execution_flow");
    31 "031_execution_start_entry" file!("031_execution_start_entry");
    32 "032_execution_ui_intent_start030" file!("032_execution_ui_intent_start030");
    33 "033_execution_flow_owner030" file!("033_execution_flow_owner030");
    34 "034_execution_flow_preparations030" file!("034_execution_flow_preparations030");
    35 "035_execution_flow_no_admission030" file!("035_execution_flow_no_admission030");
    36 "036_execution_flow_work_protocol030" file!("036_execution_flow_work_protocol030");
    37 "037_execution_route_attestations030" file!("037_execution_route_attestations030");
    38 "038_execution_system_stop030" file!("038_execution_system_stop030");
    39 "039_execution_call_protocol030" file!("039_execution_call_protocol030");
    40 "040_execution_flow_human_clock030" file!("040_execution_flow_human_clock030");
    41 "041_execution_flow_interrupted030" file!("041_execution_flow_interrupted030");
    42 "042_retire_execution020" file!("042_retire_execution020");
    43 "043_connect_archive_lifecycle" file!("020_connect_archive_lifecycle");
    44 "044_connect_target_abort" file!("021_connect_target_abort");
    45 "045_connect_target_activation" file!("022_connect_target_activation");
    46 "046_architect_library" file!("046_architect_library");
    47 "047_architect_legacy_import" file!("047_architect_legacy_import");
    48 "048_operate_inbox" file!("048_operate_inbox");
    // The migration reads this plan of existing files, which is empty here.
    49 "049_architect_library_artifacts"
        "CREATE TEMP TABLE architect_artifact_plan (
            blueprint_id TEXT, number INTEGER, revision INTEGER, artifact_id TEXT,
            storage_state TEXT, archive_sha256 TEXT, original_id TEXT);",
        file!("049_architect_library_artifacts");
    50 "050_architect_launch" file!("050_architect_launch");
    51 "051_architect_launch_ownership" file!("051_architect_launch_ownership");
    52 "052_operate_delete" file!("052_operate_delete");
    53 "053_architect_launch_schedules" file!("053_architect_launch_schedules");
    54 "054_restored_copy_images" file!("054_restored_copy_images");
    55 "055_argentic_recovery" file!("055_argentic_recovery");
    56 "056_server_space" file!("056_server_space");
    57 "057_server_connect" file!("057_server_connect");
    58 "058_server_schedules" file!("058_server_schedules");
    59 "059_server_macro_ai" file!("059_server_macro_ai");
};

/// Create the two migration journals, with the text Desktop expects.
pub async fn create_journals(connection: &mut SqliteConnection) -> sqlx::Result<()> {
    sqlx::raw_sql(
        r#"
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at TEXT NOT NULL
        );
        CREATE TABLE migration_identity_history (version INTEGER NOT NULL, name TEXT NOT NULL, applied_at TEXT NOT NULL, PRIMARY KEY(version,name))"#,
    )
    .execute(connection)
    .await?;
    Ok(())
}

/// Apply and stamp the migrations that follow the first `applied` ones. The
/// caller owns the transaction.
pub async fn apply(connection: &mut SqliteConnection, applied: usize) -> sqlx::Result<()> {
    for migration in &MIGRATIONS[applied..] {
        sqlx::raw_sql(migration.sql)
            .execute(&mut *connection)
            .await?;
        sqlx::query(
            "INSERT INTO schema_migrations (version, name, applied_at)
             VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
        )
        .bind(migration.version)
        .bind(migration.name)
        .execute(&mut *connection)
        .await?;
    }
    Ok(())
}
