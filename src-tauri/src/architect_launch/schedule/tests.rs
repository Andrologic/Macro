use super::*;
use crate::architect_launch::tests::{archive_fixture, manifest};
use crate::db::architect_library::list_uses;
use argentic_runtime::{
    api::{self, StreamTasks},
    dev_fixture::ScriptedAgent,
};
use std::{cell::Cell, sync::Arc};

const NOW: i64 = 1_960_000_000_000;
const HOUR: i64 = 3_600_000;

async fn fixture() -> (tempfile::TempDir, SqlitePool, VersionKey, ConfigManager) {
    let data = tempfile::tempdir().unwrap();
    let (pool, key) = archive_fixture(data.path(), manifest()).await;
    let manager = ConfigManager::initialize(data.path().join("config"))
        .await
        .unwrap();
    crate::agsdl_host_capture::test_codex_observations030()
        .lock()
        .unwrap()
        .insert(
            manager.root().to_owned(),
            api::synthetic_codex_observation(),
        );
    (data, pool, key, manager)
}

fn wire_request(
    key: &VersionKey,
    token: Option<String>,
    catch_up: bool,
    overlap: bool,
    latest: bool,
) -> Value {
    json!({
        "id": null,
        "launch": {
            "version": key, "configuration": {"workingFolder": null}, "modelOverrides": {},
            "startMessage": "Scheduled work", "name": null, "consentToken": token, "folderReuseToken": null,
        },
        "timing": {"firstAtMs": NOW + HOUR, "repeat": {"kind":"hourly","hours":1}},
        "policy": {"catchUp": catch_up, "allowOverlap": overlap, "alwaysLatest": latest},
    })
}

#[tokio::test]
async fn invalid_schedules_stay_visible_without_blocking_a_valid_launch() {
    let (data, pool, key, manager) = fixture().await;
    let preview = prepare(
        &manager,
        &pool,
        data.path(),
        key.clone(),
        None,
        BTreeMap::new(),
    )
    .await
    .unwrap();
    let mut ids = Vec::new();
    for _ in 0..3 {
        let input = wire_request(&key, preview.consent_token.clone(), true, false, false);
        ids.push(
            save(
                &manager,
                &pool,
                data.path(),
                serde_json::from_value(input).unwrap(),
                || NOW,
            )
            .await
            .unwrap(),
        );
    }
    sqlx::query("UPDATE architect_launch_schedules SET settings_json='{}',next_at_ms=? WHERE id=?")
        .bind(NOW + HOUR - 2)
        .bind(&ids[0])
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("UPDATE architect_launch_schedules SET timing_json=json_set(timing_json,'$.repeat.hours',0),next_at_ms=? WHERE id=?")
        .bind(NOW + HOUR - 1).bind(&ids[1]).execute(&pool).await.unwrap();
    let listed = list(&pool).await.unwrap();
    assert_eq!(listed.len(), 3);
    for id in &ids[..2] {
        let invalid = listed.iter().find(|row| row.id == *id).unwrap();
        assert!(invalid.suspended);
        assert!(invalid.next_at_ms.is_none());
        assert_eq!(invalid.issue_code.as_deref(), Some(INVALID_SCHEDULE_DATA));
    }
    let called = Cell::new(0);
    tick(&pool, NOW + HOUR, NOW, |occurrence, _| {
        assert_eq!(occurrence.id, ids[2]);
        called.set(called.get() + 1);
        std::future::ready(Ok(()))
    })
    .await
    .unwrap();
    assert_eq!(called.get(), 1);
    let suspended: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM architect_launch_schedules WHERE suspended=1 AND issue_code=?",
    )
    .bind(INVALID_SCHEDULE_DATA)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(suspended, 2);
}

#[tokio::test]
async fn wire_validation_persists_schedule_pin_and_coalesces_missed_deadlines() {
    let (data, pool, key, manager) = fixture().await;
    let preview = prepare(
        &manager,
        &pool,
        data.path(),
        key.clone(),
        None,
        BTreeMap::new(),
    )
    .await
    .unwrap();
    let mut wire = wire_request(&key, preview.consent_token.clone(), true, false, false);
    wire["launch"]["startMessage"] = Value::Null;
    assert_eq!(
        save(
            &manager,
            &pool,
            data.path(),
            serde_json::from_value(wire).unwrap(),
            || NOW
        )
        .await
        .unwrap_err()
        .code,
        "START_MESSAGE_REQUIRED"
    );

    let make = |catch_up| wire_request(&key, preview.consent_token.clone(), catch_up, false, false);
    let id = save(
        &manager,
        &pool,
        data.path(),
        serde_json::from_value(make(true)).unwrap(),
        || NOW,
    )
    .await
    .unwrap();
    let skip = save(
        &manager,
        &pool,
        data.path(),
        serde_json::from_value(make(false)).unwrap(),
        || NOW,
    )
    .await
    .unwrap();
    assert_eq!(list_uses(&pool, key.clone()).await.unwrap().len(), 2);
    pool.close().await;
    let pool = crate::db::create_pool(&data.path().join("launch.db"))
        .await
        .unwrap();
    assert_eq!(list(&pool).await.unwrap().len(), 2);

    let restarted = NOW + 5 * HOUR + 1;
    let calls = Cell::new(0);
    tick(&pool, restarted, restarted, |occurrence, request| {
        calls.set(calls.get() + 1);
        assert_eq!(occurrence.id, id);
        assert_eq!(occurrence.due_at, NOW + 5 * HOUR);
        assert_eq!(request.start_message.as_deref(), Some("Scheduled work"));
        assert_eq!(request.version.number, 1);
        assert!(request.name.is_some() && request.consent_token.is_none());
        std::future::ready(Err(invalid("MODEL_UNAVAILABLE", "worker")))
    })
    .await
    .unwrap();
    assert_eq!(calls.get(), 1);
    tick(&pool, restarted, restarted, |_, _| {
        panic!("an expired occurrence was submitted twice");
        #[allow(unreachable_code)]
        std::future::ready(Ok(()))
    })
    .await
    .unwrap();

    let rows = list(&pool).await.unwrap();
    let failure = rows.iter().find(|row| row.id == id).unwrap();
    assert_eq!(failure.next_at_ms, Some(NOW + 6 * HOUR));
    assert_eq!(failure.issue_code.as_deref(), Some("MODEL_UNAVAILABLE"));
    assert_eq!(
        rows.iter().find(|row| row.id == skip).unwrap().issue_code,
        None
    );
    let dismiss: ScheduleAction =
        serde_json::from_value(json!({"kind":"dismiss","atMs":NOW+5*HOUR})).unwrap();
    act(&pool, &id, dismiss, restarted).await.unwrap();
    assert!(list(&pool)
        .await
        .unwrap()
        .iter()
        .all(|row| row.issue_code.is_none()));
    act(&pool, &id, ScheduleAction::Delete, restarted)
        .await
        .unwrap();
    assert_eq!(list_uses(&pool, key.clone()).await.unwrap().len(), 1);
    assert!(crate::db::architect_library::delete_version(&pool, key)
        .await
        .is_err());
}

#[tokio::test]
async fn scheduled_fields_are_validated_and_recovered_at_dispatch() {
    let (data, pool, original, manager) = fixture().await;
    let storage = Storage::new(data.path());
    let draft = storage
        .open_draft_project(&pool, &original.blueprint_id)
        .await
        .unwrap();
    let batch = serde_json::from_value(json!({
        "files":[], "settings":{"launchFields":{"version":"macro-launch-fields/1","fields":[
            {"key":"ticket","label":"Ticket","type":"number","required":true},
            {"key":"note","label":"Note","type":"text","required":true},
            {"key":"send","label":"Send","type":"boolean","required":true}
        ]}}
    }))
    .unwrap();
    let updated = storage
        .edit_project(
            &pool,
            &original.blueprint_id,
            draft.project.revision,
            batch,
            true,
        )
        .await
        .unwrap();
    storage
        .freeze(
            &pool,
            original.blueprint_id.clone(),
            updated.revision,
            None,
            None,
        )
        .await
        .unwrap();
    let key = VersionKey {
        number: 2,
        ..original
    };
    let preview = prepare(
        &manager,
        &pool,
        data.path(),
        key.clone(),
        None,
        BTreeMap::new(),
    )
    .await
    .unwrap();
    let mut wire = wire_request(&key, preview.consent_token, true, false, false);
    wire["launch"]["startMessage"] = Value::Null;
    assert_eq!(
        save(
            &manager,
            &pool,
            data.path(),
            serde_json::from_value(wire.clone()).unwrap(),
            || NOW
        )
        .await
        .unwrap_err()
        .code,
        "INVALID_LAUNCH_VALUES"
    );
    let values = json!({"ticket":12.25,"note":"Note \"citée\"\nDeuxième ligne","send":false});
    wire["launch"]["launchValues"] = values.clone();
    let id = save(
        &manager,
        &pool,
        data.path(),
        serde_json::from_value(wire).unwrap(),
        || NOW,
    )
    .await
    .unwrap();
    assert_eq!(
        list(&pool).await.unwrap()[0].launch_values.as_ref(),
        Some(&values)
    );
    sqlx::query(
        "UPDATE architect_launch_schedules SET settings_json=json_set(
        json_remove(settings_json,'$.confirmedFolderReuse'),
        '$.reuseFolder',json('true'),'$.folderBinding','original-identity',
        '$.policy.allowOverlap',json('true')) WHERE id=?",
    )
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();
    let (occurrence, request) = claim(&pool, &id, NOW + HOUR, NOW).await.unwrap().unwrap();
    assert_eq!(request.launch_values, Some(values));
    assert_eq!(request.version.blueprint_id, key.blueprint_id);
    assert_eq!(request.version.number, key.number);
    assert!(request.start_message.is_none());
    assert_eq!(occurrence.overlapping_schedule(), Some(id.as_str()));
    assert!(request.folder_reuse_token.is_none());
}

#[tokio::test]
async fn scheduled_start_links_real_archive_run_and_report_skipped_overlap() {
    let (data, pool, key, manager) = fixture().await;
    let preview = prepare(
        &manager,
        &pool,
        data.path(),
        key.clone(),
        None,
        BTreeMap::new(),
    )
    .await
    .unwrap();
    let wire = wire_request(&key, preview.consent_token, true, false, false);
    let id = save(
        &manager,
        &pool,
        data.path(),
        serde_json::from_value(wire).unwrap(),
        || NOW,
    )
    .await
    .unwrap();
    let host = crate::agsdl_host::HostState::new();
    let cleanup = Arc::new(tokio::sync::Notify::new());
    let submitted = Arc::new(tokio::sync::Notify::new());
    let executor = Arc::new(ScriptedAgent {
        cleanup: Some(cleanup.clone()),
        submitted: Some(submitted.clone()),
        independent_finish: true,
        ..Default::default()
    });
    executor.install(&host);
    tick(&pool, NOW + HOUR, NOW, |occurrence, request| {
        let runtime = start::Runtime {
            host: &host,
            manager: &manager,
            pool: &pool,
            app_data: data.path(),
            tasks: StreamTasks::default(),
            private_access: None,
        };
        async move {
            start::launch_occurrence(runtime, request, Some(occurrence), None)
                .await
                .map(|_| ())
        }
    })
    .await
    .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(10), submitted.notified())
        .await
        .unwrap();
    let runs = run_systems(&pool).await.unwrap();
    assert_eq!(
        runs.len(),
        1,
        "{}",
        list(&pool).await.unwrap()[0]
            .issue_code
            .as_deref()
            .unwrap_or_default()
    );
    assert!(runs[0].run_name.is_some());
    assert_eq!(list_uses(&pool, key.clone()).await.unwrap().len(), 2);
    let folder = read_folder(&pool, &runs[0].system_start_id).await.unwrap();
    let scope = start::scope_for(Path::new(&folder), &owner(&key.blueprint_id)).unwrap();
    let mut db = pool.acquire().await.unwrap();
    assert!(folder_in_use(&mut db, &scope, None).await.unwrap());
    assert!(folder_in_use(&mut db, &scope, Some("another-schedule"))
        .await
        .unwrap());
    assert!(!folder_in_use(&mut db, &scope, Some(&id)).await.unwrap());
    drop(db);
    let call = |_, _| std::future::ready(Err(invalid("UNEXPECTED_START", "")));
    tick(&pool, NOW + 2 * HOUR, NOW, call).await.unwrap();
    assert_eq!(
        list(&pool).await.unwrap()[0].issue_code.as_deref(),
        Some("SCHEDULE_OVERLAP")
    );

    let mut wire = wire_request(&key, None, true, true, false);
    wire["id"] = json!(&id);
    wire["timing"] = Value::Null;
    save(
        &manager,
        &pool,
        data.path(),
        serde_json::from_value(wire).unwrap(),
        || NOW,
    )
    .await
    .unwrap();
    tick(&pool, NOW + 3 * HOUR, NOW, call).await.unwrap();
    assert_eq!(
        list(&pool).await.unwrap()[0].issue_code.as_deref(),
        Some("UNEXPECTED_START")
    );
    cleanup.notify_one();
    executor
        .wait(&host, &runs[0].system_start_id)
        .await
        .unwrap();
}

#[tokio::test]
async fn suspend_fences_reserved_start_and_latest_is_resolved_at_dispatch() {
    let (data, pool, key, manager) = fixture().await;
    let preview = prepare(
        &manager,
        &pool,
        data.path(),
        key.clone(),
        None,
        BTreeMap::new(),
    )
    .await
    .unwrap();
    let wire = wire_request(&key, preview.consent_token, true, false, true);
    let id = save(
        &manager,
        &pool,
        data.path(),
        serde_json::from_value(wire).unwrap(),
        || NOW,
    )
    .await
    .unwrap();
    sqlx::query("INSERT INTO architect_versions(blueprint_id,number,revision,artifact_id,storage_state,archive_sha256)
        SELECT blueprint_id,2,revision,artifact_id,storage_state,archive_sha256 FROM architect_versions WHERE blueprint_id=? AND number=1")
        .bind(&key.blueprint_id).execute(&pool).await.unwrap();
    let outdated = wire_request(&key, None, true, false, true);
    let error = save(
        &manager,
        &pool,
        data.path(),
        serde_json::from_value(outdated).unwrap(),
        || NOW,
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, "SCHEDULE_LATEST_CHANGED");
    assert_eq!(list(&pool).await.unwrap().len(), 1);
    let row = &list(&pool).await.unwrap()[0];
    assert_eq!((row.version.number, row.latest_number), (1, 2));

    let due = NOW + HOUR;
    let (occurrence, request) = claim(&pool, &id, due, NOW).await.unwrap().unwrap();
    assert_eq!(request.version.number, 2);
    act(&pool, &id, ScheduleAction::Suspend, due).await.unwrap();
    let mut db = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
    let error = occurrence
        .link(&mut db, "arbitrary", &request.version)
        .await
        .unwrap_err();
    assert_eq!(error.code, "SCHEDULE_CANCELLED");
    db.rollback().await.unwrap();
    settle(&pool, &id, due, Some(&error.code)).await.unwrap();
    assert!(claim(&pool, &id, due, NOW).await.unwrap().is_none());
    act(&pool, &id, ScheduleAction::Resume, due + 3)
        .await
        .unwrap();
    let (first, second) = tokio::join!(
        claim(&pool, &id, due + 3, NOW),
        claim(&pool, &id, due + 3, NOW)
    );
    assert_ne!(first.unwrap().is_some(), second.unwrap().is_some());
    recover(&pool).await.unwrap();
    let row = &list(&pool).await.unwrap()[0];
    assert_eq!(row.issue_code.as_deref(), Some("SCHEDULE_INTERRUPTED"));
    assert_eq!(row.next_at_ms, Some(due + HOUR));
    assert_eq!(row.version.number, 1);
}

#[tokio::test]
async fn recovery_retains_a_suspended_uncommitted_one_time_launch() {
    let (data, pool, key, manager) = fixture().await;
    let preview = prepare(
        &manager,
        &pool,
        data.path(),
        key.clone(),
        None,
        BTreeMap::new(),
    )
    .await
    .unwrap();
    let mut wire = wire_request(&key, preview.consent_token, true, false, false);
    wire["timing"]["repeat"] = json!({"kind":"once"});
    let id = save(
        &manager,
        &pool,
        data.path(),
        serde_json::from_value(wire).unwrap(),
        || NOW,
    )
    .await
    .unwrap();
    let due = NOW + HOUR;
    assert!(claim(&pool, &id, due, NOW).await.unwrap().is_some());
    act(&pool, &id, ScheduleAction::Suspend, due).await.unwrap();
    recover(&pool).await.unwrap();
    let row = list(&pool).await.unwrap().remove(0);
    assert!(row.suspended && !row.starting);
    assert_eq!(row.next_at_ms, Some(due));
    assert_eq!(row.issue_code, None);
    assert!(claim(&pool, &id, due + 1, due + 1).await.unwrap().is_none());
    act(&pool, &id, ScheduleAction::Resume, due + 1)
        .await
        .unwrap();
    let (occurrence, _) = claim(&pool, &id, due + 1, due + 1).await.unwrap().unwrap();
    assert_eq!(occurrence.due_at, due);
}

#[tokio::test]
async fn restart_releases_the_schedule_and_folder_only_after_physical_work_ends() {
    let (data, pool, key, _manager) = fixture().await;
    let scope = start::scope_for(data.path(), &owner(&key.blueprint_id)).unwrap();
    let mut db = pool.acquire().await.unwrap();
    let input: SaveSchedule =
        serde_json::from_value(wire_request(&key, None, true, false, false)).unwrap();
    let timing = input.timing.unwrap().validate(NOW).unwrap();
    let id = persist(&mut db, None, &key, &Settings::default(), Some(timing))
        .await
        .unwrap();
    // A previous occurrence paused before shutdown, with no terminal verdict.
    sqlx::raw_sql(
        r#"INSERT INTO engine_flow030_runs VALUES ('run','flow','snapshot','epoch','{}',
            '{"versions":{"contract":"agsdl-0.5.0"}}',
            '{"paused":true,"stopping":false,"activations":[{"physical":false}]}');
           INSERT INTO engine_flow030_owners VALUES ('run','flow','snapshot','epoch','owner','generation','live',hex(zeroblob(32)));
           INSERT INTO engine_start030_requests VALUES ('request','{}','run','flow','snapshot','epoch','{}','{}');"#,
    )
    .execute(&mut *db)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO architect_launch_runs VALUES ('run',?,1,hex(zeroblob(32)),NULL,?,0,'{}')",
    )
    .bind(&key.blueprint_id)
    .bind(data.path().to_str().unwrap())
    .execute(&mut *db)
    .await
    .unwrap();
    sqlx::query("INSERT INTO architect_launch_schedule_runs VALUES ('run',?,?)")
        .bind(&id)
        .bind(NOW)
        .execute(&mut *db)
        .await
        .unwrap();
    assert!(has_active_run(&mut db, &id).await.unwrap());
    assert!(folder_in_use(&mut db, &scope, None).await.unwrap());
    let physical = "UPDATE engine_flow030_runs SET state_json=json_set(state_json,'$.activations[0].physical',?) WHERE system_id='run'";
    sqlx::query(physical)
        .bind(true)
        .execute(&mut *db)
        .await
        .unwrap();
    drop(db);
    api::interrupt_previous_runs(&pool).await.unwrap();
    let mut db = pool.acquire().await.unwrap();
    assert!(has_active_run(&mut db, &id).await.unwrap());
    assert!(folder_in_use(&mut db, &scope, None).await.unwrap());
    sqlx::query(physical)
        .bind(false)
        .execute(&mut *db)
        .await
        .unwrap();
    assert!(!has_active_run(&mut db, &id).await.unwrap());
    assert!(!folder_in_use(&mut db, &scope, None).await.unwrap());
    sqlx::query("INSERT INTO engine_stop_quarantine VALUES ('run','flow')")
        .execute(&mut *db)
        .await
        .unwrap();
    assert!(has_active_run(&mut db, &id).await.unwrap());
    assert!(folder_in_use(&mut db, &scope, None).await.unwrap());
    sqlx::query("DELETE FROM engine_stop_quarantine WHERE system_id='run'")
        .execute(&mut *db)
        .await
        .unwrap();
    drop(db);
    assert!(claim(&pool, &id, NOW + HOUR, NOW).await.unwrap().is_some());
}

#[tokio::test]
async fn lost_mcp_secret_reports_a_schedule_issue_even_with_interactive_access() {
    use tauri::Manager;

    let _guard = crate::secrets::lock_test_store();
    let data = tempfile::tempdir().unwrap();
    crate::secrets::init(data.path()).unwrap();
    let endpoint = "https://127.0.0.1:9/mcp";
    let document = json!({
        "projectFormat":"agsdl-project-2","contract":"agsdl-0.5.0","id":"reports","agents":{},
        "mcpServers":{"reports":{"url":endpoint}},"secrets":{"reports":["TOKEN"]},
        "flow":{"entry":"read","steps":{
            "read":{"type":"call","mcp":{"server":"reports","tool":"read","requestSecret":true}}
        }}
    });
    let (pool, key) = archive_fixture(data.path(), document).await;
    let manager = ConfigManager::initialize(data.path().join("config"))
        .await
        .unwrap();
    crate::architect_launch::tests::set_host_ceiling(&manager, json!("workspace")).await;
    let mut wire = wire_request(&key, None, true, false, false);
    wire["launch"]["configuration"]["remoteMcp"] = json!({
        "reports":{(endpoint):{"delivery":{"TOKEN":{"type":"bearer"}}}}
    });
    let configuration: LaunchConfiguration =
        serde_json::from_value(wire["launch"]["configuration"].clone()).unwrap();
    let preview = prepare(
        &manager,
        &pool,
        data.path(),
        key.clone(),
        Some(configuration.clone()),
        BTreeMap::new(),
    )
    .await
    .unwrap();
    assert!(preview.secrets[0].request_at_run);
    wire["launch"]["consentToken"] = json!(preview.consent_token);
    set_secret(
        &manager,
        &pool,
        data.path(),
        key,
        "reports",
        "TOKEN",
        "fixture",
        Some(configuration),
    )
    .await
    .unwrap();
    save(
        &manager,
        &pool,
        data.path(),
        serde_json::from_value(wire).unwrap(),
        || NOW,
    )
    .await
    .unwrap();

    // Simulate reopening the schedule with an empty vault.
    let empty = tempfile::tempdir().unwrap();
    crate::secrets::init(empty.path()).unwrap();
    let app = tauri::test::mock_app();
    app.manage(private_access::OperatePrivateAccess::default());
    let host = crate::agsdl_host::HostState::new();
    tick(&pool, NOW + HOUR, NOW, |occurrence, request| {
        let runtime = start::Runtime {
            host: &host,
            manager: &manager,
            pool: &pool,
            app_data: data.path(),
            tasks: StreamTasks::default(),
            private_access: Some(private_access::ArchivePrivateAccess::for_app(app.handle())),
        };
        async move {
            start::launch_occurrence(runtime, request, Some(occurrence), None)
                .await
                .map(|_| ())
        }
    })
    .await
    .unwrap();
    let schedule = &list(&pool).await.unwrap()[0];
    assert_eq!(
        schedule.issue_code.as_deref(),
        Some("MCP_SECRETS_UNAVAILABLE")
    );
    assert_eq!(schedule.next_at_ms, Some(NOW + 2 * HOUR));
    assert!(run_systems(&pool).await.unwrap().is_empty());
}
