use super::*;
use crate::agsdl_host::HostState;
use crate::architect_library::{migration, project::ImportCandidate};
use crate::db::agsdl_execution::{discovery030::RunListRequest030, intents::ExecutionIntentScope};
use argentic_runtime::{
    api::{self, StreamTasks},
    dev_fixture::ScriptedAgent,
    source::OpenedSource,
};
use std::{
    fs,
    sync::{atomic::Ordering, Arc},
    time::Duration,
};

#[path = "mcp_tests.rs"]
mod remote_mcp;

pub(super) async fn archive_fixture(data: &Path, manifest: Value) -> (SqlitePool, VersionKey) {
    archive_fixture_with_mcp(data, manifest, &[]).await
}

async fn archive_fixture_with_mcp(
    data: &Path,
    mut manifest: Value,
    files: &[(&str, bool)],
) -> (SqlitePool, VersionKey) {
    let project = tempfile::tempdir_in(data).unwrap();
    for &(name, executable) in files {
        let path = project.path().join(name);
        let script = if name == "relative-interpreter" {
            "#!  bin/sh\nexit 0\n"
        } else {
            "#!/bin/sh\nexit 0\n"
        };
        fs::write(&path, script).unwrap();
        #[cfg(unix)]
        if executable {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        }
        #[cfg(not(unix))]
        let _ = executable;
    }
    if let Some(secrets) = manifest.get_mut("secrets") {
        fs::write(project.path().join("secrets.json"), secrets.to_string()).unwrap();
        *secrets = json!({"file":"secrets.json"});
    }
    fs::write(project.path().join("agsdl.json"), manifest.to_string()).unwrap();
    import_archive_fixture(data, project.path()).await
}

async fn import_archive_fixture(data: &Path, project: &Path) -> (SqlitePool, VersionKey) {
    let pool = crate::db::create_pool(&data.join("launch.db"))
        .await
        .unwrap();
    api::interrupt_previous_runs(&pool).await.unwrap();
    sqlx::query("INSERT INTO architect_legacy_import VALUES (1,0,0)")
        .execute(&pool)
        .await
        .unwrap();
    let storage = Storage::new(data);
    migration::migrate(&pool, &storage).await.unwrap();
    sqlx::query("INSERT INTO architect_projects(id,name) VALUES ('demo','Demo')")
        .execute(&pool)
        .await
        .unwrap();
    let mut archive = Vec::new();
    OpenedSource::open_path(project)
        .unwrap()
        .write_archive(&mut archive)
        .unwrap();
    let path = data.join("fixture.agsdl");
    fs::write(&path, archive).unwrap();
    let staging = tempfile::tempdir_in(data).unwrap();
    let candidate = ImportCandidate::open(&path, staging.path()).unwrap();
    let imported = storage
        .import_project(&pool, "demo", "Example system", &candidate)
        .await
        .unwrap();
    assert!(imported.version.is_some());
    (
        pool,
        VersionKey {
            blueprint_id: imported.draft.summary.id,
            number: 1,
        },
    )
}

pub(super) fn manifest() -> Value {
    json!({
        "projectFormat":"agsdl-project-1", "contract":"agsdl-0.4.0", "id":"sample",
        "agents":{"worker":{"harness":"codex","permissions":"read-only"}},
        "flow":{"entry":"run","steps":{"run":{"type":"agent","agent":"worker","prompt":"Respond with OK."}}}
    })
}

#[tokio::test]
async fn argentic_archive_launch_dispatches_the_selected_replacement_model() {
    let data = tempfile::tempdir().unwrap();
    let manager = manager_for_test(data.path()).await;
    let (model, selected) = tokio::sync::oneshot::channel::<String>();
    let model = Arc::new(std::sync::Mutex::new(Some(model)));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let server = format!("http://{}/v1", listener.local_addr().unwrap());
    let endpoint = axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
        let model = model.clone();
        async move {
            if let Some(model) = model.lock().unwrap().take() {
                model
                    .send(body["model"].as_str().unwrap_or_default().into())
                    .unwrap();
            }
            (
                [("content-type", "text/event-stream")],
                "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"OK\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
            )
        }
    });
    let server_task = tokio::spawn(async move {
        axum::serve(
            listener,
            axum::Router::new().route("/v1/chat/completions", endpoint),
        )
        .await
        .unwrap();
    });
    crate::agsdl_runtime_adapter::install_argentic_config(&manager, &json!({
        "providers": {"local": {"protocol": "chat-completions", "baseUrl": server, "models": ["replacement"]}},
        "defaultModel": "local/replacement"
    }).to_string()).unwrap();
    let mut document = manifest();
    document["agents"]["worker"] = json!({"harness":"argentic","model":{"name":"local/unavailable"},"permissions":"read-only"});
    let (pool, version) = archive_fixture(data.path(), document).await;
    api::interrupt_previous_runs(&pool).await.unwrap();
    let preview = preview(&manager, &pool, data.path(), version.clone(), None).await;
    assert_eq!(preview.argentic_models, ["local/replacement"]);
    assert!(preview.available_models.is_empty());
    assert!(preview
        .blockers
        .iter()
        .any(|blocker| blocker.code == "modelUnavailable" && blocker.subject == "worker"));
    let mut launch = request(version, preview.consent_token);
    launch.model_overrides.insert(
        "worker".into(),
        ModelOverride {
            name: "local/replacement".into(),
            effort: None,
        },
    );
    let host = HostState::new();
    let retained = start::launch(runtime(&host, &manager, &pool, data.path()), launch)
        .await
        .unwrap();
    let selected = tokio::time::timeout(Duration::from_secs(5), selected)
        .await
        .expect("Argentic sent a provider request")
        .unwrap();
    assert_eq!(selected, "replacement");
    let id = &retained.capture.identity.system_start_id;
    ScriptedAgent::default().wait(&host, id).await.unwrap();
    let stored_events: i64 =
        sqlx::query_scalar("SELECT count(*) FROM engine_argentic_usage WHERE system_id=?")
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(stored_events >= 2, "provider and work usage are retained");
    server_task.abort();
}

#[tokio::test]
async fn declared_argentic_agent_does_not_require_mcp_configuration() {
    let data = tempfile::tempdir().unwrap();
    let manager = manager_for_test(data.path()).await;
    crate::agsdl_runtime_adapter::install_argentic_config(&manager, &json!({
        "providers": {"local": {"protocol": "chat-completions", "baseUrl": "http://127.0.0.1:1234/v1", "models": ["fixture"]}},
        "defaultModel": "local/fixture"
    }).to_string()).unwrap();
    let mut document = manifest();
    document["agents"] = json!({
        "worker":{"harness":"argentic","permissions":"read-only"},
        "inactive":{"harness":"argentic","permissions":"workspace","mcpServers":["unused"]},
    });
    document["mcpServers"] = json!({"unused":{"url":"https://example.invalid/mcp"}});
    document["secrets"] = json!({"unused":["UNUSED_TOKEN"]});
    let (pool, version) = archive_fixture(data.path(), document).await;
    let prepared = preview(&manager, &pool, data.path(), version, None).await;
    assert!(prepared.secrets.is_empty());
    assert!(prepared.remote_mcp_setup.is_empty());
    assert!(
        prepared.blockers.is_empty(),
        "{:?}",
        serde_json::to_value(prepared.blockers).unwrap()
    );
}

#[tokio::test]
async fn archive_launch_admits_pinned_snapshot_and_rediscovers_named_run() {
    let data = tempfile::tempdir().unwrap();
    let mut document = manifest();
    document["agents"]["unused"] = json!({"harness":"argentic","permissions":"read-only"});
    document["mcpServers"] = json!({"unused":{"url":"https://example.invalid/mcp"}});
    document["secrets"] = json!({"unused":["UNUSED_TOKEN"]});
    let (pool, version) = archive_fixture(data.path(), document.clone()).await;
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
    let machine = machine_id(manager.root()).unwrap();
    let host = HostState::new();
    let executor = Arc::new(ScriptedAgent::default());
    executor.install(&host);
    let tasks = StreamTasks::default();
    let storage = Storage::new(data.path());
    let draft = storage
        .open_draft_project(&pool, &version.blueprint_id)
        .await
        .unwrap();
    document["secrets"] = json!({"file":"secrets.json"});
    document["flow"]["steps"]["run"]["prompt"] = json!("Respond with DRAFT only.");
    let batch = serde_json::from_value(json!({
        "files": [{"kind":"write","path":"agsdl.json","text":document.to_string()}],
    }))
    .unwrap();
    storage
        .edit_project(
            &pool,
            &version.blueprint_id,
            draft.project.revision,
            batch,
            true,
        )
        .await
        .unwrap();
    let input = VersionInput::read(&pool, &storage, version.clone())
        .await
        .unwrap();
    let preview = input.preview().unwrap();
    let mut review = permissions(&preview, &mcp::LaunchMcp::default()).unwrap();
    {
        let policy = manager.lock_execution_tools(PROJECT_ID).await.unwrap();
        record_host_permissions(&mut review, &policy.agsdl_host_permissions).unwrap();
    }
    let token = consent_token(
        &mut pool.acquire().await.unwrap(),
        &input,
        &review,
        &machine,
    )
    .await
    .unwrap();
    let launch = |token| {
        start::launch(
            start::Runtime {
                host: &host,
                manager: &manager,
                pool: &pool,
                app_data: data.path(),
                tasks: tasks.clone(),
                private_access: None,
            },
            start::LaunchRequest {
                version: version.clone(),
                configuration: LaunchConfiguration {
                    former_project_id: Some("customer-portal".into()),
                    ..Default::default()
                },
                expected_automatic_working_folder: None,
                start_message: Some("Start".into()),
                launch_values: None,
                name: Some("Morning run".into()),
                consent_token: token,
                folder_reuse_token: None,
                model_overrides: BTreeMap::new(),
            },
        )
    };
    let denied = launch(None).await.err().expect("consent required");
    assert_eq!(denied.code, "CONSENT_REQUIRED", "{denied:?}");
    assert!(!manager.root().join("agsdl-snapshots").exists());
    assert!(!data.path().join("agsdl-working-folders").exists());
    let receipt = launch(token).await.unwrap();
    assert!(consent_token(
        &mut pool.acquire().await.unwrap(),
        &input,
        &review,
        &machine
    )
    .await
    .unwrap()
    .is_none());
    let mut narrowed = Permissions::default();
    assert!(consent_token(
        &mut pool.acquire().await.unwrap(),
        &input,
        &narrowed,
        &machine
    )
    .await
    .unwrap()
    .is_none());
    narrowed.capabilities.insert("worker:write".into());
    assert!(consent_token(
        &mut pool.acquire().await.unwrap(),
        &input,
        &narrowed,
        &machine
    )
    .await
    .unwrap()
    .is_some());

    let id = &receipt.receipt.identity.system_start_id;
    let folder = PathBuf::from(read_folder(&pool, id).await.unwrap());
    assert!(
        folder.is_dir()
            && folder.starts_with(
                data.path()
                    .join("agsdl-working-folders")
                    .canonicalize()
                    .unwrap()
            )
    );
    let (snapshot, owns_folder): (String, bool) = sqlx::query_as(
        "SELECT retained_snapshot_id,owns_working_folder FROM architect_launch_runs WHERE system_id=?",
    ).bind(id).fetch_one(&pool).await.unwrap();
    assert!(owns_folder);
    let private: Value = serde_json::from_str(&receipt.capture.private_capture_json).unwrap();
    let scope: Value = serde_json::from_str(private["callScopeJson"].as_str().unwrap()).unwrap();
    assert_eq!(scope["projectSnapshot"], snapshot);
    assert_eq!(scope["root"], json!(folder));
    let retained = manager.root().join("agsdl-snapshots").join(&snapshot);
    assert!(retained.is_dir());
    let captured: Value =
        serde_json::from_str(&fs::read_to_string(retained.join("project/agsdl.json")).unwrap())
            .unwrap();
    assert_eq!(
        captured["flow"]["steps"]["run"]["prompt"],
        "Respond with OK."
    );
    assert!(fs::metadata(retained.join("project/agsdl.json"))
        .unwrap()
        .permissions()
        .readonly());
    #[cfg(unix)]
    assert!(fs::metadata(retained.join("project"))
        .unwrap()
        .permissions()
        .readonly());
    assert!(!retained.starts_with(&folder));
    assert!(!folder.starts_with(&retained));
    drop(input);
    assert!(storage
        .delete_version(&pool, version.clone())
        .await
        .is_err());

    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let verdict: Option<String> = sqlx::query_scalar("SELECT json_extract(state_json,'$.verdict') FROM engine_flow030_runs WHERE system_id=?")
                .bind(id).fetch_one(&pool).await.unwrap();
            if let Some(verdict) = verdict {
                assert_eq!(verdict, "succeeded");
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }).await.unwrap();
    assert_eq!(executor.starts.load(Ordering::SeqCst), 1);

    pool.close().await;
    let pool = crate::db::create_pool(&data.path().join("launch.db"))
        .await
        .unwrap();
    migration::startup(&pool, data.path()).await.unwrap();
    api::interrupt_previous_runs(&pool).await.unwrap();
    let orphan_snapshot = retained.parent().unwrap().join("a".repeat(64));
    fs::create_dir_all(orphan_snapshot.join("project")).unwrap();
    fs::write(orphan_snapshot.join("project/agsdl.json"), "orphan").unwrap();
    resources::seal_snapshot(&orphan_snapshot.join("project"), &folder).unwrap();
    let db_key = resources::database_owner(&pool, manager.root())
        .await
        .unwrap()
        .key;
    fs::write(
        orphan_snapshot.with_extension("owners.json"),
        json!([db_key]).to_string(),
    )
    .unwrap();
    let staging = retained.parent().unwrap().join(".tmpAbandoned");
    fs::create_dir(&staging).unwrap();
    let folder_without_run = resources::new_working_folder(data.path(), &db_key)
        .unwrap()
        .keep();
    fs::write(folder_without_run.join("pre-commit"), "interrupted").unwrap();
    resources::cleanup(&pool, data.path(), manager.root())
        .await
        .unwrap();
    assert!(retained.is_dir() && folder.is_dir());
    assert!(!orphan_snapshot.exists() && !staging.exists() && !folder_without_run.exists());
    let records = run_systems(&pool).await.unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].run_name.as_deref(), Some("Morning run"));
    let (project, stored): (String, String) = sqlx::query_as(
        "SELECT blueprint.project_id, launch.configuration_json
         FROM architect_launch_runs launch JOIN architect_blueprints blueprint ON blueprint.id=launch.blueprint_id",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    // The run is in its blueprint's project, whatever an earlier launch chose.
    assert_eq!(records[0].project_id, project);
    assert!(!records[0].project_name.is_empty());
    assert!(!stored.contains("customer-portal"));
    assert_eq!(
        serde_json::from_str::<LaunchConfiguration>(r#"{"workingFolder":null,"projectId":"old"}"#)
            .unwrap()
            .former_project_id
            .as_deref(),
        Some("old")
    );
    let scope = ExecutionIntentScope {
        owner: owner(&version.blueprint_id),
        conversation_id: version.blueprint_id.clone(),
    };
    let page = crate::db::operate_inbox::list_runs(
        &pool,
        RunListRequest030 {
            owner: scope.owner.clone(),
            after: None,
            limit: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(&page.runs[0].summary.system_start_id, id);
    let proof =
        crate::db::agsdl_execution::intents::read_archive_run_correlation(&pool, &scope, id)
            .await
            .unwrap();
    assert_eq!(&proof.receipt.system_start_id, id);
    resources::remove_snapshot(&retained).unwrap();
    crate::agsdl_host_capture::test_codex_observations030()
        .lock()
        .unwrap()
        .remove(manager.root());
}

#[tokio::test]
async fn launch_fields_are_versioned_and_validated_at_archive_admission() {
    let data = tempfile::tempdir().unwrap();
    let (pool, previous) = archive_fixture(data.path(), manifest()).await;
    let storage = Storage::new(data.path());
    let draft = storage
        .open_draft_project(&pool, &previous.blueprint_id)
        .await
        .unwrap();
    let schema = json!({
        "version": "macro-launch-fields/1",
        "fields": [
            {"key":"ticket", "label":"Ticket", "type":"number", "required":true},
            {"key":"note", "label":"Note", "type":"text", "required":true},
            {"key":"send", "label":"Send", "type":"boolean", "required":true}
        ]
    });
    let batch = serde_json::from_value(json!({
        "files": [], "settings": {"launchFields": &schema}
    }))
    .unwrap();
    let saved = storage
        .edit_project(
            &pool,
            &previous.blueprint_id,
            draft.project.revision,
            batch,
            true,
        )
        .await
        .unwrap();
    storage
        .freeze(
            &pool,
            previous.blueprint_id.clone(),
            saved.revision,
            None,
            None,
        )
        .await
        .unwrap();
    let version = VersionKey {
        number: 2,
        ..previous.clone()
    };
    let manager = manager_for_test(data.path()).await;
    observe_fixture(&manager);
    let old = preview(&manager, &pool, data.path(), previous, None).await;
    assert!(old.start_message_required && old.launch_fields.is_none());
    assert_eq!(old.entry_prompt.as_deref(), Some("Respond with OK."));
    let plan = preview(&manager, &pool, data.path(), version.clone(), None).await;
    assert!(!plan.start_message_required);
    assert!(plan.entry_prompt.is_none());
    assert_eq!(serde_json::to_value(&plan.launch_fields).unwrap(), schema);
    let adapted = storage
        .adapt_version(&pool, version.clone(), "demo".into(), "Adapted".into())
        .await
        .unwrap();
    let adapted = storage
        .open_draft_project(&pool, &adapted.summary.id)
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(adapted.project.settings).unwrap()["launchFields"],
        schema
    );

    let archive = data.path().join("exported.agsdl");
    storage
        .export_version_archive(&pool, &version, &archive)
        .await
        .unwrap();
    let staging = tempfile::tempdir_in(data.path()).unwrap();
    let candidate = ImportCandidate::open(&archive, staging.path()).unwrap();
    let imported = storage
        .import_project(&pool, "demo", "Imported", &candidate)
        .await
        .unwrap();
    assert!(imported
        .draft
        .project
        .settings
        .launch_fields()
        .unwrap()
        .is_none());

    let host = HostState::new();
    Arc::new(ScriptedAgent::default()).install(&host);
    let runtime = || runtime(&host, &manager, &pool, data.path());
    let make_request = |values| start::LaunchRequest {
        start_message: None,
        launch_values: Some(values),
        ..request(version.clone(), plan.consent_token.clone())
    };
    let note = "Note \"citée\"\nDeuxième ligne";
    for ticket in [json!("12"), json!(9_007_199_254_740_993_u64)] {
        let error = start::launch(
            runtime(),
            make_request(json!({"ticket":ticket,"note":note,"send":false})),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "INVALID_LAUNCH_VALUES");
        assert_eq!(error.pointer, "/launchValues/ticket");
    }

    let values = json!({"ticket":12.25,"note":note,"send":false});
    let run = start::launch(runtime(), make_request(values.clone()))
        .await
        .unwrap();
    let entry: String = sqlx::query_scalar(
        "SELECT json_extract(request_json,'$.entry.messageJson') FROM engine_start030_requests WHERE system_id=?",
    )
    .bind(&run.receipt.identity.system_start_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    let message: Value = serde_json::from_str(&entry).unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(message["prompt"].as_str().unwrap()).unwrap(),
        values
    );
    crate::agsdl_host_capture::test_codex_observations030()
        .lock()
        .unwrap()
        .remove(manager.root());
}

#[tokio::test]
async fn a_completion_check_that_runs_on_more_answers_needs_new_consent() {
    let data = tempfile::tempdir().unwrap();
    let mut doc = manifest();
    doc["agents"]["worker"]["permissions"] = json!("workspace");
    doc["agents"]["worker"]["completionCheck"] = json!({"command":"echo check","choices":["done"]});
    doc["flow"]["steps"]["run"]["next"] = json!({"done":[],"retry":[]});
    let (pool, initial) = archive_fixture(data.path(), doc.clone()).await;
    let storage = Storage::new(data.path());
    let manager = manager_for_test(data.path()).await;
    observe_fixture(&manager);
    let machine = machine_id(manager.root()).unwrap();
    let input = VersionInput::read(&pool, &storage, initial.clone())
        .await
        .unwrap();
    let mut projected = input.preview().unwrap();
    let summary =
        |preview: &ImportPreview| permissions(preview, &mcp::LaunchMcp::default()).unwrap();
    let restricted = summary(&projected);
    assert_eq!(
        projected.agents["worker"]
            .completion_check_max_failures
            .as_deref(),
        Some("3")
    );
    let mut larger_budget = input.preview().unwrap();
    larger_budget
        .agents
        .get_mut("worker")
        .unwrap()
        .completion_check_max_failures = Some("4".into());
    assert!(!restricted.covers(&summary(&larger_budget)));
    assert!(summary(&larger_budget).covers(&restricted));
    let legacy: CompletionCheck = serde_json::from_value(json!({
        "command": "echo check",
        "choices": ["done"],
    }))
    .unwrap();
    assert!(!legacy.covers(&restricted.completion_checks["worker"]));
    projected
        .agents
        .get_mut("worker")
        .unwrap()
        .completion_check_choices = vec!["retry".into(), "done".into()];
    let two_choices = summary(&projected);
    assert!(two_choices.covers(&restricted));
    assert!(!restricted.covers(&two_choices));
    projected
        .agents
        .get_mut("worker")
        .unwrap()
        .completion_check_choices
        .reverse();
    assert!(two_choices.covers(&summary(&projected)));
    projected
        .agents
        .get_mut("worker")
        .unwrap()
        .completion_check_choices
        .clear();
    let all_results = summary(&projected);
    assert!(all_results.covers(&two_choices));
    assert!(!two_choices.covers(&all_results));
    let legacy: Permissions = serde_json::from_value(json!({
        "capabilities": ["worker:read", "worker:write", "worker:shell", "worker:delegate",
            "[\"completionCheck\",\"worker\",\"echo check\"]"],
        "mcp": {}
    }))
    .unwrap();
    assert!(!legacy.covers(&restricted));

    let mut approved = restricted;
    let policy = manager.lock_execution_tools(PROJECT_ID).await.unwrap();
    record_host_permissions(&mut approved, &policy.agsdl_host_permissions).unwrap();
    drop(policy);
    sqlx::query("INSERT INTO architect_launch_consents VALUES (?,?,?,?)")
        .bind(&initial.blueprint_id)
        .bind(initial.number)
        .bind(machine)
        .bind(serde_json::to_string(&approved).unwrap())
        .execute(&pool)
        .await
        .unwrap();
    assert!(preview(&manager, &pool, data.path(), initial.clone(), None)
        .await
        .consent_token
        .is_none());
    drop(input);

    doc["agents"]["worker"]["completionCheck"]
        .as_object_mut()
        .unwrap()
        .remove("choices");
    doc["agents"]["worker"]["completionCheck"]["maxFailures"] = json!(4);
    let draft = storage
        .open_draft_project(&pool, &initial.blueprint_id)
        .await
        .unwrap();
    let batch = serde_json::from_value(json!({
        "files": [{"kind":"write","path":"agsdl.json","text":doc.to_string()}],
    }))
    .unwrap();
    let saved = storage
        .edit_project(
            &pool,
            &initial.blueprint_id,
            draft.project.revision,
            batch,
            true,
        )
        .await
        .unwrap();
    storage
        .freeze(
            &pool,
            initial.blueprint_id.clone(),
            saved.revision,
            None,
            None,
        )
        .await
        .unwrap();
    let expanded = VersionKey {
        number: 2,
        ..initial
    };
    let prepared = preview(&manager, &pool, data.path(), expanded, None).await;
    assert!(prepared.permissions.agents["worker"]
        .completion_check_choices
        .is_empty());
    assert_eq!(
        prepared.permissions.agents["worker"]
            .completion_check_max_failures
            .as_deref(),
        Some("4")
    );
    assert!(prepared.consent_token.is_some());
}

#[tokio::test]
async fn retained_snapshot_cleanup_obeys_both_profiles() {
    let data = tempfile::tempdir().unwrap();
    let first = tempfile::tempdir_in(data.path()).unwrap();
    let second = tempfile::tempdir_in(data.path()).unwrap();
    let manager = manager_for_test(data.path()).await;
    observe_fixture(&manager);
    let (first_pool, first_version) = archive_fixture(first.path(), manifest()).await;
    let (second_pool, second_version) = archive_fixture(second.path(), manifest()).await;
    let first_host = HostState::new();
    let second_host = HostState::new();
    let executor = Arc::new(ScriptedAgent::default());
    executor.install(&first_host);
    let second_executor = Arc::new(ScriptedAgent::default());
    second_executor.install(&second_host);

    let prepared = preview(
        &manager,
        &first_pool,
        first.path(),
        first_version.clone(),
        None,
    )
    .await;
    let first_run = start::launch(
        runtime(&first_host, &manager, &first_pool, first.path()),
        request(first_version, prepared.consent_token),
    )
    .await
    .unwrap();
    let first_scope = run_scope(&first_run.capture);
    let first_id = &first_scope.system_start_id;
    executor.wait(&first_host, first_id).await.unwrap();
    let invocation = &first_run.capture.identity.flow_invocation_id;
    sqlx::query("INSERT INTO engine_flow030_system_stop_requests VALUES('fixture-stop',?,?,'1','fixture','{}','{}',NULL)")
        .bind(first_id).bind(invocation).execute(&first_pool).await.unwrap();
    sqlx::query("INSERT INTO engine_flow030_stop_resolutions VALUES(?,?,'fixture-stop','{}')")
        .bind(first_id)
        .bind(invocation)
        .execute(&first_pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO engine_flow030_human_requests (system_id,invocation_id,request_id,kind,work_ids_json,payload_json,opened_ms,deadline_json) VALUES(?,?,'fixture-question','question','[]','{}','0','null')")
        .bind(first_id).bind(invocation).execute(&first_pool).await.unwrap();
    sqlx::query("INSERT INTO engine_flow030_human_submissions VALUES(?,?,'fixture-receipt','fixture-question','1','person','{}',1)")
        .bind(first_id).bind(invocation).execute(&first_pool).await.unwrap();
    sqlx::query(
        "INSERT INTO engine_human_answer_ids VALUES(?,?,'fixture-answer',?,'fixture-receipt')",
    )
    .bind(first_id)
    .bind(invocation)
    .bind("0".repeat(64))
    .execute(&first_pool)
    .await
    .unwrap();
    assert!(
        sqlx::query("DELETE FROM engine_human_answer_ids WHERE system_id=?")
            .bind(first_id)
            .execute(&first_pool)
            .await
            .is_err()
    );
    let id: String = sqlx::query_scalar("SELECT retained_snapshot_id FROM architect_launch_runs")
        .fetch_one(&first_pool)
        .await
        .unwrap();
    let root = manager.root().join("agsdl-snapshots");
    let snapshot = root.join(&id);
    let legacy = root.join("b".repeat(64));
    fs::create_dir(&legacy).unwrap();

    resources::cleanup(&second_pool, second.path(), manager.root())
        .await
        .unwrap();
    assert!(snapshot.is_dir() && legacy.is_dir());

    let prepared = preview(
        &manager,
        &second_pool,
        second.path(),
        second_version.clone(),
        None,
    )
    .await;
    let second_run = start::launch(
        runtime(&second_host, &manager, &second_pool, second.path()),
        request(second_version, prepared.consent_token),
    )
    .await
    .unwrap();
    let second_scope = run_scope(&second_run.capture);
    let second_id = &second_scope.system_start_id;
    second_executor.wait(&second_host, second_id).await.unwrap();
    let shared_id: String =
        sqlx::query_scalar("SELECT retained_snapshot_id FROM architect_launch_runs")
            .fetch_one(&second_pool)
            .await
            .unwrap();
    assert_eq!(id, shared_id);

    let first_folder = read_folder(&first_pool, first_id).await.unwrap();
    let second_folder = read_folder(&second_pool, second_id).await.unwrap();
    let mut wrong = first_scope.clone();
    wrong.snapshot_id = second_scope.snapshot_id.clone() + "-other";
    assert_eq!(
        delete_run(&first_pool, first.path(), manager.root(), wrong)
            .await
            .unwrap_err()
            .code,
        "CORRELATION"
    );
    delete_run(
        &first_pool,
        first.path(),
        manager.root(),
        first_scope.clone(),
    )
    .await
    .unwrap();
    assert!(snapshot.is_dir());
    assert!(!Path::new(&first_folder).exists());
    assert!(Path::new(&second_folder).is_dir());
    assert_deleted(&first_pool, first_id).await;

    delete_run(
        &first_pool,
        first.path(),
        manager.root(),
        first_scope.clone(),
    )
    .await
    .unwrap();
    delete_run(
        &second_pool,
        second.path(),
        manager.root(),
        second_scope.clone(),
    )
    .await
    .unwrap();
    assert!(!Path::new(&second_folder).exists());
    assert_deleted(&second_pool, second_id).await;
    assert!(!snapshot.exists());
    assert!(legacy.is_dir());
}

async fn snapshot_with_run(data: &Path, manager: &ConfigManager) -> (SqlitePool, PathBuf) {
    let (pool, version) = archive_fixture(data, manifest()).await;
    observe_fixture(manager);
    let prepared = preview(manager, &pool, data, version.clone(), None).await;
    let host = HostState::new();
    let executor = Arc::new(ScriptedAgent::default());
    executor.install(&host);
    let run = start::launch(
        runtime(&host, manager, &pool, data),
        request(version, prepared.consent_token),
    )
    .await
    .unwrap();
    executor
        .wait(&host, &run.capture.identity.system_start_id)
        .await
        .unwrap();
    let snapshot: String =
        sqlx::query_scalar("SELECT retained_snapshot_id FROM architect_launch_runs")
            .fetch_one(&pool)
            .await
            .unwrap();
    (pool, manager.root().join("agsdl-snapshots").join(snapshot))
}

async fn delete_launch_rows(pool: &SqlitePool) {
    sqlx::query("DELETE FROM architect_launch_runs")
        .execute(pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn restored_database_reclaims_its_unreferenced_snapshot() {
    let data = tempfile::tempdir().unwrap();
    let manager = manager_for_test(data.path()).await;
    let (pool, snapshot) = snapshot_with_run(data.path(), &manager).await;
    delete_launch_rows(&pool).await;
    let replacement = data.path().join("replacement.db");
    sqlx::query("VACUUM INTO ?")
        .bind(replacement.to_str())
        .execute(&pool)
        .await
        .unwrap();
    pool.close().await;
    let database = data.path().join("launch.db");
    fs::rename(replacement, &database).unwrap();
    let restored = crate::db::create_pool(&database).await.unwrap();
    resources::cleanup(&restored, data.path(), manager.root())
        .await
        .unwrap();
    assert!(!snapshot.exists());
}

#[tokio::test]
async fn two_profiles_restored_from_one_backup_keep_separate_snapshot_ownership() {
    let first = tempfile::tempdir().unwrap();
    let second = tempfile::tempdir().unwrap();
    let manager = manager_for_test(first.path()).await;
    let (original, snapshot) = snapshot_with_run(first.path(), &manager).await;
    let second_db = second.path().join("launch.db");
    sqlx::query("VACUUM INTO ?")
        .bind(second_db.to_str())
        .execute(&original)
        .await
        .unwrap();
    let restored = crate::db::create_pool(&second_db).await.unwrap();
    resources::cleanup(&restored, second.path(), manager.root())
        .await
        .unwrap();
    let id = |pool: SqlitePool| async move {
        sqlx::query_scalar::<_, String>("SELECT id FROM architect_launch_database")
            .fetch_one(&pool)
            .await
            .unwrap()
    };
    assert_ne!(id(original.clone()).await, id(restored.clone()).await);

    delete_launch_rows(&original).await;
    resources::cleanup(&original, first.path(), manager.root())
        .await
        .unwrap();
    assert!(snapshot.is_dir());

    delete_launch_rows(&restored).await;
    resources::cleanup(&restored, second.path(), manager.root())
        .await
        .unwrap();
    assert!(!snapshot.exists());
}

#[tokio::test]
async fn renamed_database_reclaims_its_unreferenced_snapshot() {
    let data = tempfile::tempdir().unwrap();
    let manager = manager_for_test(data.path()).await;
    let (pool, snapshot) = snapshot_with_run(data.path(), &manager).await;
    delete_launch_rows(&pool).await;
    pool.close().await;
    let renamed = data.path().join("renamed.db");
    fs::rename(data.path().join("launch.db"), &renamed).unwrap();
    let moved = crate::db::create_pool(&renamed).await.unwrap();
    resources::cleanup(&moved, data.path(), manager.root())
        .await
        .unwrap();
    assert!(!snapshot.exists());
}

async fn manager_for_test(data: &Path) -> ConfigManager {
    ConfigManager::initialize(data.join("config"))
        .await
        .unwrap()
}

fn observe_fixture(manager: &ConfigManager) {
    crate::agsdl_host_capture::test_codex_observations030()
        .lock()
        .unwrap()
        .insert(
            manager.root().to_owned(),
            api::synthetic_codex_observation(),
        );
}

fn request(version: VersionKey, token: Option<String>) -> start::LaunchRequest {
    start::LaunchRequest {
        version,
        consent_token: token,
        configuration: Default::default(),
        expected_automatic_working_folder: None,
        name: None,
        start_message: Some("Start".into()),
        launch_values: None,
        folder_reuse_token: None,
        model_overrides: BTreeMap::new(),
    }
}

fn runtime<'a>(
    host: &'a HostState,
    manager: &'a ConfigManager,
    pool: &'a SqlitePool,
    data: &'a Path,
) -> start::Runtime<'a> {
    start::Runtime {
        host,
        manager,
        pool,
        app_data: data,
        tasks: StreamTasks::default(),
        private_access: None,
    }
}

pub(super) async fn set_host_ceiling(manager: &ConfigManager, permissions: Value) {
    use crate::config::{ConfigChangeSource, ConfigDocumentKind, ConfigScope};
    let document = manager
        .get_document(ConfigDocumentKind::Tools, ConfigScope::User)
        .await
        .unwrap();
    let mut value = document.value;
    value["agsdlHostPermissions"] = permissions;
    fs::write(document.file_path, serde_json::to_vec(&value).unwrap()).unwrap();
    let pending = manager
        .reload(
            ConfigDocumentKind::Tools,
            ConfigScope::User,
            ConfigChangeSource::ExternalEditor,
        )
        .await
        .unwrap()
        .pending
        .unwrap();
    manager.accept_pending_change(&pending.id).await.unwrap();
}

async fn preview(
    manager: &ConfigManager,
    pool: &SqlitePool,
    data: &Path,
    version: VersionKey,
    configuration: Option<LaunchConfiguration>,
) -> LaunchPreview {
    prepare(manager, pool, data, version, configuration, BTreeMap::new())
        .await
        .unwrap()
}

#[tokio::test]
async fn manual_launch_refuses_a_changed_or_unchecked_automatic_folder_before_admission() {
    let workspace = tempfile::tempdir().unwrap();
    let data = workspace.path().join("app-data");
    fs::create_dir(&data).unwrap();
    let manager = manager_for_test(&data).await;
    observe_fixture(&manager);
    let (pool, version) = archive_fixture(&data, manifest()).await;
    let host = HostState::new();
    let first = workspace.path().join("first");
    fs::create_dir(&first).unwrap();
    let prepared = prepare_with_automatic_root(
        &manager,
        &pool,
        &data,
        version.clone(),
        None,
        BTreeMap::new(),
        Some(AutomaticFolder {
            path: &first,
            create_default: false,
        }),
    )
    .await
    .unwrap();
    assert!(prepared.blockers.is_empty());
    let checked = prepared.automatic_working_folder.unwrap();
    let default = workspace.path().join("Documents/Macro");
    for expected in [Some(checked), None] {
        let mut launch = request(version.clone(), prepared.consent_token.clone());
        launch.expected_automatic_working_folder = expected;
        let error = start::launch_in(
            runtime(&host, &manager, &pool, &data),
            launch,
            Some(AutomaticFolder {
                path: &default,
                create_default: true,
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "WORKING_FOLDER_CHANGED");
        assert_eq!(error.pointer, "workingFolder");
    }
    assert!(!default.exists());
    let starts: i64 = sqlx::query_scalar("SELECT count(*) FROM engine_start030_requests")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(starts, 0);
}

#[tokio::test]
async fn manual_launch_creates_distinct_folders_and_does_not_remember_an_override() {
    let workspace = tempfile::tempdir().unwrap();
    let data = workspace.path().join("app-data");
    fs::create_dir(&data).unwrap();
    let manager = manager_for_test(&data).await;
    observe_fixture(&manager);
    let (pool, version) = archive_fixture(&data, manifest()).await;
    let host = HostState::new();
    let executor = Arc::new(ScriptedAgent::default());
    executor.install(&host);

    let default = workspace.path().join("Documents/Macro");
    let automatic = AutomaticFolder {
        path: &default,
        create_default: true,
    };
    let prepared = prepare_with_automatic_root(
        &manager,
        &pool,
        &data,
        version.clone(),
        None,
        BTreeMap::new(),
        Some(automatic),
    )
    .await
    .unwrap();
    assert!(!default.exists());
    assert!(prepared.blockers.is_empty());
    assert!(prepared
        .automatic_working_folder
        .as_deref()
        .unwrap()
        .ends_with("Documents/Macro"));

    let custom = workspace.path().join("one-off");
    fs::create_dir(&custom).unwrap();
    let mut folders = Vec::new();
    for selected in [None, Some(custom.clone()), None] {
        let mut launch = request(version.clone(), prepared.consent_token.clone());
        if selected.is_none() {
            launch.expected_automatic_working_folder = prepared.automatic_working_folder.clone();
        }
        launch.configuration.working_folder = selected;
        let result = start::launch_in(
            runtime(&host, &manager, &pool, &data),
            launch,
            Some(automatic),
        )
        .await
        .unwrap();
        let id = &result.receipt.identity.system_start_id;
        folders.push(PathBuf::from(read_folder(&pool, id).await.unwrap()));
        executor.wait(&host, id).await.unwrap();
    }
    let default = default.canonicalize().unwrap();
    assert_eq!(folders[0].parent(), Some(default.as_path()));
    assert_eq!(folders[1], custom.canonicalize().unwrap());
    assert_eq!(folders[2].parent(), Some(default.as_path()));
    assert_ne!(folders[0], folders[2]);
    let saved = saved_configuration(&mut *pool.acquire().await.unwrap(), &version.blueprint_id)
        .await
        .unwrap();
    assert!(saved.working_folder.is_none());

    let missing = workspace.path().join("unmounted");
    assert!(automatic_folder(
        AutomaticFolder {
            path: &missing,
            create_default: false
        },
        &data,
        manager.root()
    )
    .is_none());
    assert!(automatic_folder(
        AutomaticFolder {
            path: &data.join("private"),
            create_default: true
        },
        &data,
        manager.root()
    )
    .is_none());
}

#[tokio::test]
async fn shell_only_launch_requires_approved_workspace_access_before_start() {
    let data = tempfile::tempdir().unwrap();
    let mut doc = manifest();
    doc["agents"] = json!({});
    doc["flow"] = json!({"entry":"report","steps":{
        "report":{"type":"call","command":"echo 50 orders"}
    }});
    let (pool, version) = archive_fixture(data.path(), doc).await;
    let manager = manager_for_test(data.path()).await;
    let blocked = preview(&manager, &pool, data.path(), version.clone(), None).await;
    assert_eq!(blocked.blockers[0].code, "commandWorkspaceRequired");
    set_host_ceiling(&manager, json!("workspace")).await;
    let ready = preview(&manager, &pool, data.path(), version.clone(), None).await;
    assert!(ready.blockers.is_empty());
    // Permissions can be withdrawn after the user has seen the plan.
    set_host_ceiling(&manager, json!("read-only")).await;
    let host = HostState::new();
    let refusal = start::launch(
        runtime(&host, &manager, &pool, data.path()),
        request(version, ready.consent_token),
    )
    .await
    .err()
    .unwrap();
    assert_eq!(refusal.code, "commandWorkspaceRequired");
    assert!(run_systems(&pool).await.unwrap().is_empty());
}

#[tokio::test]
async fn mcp_requirements_use_reachable_calls_and_refuse_unqualified_launch() {
    let data = tempfile::tempdir().unwrap();
    let mut doc = manifest();
    doc["mcpServers"] = json!({
        "used":{"command":["never-installed-for-launch-test"]},
        "spare":{"command":["also-unused-for-launch-test"]}
    });
    doc["secrets"] = json!({"used":["TEST_TOKEN"],"spare":["UNUSED_TOKEN"]});
    doc["flow"] = json!({"entry":"tool","steps":{"tool":{"type":"call","mcp":{"server":"used","tool":"hello"}}}});
    let (pool, version) = archive_fixture(data.path(), doc).await;
    let manager = manager_for_test(data.path()).await;
    let prepared = preview(&manager, &pool, data.path(), version.clone(), None).await;
    assert!(prepared.secrets.is_empty());
    let expected = if LOCAL_MCP_SUPPORTED {
        "mcpRetainedProgramRequired"
    } else {
        "mcpIsolationUnavailable"
    };
    assert_eq!(prepared.blockers[0].code, expected);
    assert!(prepared
        .mcp_notes
        .iter()
        .any(|note| note.server == "spare" && !note.unsupported_endpoint));
    let host = HostState::new();
    let refused = start::launch(
        runtime(&host, &manager, &pool, data.path()),
        request(version.clone(), prepared.consent_token),
    )
    .await
    .err()
    .unwrap();
    assert_eq!(refused.code, prepared.blockers[0].code);
    assert!(!manager.root().join("agsdl-snapshots").exists());
    assert!(set_secret(
        &manager,
        &pool,
        data.path(),
        version,
        "used",
        "TEST_TOKEN",
        "value",
        None,
    )
    .await
    .is_err());
}

#[tokio::test]
async fn archive_review_project_skips_mcp_denied_by_the_reviewer() {
    let data = tempfile::tempdir().unwrap();
    let project = review_project(data.path());
    let (pool, version) = import_archive_fixture(data.path(), project.path()).await;
    let manager = manager_for_test(data.path()).await;
    observe_fixture(&manager);

    let prepared = preview(&manager, &pool, data.path(), version.clone(), None).await;
    assert!(
        prepared.blockers.is_empty(),
        "{}",
        serde_json::to_string(&prepared.blockers).unwrap()
    );
    assert!(!prepared.agent_mcp["reviewer"]["issues"].equipped);
    assert!(prepared.remote_mcp.is_empty());
    assert!(prepared.secrets.is_empty());
    let host = HostState::new();
    let cleanup = Arc::new(tokio::sync::Notify::new());
    let agent = Arc::new(ScriptedAgent {
        cleanup: Some(cleanup.clone()),
        ..Default::default()
    });
    agent.install(&host);
    let runtime = runtime(&host, &manager, &pool, data.path());
    let tasks = runtime.tasks.clone();
    let receipt = start::launch(runtime, request(version, prepared.consent_token))
        .await
        .unwrap();
    let id = &receipt.capture.identity.system_start_id;
    tokio::time::timeout(Duration::from_secs(5), agent.started.notified())
        .await
        .unwrap();
    assert_eq!(agent.starts.load(Ordering::SeqCst), 1);
    host.request_stop(
        &pool,
        &tasks,
        &crate::db::agsdl_execution::dto::EngineStopRequest {
            system_start_id: id.clone(),
            request_id: uuid::Uuid::new_v4().to_string(),
            activation_id: None,
        },
    )
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(5), agent.cancelled.notified())
        .await
        .unwrap();
    cleanup.notify_one();
    agent.wait(&host, id).await.unwrap();
    let consent: String =
        sqlx::query_scalar("SELECT permissions_json FROM architect_launch_consents")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(!consent.contains("issues"));
    remove_test_snapshot(&pool, &manager, id).await;
}

fn review_project(data: &Path) -> tempfile::TempDir {
    // This uses the exact v0.5.0 layout. The checked-out tag can also be
    // supplied explicitly to test against upstream bytes.
    let project = tempfile::tempdir_in(data).unwrap();
    let upstream = std::env::var_os("MACRO_TEST_REVIEW_PROJECT").map(PathBuf::from);
    for (path, contents) in [
        (
            "agsdl.json",
            r#"{"projectFormat":"agsdl-project-1","contract":"agsdl-0.4.0","id":"review-project","agents":{"reviewer":{"file":"agents/reviewer/agent.json"}},"flow":{"file":"flows/review.json"},"mcpServers":{"issues":{"file":"mcp/issues.json"}},"settingsFiles":{"reviewer":"harnesses/codex/reviewer.json"},"secrets":{"file":"secrets/requirements.json"}}"#,
        ),
        (
            "agents/reviewer/agent.json",
            r#"{"harness":"codex","permissions":"read-only","instructions":[{"uri":"instructions.md"}],"mcpServers":["issues"]}"#,
        ),
        (
            "agents/reviewer/instructions.md",
            "Review the proposed change and report defects with file locations.\n",
        ),
        (
            "flows/review.json",
            r#"{"entry":"review","steps":{"review":{"type":"agent","agent":"reviewer"}}}"#,
        ),
        (
            "harnesses/codex/reviewer.json",
            r#"{"webSearch":"disabled"}"#,
        ),
        (
            "mcp/issues.json",
            r#"{"url":"https://mcp.example.com/issues"}"#,
        ),
        (
            "secrets/requirements.json",
            r#"{"issues":["ISSUES_TOKEN"]}"#,
        ),
    ] {
        let target = project.path().join(path);
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        if let Some(upstream) = &upstream {
            fs::copy(upstream.join(path), target).unwrap();
        } else {
            fs::write(target, contents).unwrap();
        }
    }
    project
}

#[test]
fn project_open_preserves_the_reserved_secret_location() {
    let project = tempfile::tempdir().unwrap();
    let mut doc = manifest();
    doc["mcpServers"] = json!({"used":{"command":["sh"]}});
    doc["secrets"] = json!({"file":"secrets.json"});
    fs::write(project.path().join("agsdl.json"), doc.to_string()).unwrap();
    fs::write(project.path().join("secrets.json"), r#"{"used":["PATH"]}"#).unwrap();
    let error = match ImportCandidate::open(project.path(), project.path()) {
        Err(error) => error,
        Ok(_) => panic!("opened a project with a reserved MCP secret"),
    };
    let error = library_error(error);
    assert_eq!(error.code, "MCP_SECRET_RESERVED");
    let location = error.source.unwrap();
    assert_eq!(location.path, "secrets.json");
    assert_eq!(location.pointer, "/used/0");
}

#[tokio::test]
async fn mcp_qualifies_retained_code_and_defends_against_legacy_secret_names() {
    let data = tempfile::tempdir().unwrap();
    let mut doc = manifest();
    doc["mcpServers"] = json!({"used":{"command":["sh","serve.sh"]}});
    doc["mcpFiles"] = json!({"used":["serve.sh","program","relative-interpreter"]});
    doc["flow"] = json!({"entry":"tool","steps":{"tool":{"type":"call","mcp":{"server":"used","tool":"hello"}}}});
    let (pool, version) = archive_fixture_with_mcp(
        data.path(),
        doc,
        &[
            ("serve.sh", false),
            ("program", true),
            ("relative-interpreter", true),
        ],
    )
    .await;
    let input = VersionInput::read(&pool, &Storage::new(data.path()), version)
        .await
        .unwrap();
    let mut preview = input.preview().unwrap();
    let server = preview.mcp_servers.get_mut("used").unwrap();
    server.required_secrets.clear();
    for command in [
        vec!["/bin/cat"],
        vec!["cat"],
        vec!["./undeclared"],
        vec!["serve.sh"],
        vec!["/bin/sh", "-c", "exit 0"],
        vec!["sh", "../serve.sh"],
    ] {
        server.transport = McpTransport::Local {
            command: command.into_iter().map(str::to_owned).collect(),
        };
        assert_eq!(
            qualify_mcp(&input, "used", server).unwrap_err().code,
            "mcpRetainedProgramRequired"
        );
    }
    for command in [vec!["sh", "./serve.sh"], vec!["/bin/sh", "serve.sh"]] {
        server.transport = McpTransport::Local {
            command: command.into_iter().map(str::to_owned).collect(),
        };
        assert!(qualify_mcp(&input, "used", server).is_ok());
    }
    #[cfg(unix)]
    {
        server.transport = McpTransport::Local {
            command: vec!["./program".into()],
        };
        assert!(qualify_mcp(&input, "used", server).is_ok());
        server.transport = McpTransport::Local {
            command: vec!["./relative-interpreter".into()],
        };
        assert_eq!(
            qualify_mcp(&input, "used", server).unwrap_err().code,
            "mcpAbsoluteInterpreterRequired"
        );
    }
    for name in [
        "PATH",
        "ENV",
        "BASH_ENV",
        "BASHOPTS",
        "SHELLOPTS",
        "PS4",
        "LD_PRELOAD",
        "DYLD_INSERT_LIBRARIES",
    ] {
        server.transport = McpTransport::Local {
            command: vec!["sh".into(), "serve.sh".into()],
        };
        server.required_secrets = vec![name.into()];
        assert_eq!(
            qualify_mcp(&input, "used", server).unwrap_err().code,
            "mcpReservedSecret"
        );
    }
}

fn legacy_secret_id(input: &VersionInput, namespace: &str, server: &str, name: &str) -> String {
    let digest = Sha256::digest(
        serde_json::to_vec(&(&input.key.blueprint_id, &input.origin, server, name)).unwrap(),
    );
    format!("{namespace}:{digest:x}")
}

#[tokio::test]
async fn stdio_credentials_follow_the_verified_destination_across_versions() {
    let _guard = crate::secrets::lock_test_store();
    let data = tempfile::tempdir().unwrap();
    let mut doc = manifest();
    doc["mcpServers"] = json!({"used":{"command":["sh","./serve.sh"]},"spare":{"command":["sh"]}});
    doc["mcpFiles"] = json!({"used":["serve.sh"]});
    doc["secrets"] = json!({"used":["TOKEN","SECOND"],"spare":["UNUSED"]});
    doc["flow"] = json!({"entry":"tool","steps":{"tool":{"type":"call","mcp":{"server":"used","tool":"hello"}}}});
    let (pool, version) =
        archive_fixture_with_mcp(data.path(), doc.clone(), &[("serve.sh", false)]).await;
    let storage = Storage::new(data.path());
    let blueprint = version.blueprint_id.clone();
    let input = VersionInput::read(&pool, &storage, version).await.unwrap();
    let old_id = legacy_secret_id(&input, "architect-launch", "used", "TOKEN");
    fs::write(
        data.path().join("provider-secrets.json"),
        json!({"version": 2, "namespaces": {"providers": { (old_id.clone()): "TOKEN" }}})
            .to_string(),
    )
    .unwrap();
    crate::secrets::init(data.path()).unwrap();
    assert_eq!(crate::secrets::get_api_key(&old_id).unwrap(), None);
    let projected = input.preview().unwrap();
    let manager = manager_for_test(data.path()).await;
    {
        let policy = manager.lock_execution_tools(PROJECT_ID).await.unwrap();
        let (blockers, servers) = requirements(
            &input,
            &projected,
            &call_permissions(&policy).unwrap(),
            &policy.agsdl_host_permissions,
            data.path(),
            LOCAL_MCP_SUPPORTED,
            &LaunchConfiguration::default(),
            &argentic_runtime::harness::HarnessRegistry030::with_codex(),
        )
        .unwrap();
        let expected = if LOCAL_MCP_SUPPORTED {
            "mcpWorkspaceRequired"
        } else {
            "mcpIsolationUnavailable"
        };
        assert_eq!(blockers[0].code, expected);
        assert!(servers.secrets.is_empty());
    }
    set_host_ceiling(&manager, json!("workspace")).await;
    let policy = manager.lock_execution_tools(PROJECT_ID).await.unwrap();
    let qualify = |input: &VersionInput, preview: &ImportPreview| {
        let (blockers, launch) = requirements(
            input,
            preview,
            &call_permissions(&policy).unwrap(),
            &policy.agsdl_host_permissions,
            data.path(),
            LOCAL_MCP_SUPPORTED,
            &LaunchConfiguration::default(),
            &argentic_runtime::harness::HarnessRegistry030::with_codex(),
        )
        .unwrap();
        // Exercise credential binding independently of whether the platform can launch stdio.
        let server = &preview.mcp_servers["used"];
        assert!(qualify_mcp(input, "used", server).is_ok());
        let McpTransport::Local { command } = &server.transport else {
            panic!("expected a local MCP fixture");
        };
        let fingerprint = mcp::stdio_fingerprint(&input.archive, command, &server.packaged_files)
            .expect("retained fixture program");
        let binding = mcp::LaunchMcp {
            secrets: BTreeMap::from([("used".into(), server.required_secrets.clone())]),
            stdio: BTreeMap::from([("used".into(), fingerprint)]),
            direct_tools: BTreeMap::from([("used".into(), BTreeSet::from(["hello".into()]))]),
            ..Default::default()
        };
        if LOCAL_MCP_SUPPORTED {
            assert!(blockers.is_empty());
            assert_eq!(launch.secrets, binding.secrets);
            assert_eq!(launch.stdio, binding.stdio);
            assert_eq!(launch.direct_tools, binding.direct_tools);
        } else {
            assert_eq!(blockers[0].code, "mcpIsolationUnavailable");
            assert!(launch.secrets.is_empty());
            assert!(launch.stdio.is_empty());
        }
        binding
    };
    let servers = qualify(&input, &projected);
    assert_eq!(servers.secrets.len(), 1);
    let names = servers.secrets["used"].clone();
    let provider = secret_provider(&input, &servers).unwrap();
    let source = input.source_revision();
    // An earlier build could store a value without a stdio destination.
    let unbound = |name: &str| {
        let material = serde_json::to_vec(&(
            "archive-mcp-credential/1",
            &blueprint,
            &input.origin,
            "used",
            name,
            Value::Null,
        ))
        .unwrap();
        ArchiveMcpKey::from_digest(Sha256::digest(material).into())
    };
    for name in &names {
        archive_mcp::set(&unbound(name), "unbound").unwrap();
    }
    assert!(provider(&source, "used", &names).is_none());
    archive_mcp::set(
        &input.secret_id("used", "SECOND", &servers).unwrap(),
        "SECOND",
    )
    .unwrap();
    let migrated = secret_requirements(&pool, &storage, &input, &servers)
        .await
        .unwrap();
    assert!(migrated
        .iter()
        .all(|secret| secret.stored && !secret.legacy_reset_required));
    assert!(!archive_mcp::has_legacy(&input.legacy_secret_key("used", "TOKEN").unwrap()).unwrap());
    assert_eq!(provider(&source, "used", &names).unwrap()["TOKEN"], "TOKEN");
    assert!(provider(&source, "spare", &names).is_none());
    assert!(provider(&source, "used", &names[..1]).is_none());
    let mut foreign = source.clone();
    foreign.owner.plan_id = "another-blueprint".into();
    assert!(provider(&foreign, "used", &names).is_none());
    assert_ne!(
        input.secret_id("used", "TOKEN", &servers).unwrap(),
        secret_id(
            &input.key.blueprint_id,
            r#"["origin",1]"#,
            "used",
            "TOKEN",
            &servers
        )
        .unwrap()
    );
    archive_mcp::set(
        &input.secret_id("used", "TOKEN", &servers).unwrap(),
        "changed",
    )
    .unwrap();
    let values = provider(&source, "used", &names).unwrap();
    assert_eq!(
        values,
        BTreeMap::from([
            ("TOKEN".into(), "changed".into()),
            ("SECOND".into(), "SECOND".into())
        ])
    );

    let consent = permissions(&projected, &servers).unwrap();
    drop(input);
    doc["secrets"] = json!({"file":"secrets.json"});
    doc["agents"]["worker"]["model"] = json!({"name":"fixture"});
    for (number, args, script, same) in [
        (2, json!(["sh", "./serve.sh"]), None, true),
        (
            3,
            json!(["sh", "./serve.sh", "--new-argument"]),
            None,
            false,
        ),
        (
            4,
            json!(["sh", "./serve.sh"]),
            Some("#!/bin/sh\nexit 1\n"),
            false,
        ),
    ] {
        doc["mcpServers"]["used"]["command"] = args;
        let mut files = vec![json!({"kind":"write","path":"agsdl.json","text":doc.to_string()})];
        if let Some(script) = script {
            files.push(json!({"kind":"write","path":"serve.sh","text":script}));
        }
        let draft = storage.open_draft_project(&pool, &blueprint).await.unwrap();
        let saved = storage
            .edit_project(
                &pool,
                &blueprint,
                draft.project.revision,
                serde_json::from_value(json!({"files":files})).unwrap(),
                true,
            )
            .await
            .unwrap();
        storage
            .freeze(&pool, blueprint.clone(), saved.revision, None, None)
            .await
            .unwrap();
        let current = VersionInput::read(
            &pool,
            &storage,
            VersionKey {
                blueprint_id: blueprint.clone(),
                number,
            },
        )
        .await
        .unwrap();
        let preview = current.preview().unwrap();
        let launch = qualify(&current, &preview);
        let requirements = secret_requirements(&pool, &storage, &current, &launch)
            .await
            .unwrap();
        assert!(requirements.iter().all(|secret| secret.stored == same));
        let resolved =
            secret_provider(&current, &launch).unwrap()(&current.source_revision(), "used", &names);
        assert_eq!(
            resolved.as_ref().map(|values| values["TOKEN"].as_str()),
            same.then_some("changed")
        );
        assert_eq!(
            consent.covers(&permissions(&preview, &launch).unwrap()),
            same
        );
    }
    assert_eq!(
        provider(&source, "used", &names).unwrap()["TOKEN"],
        "changed"
    );
}

#[tokio::test]
async fn model_override_changes_the_run_registry_and_leaves_version_frozen() {
    let data = tempfile::tempdir().unwrap();
    let mut doc = manifest();
    doc["agents"]["worker"]["model"] = json!({"name":"missing-model"});
    let (pool, version) = archive_fixture(data.path(), doc).await;
    let manager = manager_for_test(data.path()).await;
    observe_fixture(&manager);
    let first = preview(&manager, &pool, data.path(), version.clone(), None).await;
    assert_eq!(first.available_models, ["fixture"]);
    assert_eq!(first.blockers[0].code, "modelUnavailable");
    let host = HostState::new();
    let executor = Arc::new(ScriptedAgent::default());
    executor.install(&host);
    let mut launch = request(version.clone(), first.consent_token.clone());
    let resources = resources::launch_lease(manager.root()).await.unwrap();
    let refused = tokio::time::timeout(
        Duration::from_secs(5),
        start::launch(runtime(&host, &manager, &pool, data.path()), launch),
    )
    .await
    .expect("Codex qualification must run while another profile holds the resource lease")
    .unwrap_err();
    drop(resources);
    assert_eq!(refused.code, "MODEL_UNAVAILABLE");
    assert!(!manager.root().join("agsdl-snapshots").exists());

    launch = request(version.clone(), first.consent_token);
    launch.model_overrides.insert(
        "worker".into(),
        ModelOverride {
            name: "fixture".into(),
            effort: None,
        },
    );
    let receipt = start::launch(runtime(&host, &manager, &pool, data.path()), launch)
        .await
        .unwrap();
    executor
        .wait(&host, &receipt.capture.identity.system_start_id)
        .await
        .unwrap();
    let projection = host
        .runtime_projection(
            &pool,
            api::RuntimeProjectionQuery030 {
                system_start_id: receipt.capture.identity.system_start_id.clone(),
                source: receipt.capture.source.clone(),
                snapshot_id: None,
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(projection.model_overrides["worker"].name, "fixture");
    assert_eq!(
        projection.model_overrides["worker"].effort.as_deref(),
        Some("medium")
    );
    let after = preview(&manager, &pool, data.path(), version, None).await;
    assert_eq!(after.blockers[0].code, "modelUnavailable");
    assert!(receipt.capture.authored_source.contains("missing-model"));
    remove_test_snapshot(&pool, &manager, &receipt.capture.identity.system_start_id).await;
}

async fn remove_test_snapshot(pool: &SqlitePool, manager: &ConfigManager, id: &str) {
    let snapshot: String = sqlx::query_scalar(
        "SELECT retained_snapshot_id FROM architect_launch_runs WHERE system_id=?",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap();
    resources::remove_snapshot(&manager.root().join("agsdl-snapshots").join(snapshot)).unwrap();
}

tokio::task_local! {
    pub(super) static BEFORE_ADMISSION: fn(&Path);
}

#[tokio::test]
async fn admission_preserves_folder_errors_after_identity_capture() {
    fn replace(folder: &Path) {
        // Keep the original inode alive so the replacement cannot reuse it.
        fs::rename(folder, folder.with_extension("original")).unwrap();
        fs::create_dir(folder).unwrap();
    }
    fn remove(folder: &Path) {
        fs::remove_dir(folder).unwrap();
    }

    for (selected, change, expected) in [
        (true, replace as fn(&Path), "WORKING_FOLDER_CHANGED"),
        (true, remove, "WORKING_FOLDER_CHANGED"),
        (false, replace, "CAPTURE_CHANGED"),
    ] {
        let data = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let (pool, version) = archive_fixture(data.path(), manifest()).await;
        let manager = manager_for_test(data.path()).await;
        observe_fixture(&manager);
        let host = HostState::new();
        let agent = Arc::new(ScriptedAgent::default());
        agent.install(&host);
        let automatic = AutomaticFolder {
            path: workspace.path(),
            create_default: false,
        };
        let chosen = workspace.path().join("chosen");
        fs::create_dir(&chosen).unwrap();
        let prepared = prepare_with_automatic_root(
            &manager,
            &pool,
            data.path(),
            version.clone(),
            Some(LaunchConfiguration {
                working_folder: selected.then_some(chosen),
                ..Default::default()
            }),
            BTreeMap::new(),
            Some(automatic),
        )
        .await
        .unwrap();
        assert!(prepared.blockers.is_empty());
        let mut launch = request(version, prepared.consent_token);
        launch.configuration = prepared.configuration;
        launch.expected_automatic_working_folder = prepared.automatic_working_folder;
        let error = BEFORE_ADMISSION
            .scope(
                change,
                start::launch_in(
                    runtime(&host, &manager, &pool, data.path()),
                    launch,
                    Some(automatic),
                ),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, expected);
        assert_eq!(error.pointer, "workingFolder");
        assert_eq!(agent.starts.load(Ordering::SeqCst), 0);
        let runs: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM architect_launch_runs")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(runs, 0);
        resources::cleanup(&pool, data.path(), manager.root())
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn admission_rechecks_folder_sharing_after_two_unoccupied_previews() {
    let data = tempfile::tempdir().unwrap();
    let chosen = tempfile::tempdir().unwrap();
    let (pool, version) = archive_fixture(data.path(), manifest()).await;
    let storage = Storage::new(data.path());
    let draft = storage
        .open_draft_project(&pool, &version.blueprint_id)
        .await
        .unwrap();
    let batch = serde_json::from_value(json!({
        "files": [],
        "settings": {"workingFolderMode":"atLaunch", "startMessageRequired":false},
    }))
    .unwrap();
    let saved = storage
        .edit_project(
            &pool,
            &version.blueprint_id,
            draft.project.revision,
            batch,
            true,
        )
        .await
        .unwrap();
    storage
        .freeze(
            &pool,
            version.blueprint_id.clone(),
            saved.revision,
            None,
            None,
        )
        .await
        .unwrap();
    let version = VersionKey {
        number: 2,
        ..version
    };
    let manager = manager_for_test(data.path()).await;
    observe_fixture(&manager);
    let folder = Some(chosen.path().to_owned());
    let first = preview(
        &manager,
        &pool,
        data.path(),
        version.clone(),
        Some(LaunchConfiguration {
            working_folder: folder.clone(),
            ..Default::default()
        }),
    )
    .await;
    let second = preview(
        &manager,
        &pool,
        data.path(),
        version.clone(),
        Some(LaunchConfiguration {
            working_folder: folder,
            ..Default::default()
        }),
    )
    .await;
    assert!(first.folder_reuse_token.is_none() && second.folder_reuse_token.is_none());
    assert!(!second.start_message_required);
    let host = HostState::new();
    let executor = Arc::new(ScriptedAgent {
        cleanup: Some(Arc::new(tokio::sync::Notify::new())),
        submitted: Some(Arc::new(tokio::sync::Notify::new())),
        independent_finish: true,
        ..Default::default()
    });
    executor.install(&host);
    let launch = |plan: &LaunchPreview| {
        let mut request = request(version.clone(), plan.consent_token.clone());
        request.configuration = plan.configuration.clone();
        request.folder_reuse_token = plan.folder_reuse_token.clone();
        start::launch(runtime(&host, &manager, &pool, data.path()), request)
    };
    let first_run = launch(&first).await.unwrap();
    tokio::time::timeout(
        Duration::from_secs(10),
        executor.submitted.as_ref().unwrap().notified(),
    )
    .await
    .unwrap();
    let error = launch(&second).await.err().unwrap();
    assert_eq!(error.code, "WORKING_FOLDER_IN_USE");
    assert_eq!(
        delete_run(
            &pool,
            data.path(),
            manager.root(),
            run_scope(&first_run.capture),
        )
        .await
        .unwrap_err()
        .code,
        "RUN_NOT_FINISHED"
    );
    let confirmed = preview(
        &manager,
        &pool,
        data.path(),
        version.clone(),
        Some(second.configuration),
    )
    .await;
    assert!(confirmed.folder_reuse_token.is_some());

    #[cfg(unix)]
    let other_run = {
        let path = chosen.path().canonicalize().unwrap();
        let renamed = tempfile::tempdir().unwrap();
        let backup = renamed.path().join("original");
        fs::rename(&path, &backup).unwrap();
        fs::create_dir(&path).unwrap();
        let mut moved = preview(
            &manager,
            &pool,
            data.path(),
            version.clone(),
            Some(LaunchConfiguration {
                working_folder: Some(backup.clone()),
                ..Default::default()
            }),
        )
        .await;
        assert!(moved.folder_reuse_token.take().is_some());
        assert_eq!(
            launch(&moved).await.err().unwrap().code,
            "WORKING_FOLDER_IN_USE"
        );
        assert_eq!(
            launch(&confirmed).await.err().unwrap().code,
            "WORKING_FOLDER_CHANGED"
        );
        fs::remove_dir(&path).unwrap();
        fs::rename(&backup, &path).unwrap();

        let alias = renamed.path().join("alias");
        std::os::unix::fs::symlink(&path, &alias).unwrap();
        let mut alias_preview = preview(
            &manager,
            &pool,
            data.path(),
            version.clone(),
            Some(LaunchConfiguration {
                working_folder: Some(alias.clone()),
                ..Default::default()
            }),
        )
        .await;
        assert_eq!(
            alias_preview.configuration.working_folder.as_deref(),
            Some(path.as_path())
        );
        assert_eq!(
            alias_preview.folder_reuse_token,
            confirmed.folder_reuse_token
        );
        let other_folder = renamed.path().join("other");
        fs::create_dir(&other_folder).unwrap();
        let other = preview(
            &manager,
            &pool,
            data.path(),
            version.clone(),
            Some(LaunchConfiguration {
                working_folder: Some(other_folder.clone()),
                ..Default::default()
            }),
        )
        .await;
        let other_run = launch(&other).await.unwrap();
        tokio::time::timeout(
            Duration::from_secs(10),
            executor.submitted.as_ref().unwrap().notified(),
        )
        .await
        .unwrap();
        fs::remove_file(&alias).unwrap();
        std::os::unix::fs::symlink(&other_folder, &alias).unwrap();
        alias_preview.configuration.working_folder = Some(alias);
        assert_eq!(
            launch(&alias_preview).await.err().unwrap().code,
            "WORKING_FOLDER_CHANGED"
        );
        other_run
    };

    let second_run = launch(&confirmed).await.unwrap();
    assert_ne!(
        first_run.capture.identity.system_start_id,
        second_run.capture.identity.system_start_id
    );
    tokio::time::timeout(
        Duration::from_secs(10),
        executor.submitted.as_ref().unwrap().notified(),
    )
    .await
    .unwrap();
    executor.cleanup.as_ref().unwrap().notify_waiters();
    executor
        .wait(&host, &first_run.capture.identity.system_start_id)
        .await
        .unwrap();
    executor
        .wait(&host, &second_run.capture.identity.system_start_id)
        .await
        .unwrap();
    #[cfg(unix)]
    executor
        .wait(&host, &other_run.capture.identity.system_start_id)
        .await
        .unwrap();
    let first_scope = run_scope(&first_run.capture);
    let chosen_path = read_folder(&pool, &first_scope.system_start_id)
        .await
        .unwrap();
    let user_file = Path::new(&chosen_path).join("run-user-content");
    fs::write(&user_file, "keep").unwrap();
    delete_run::prepare_previous_owners(&pool).await.unwrap();
    let previous = &first_run.capture.identity;
    sqlx::query("INSERT INTO engine_flow030_previous_owners VALUES (?,?,?,?)")
        .bind(&previous.system_start_id)
        .bind(&previous.flow_invocation_id)
        .bind("retired-owner")
        .bind("retired-generation")
        .execute(&pool)
        .await
        .unwrap();
    assert!(
        sqlx::query("DELETE FROM engine_flow030_previous_owners WHERE system_id=?")
            .bind(&previous.system_start_id)
            .execute(&pool)
            .await
            .is_err()
    );
    delete_run(&pool, data.path(), manager.root(), first_scope.clone())
        .await
        .unwrap();
    assert_deleted(&pool, &first_scope.system_start_id).await;
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM engine_flow030_previous_owners WHERE system_id=?"
        )
        .bind(&first_scope.system_start_id)
        .fetch_one(&pool)
        .await
        .unwrap(),
        0
    );
    assert_eq!(fs::read_to_string(&user_file).unwrap(), "keep");
    delete_run(
        &pool,
        data.path(),
        manager.root(),
        run_scope(&second_run.capture),
    )
    .await
    .unwrap();
    #[cfg(unix)]
    delete_run(
        &pool,
        data.path(),
        manager.root(),
        run_scope(&other_run.capture),
    )
    .await
    .unwrap();
    assert_eq!(fs::read_to_string(user_file).unwrap(), "keep");
}

#[tokio::test]
async fn archive_write_approval_uses_admitted_folder_and_current_ceiling() {
    use crate::agsdl_host_action_approval030::ArchiveActionPolicy030;
    let data = tempfile::tempdir().unwrap();
    let mut doc = manifest();
    doc["agents"]["worker"]["permissions"] = json!("workspace");
    let (pool, version) = archive_fixture(data.path(), doc).await;
    let manager = manager_for_test(data.path()).await;
    set_host_ceiling(
        &manager,
        json!({
            "preset":"workspace", "reviewer":"person",
            "rules":[{"action":"write","effect":"ask"}],
        }),
    )
    .await;
    observe_fixture(&manager);
    let prepared = preview(&manager, &pool, data.path(), version.clone(), None).await;
    let host = HostState::new();
    let executor = Arc::new(ScriptedAgent::default());
    executor.install(&host);
    let receipt = start::launch(
        runtime(&host, &manager, &pool, data.path()),
        request(version, prepared.consent_token),
    )
    .await
    .unwrap();
    let id = &receipt.capture.identity.system_start_id;
    executor.wait(&host, id).await.unwrap();
    let folder = PathBuf::from(read_folder(&pool, id).await.unwrap());
    let file = folder.join("existing.txt");
    fs::write(&file, "fixture").unwrap();
    let payload = |path: &Path| {
        json!({"nativeRequest":{"params":{"command":"echo approved > existing.txt",
        "additionalPermissions":{"fileSystem":{"write":[path]}}}}})
    };
    let policy = ArchiveActionPolicy030 {
        pool: pool.clone(),
        config: manager.clone(),
    };
    assert!(
        policy
            .lock_decision(&receipt.capture, &payload(&file))
            .await
            .unwrap()
            .0
    );
    let external = data.path().canonicalize().unwrap().join("outside.txt");
    fs::write(&external, "outside").unwrap();
    assert!(
        !policy
            .lock_decision(&receipt.capture, &payload(&external))
            .await
            .unwrap()
            .0
    );
    set_host_ceiling(&manager, json!("read-only")).await;
    assert!(
        !policy
            .lock_decision(&receipt.capture, &payload(&file))
            .await
            .unwrap()
            .0
    );
    let backup = folder.with_extension("old");
    fs::rename(&folder, &backup).unwrap();
    fs::create_dir(&folder).unwrap();
    assert_eq!(
        policy
            .lock_decision(&receipt.capture, &payload(&file))
            .await
            .err()
            .unwrap()
            .code,
        "CAPTURE_CHANGED"
    );
    remove_test_snapshot(&pool, &manager, id).await;
}

#[cfg(all(target_arch = "aarch64", any(target_os = "linux", target_os = "macos")))]
#[tokio::test]
#[ignore = "requires a disposable Macro data directory with a logged-in Codex 0.171.0 private profile"]
async fn real_codex_read_only_launch_from_archive() {
    let data = PathBuf::from(
        std::env::var_os("MACRO_ARCHIVE_SMOKE_DATA").expect("disposable data directory"),
    );
    let manager = manager_for_test(&data).await;
    let (pool, version) = archive_fixture(&data, manifest()).await;
    let prepared = preview(&manager, &pool, &data, version.clone(), None).await;
    assert!(
        prepared.blockers.is_empty(),
        "{}",
        serde_json::to_string(&prepared.blockers).unwrap()
    );
    let host = HostState::new();
    let receipt = start::launch(
        runtime(&host, &manager, &pool, &data),
        request(version, prepared.consent_token),
    )
    .await
    .unwrap();
    let id = &receipt.capture.identity.system_start_id;
    let run = tokio::time::timeout(Duration::from_secs(90), async {
        loop {
            let page = host
                .runtime_projection(
                    &pool,
                    api::RuntimeProjectionQuery030 {
                        system_start_id: id.clone(),
                        source: receipt.capture.source.clone(),
                        snapshot_id: None,
                    },
                    None,
                )
                .await
                .unwrap();
            if page.verdict.is_some() {
                break page;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("native launch did not complete");
    remove_test_snapshot(&pool, &manager, id).await;
    assert_eq!(run.verdict.as_deref(), Some("succeeded"));
    assert!(run
        .items
        .iter()
        .any(|item| matches!(item, api::RuntimeProjectionItem030::Instance { .. })));
    eprintln!("Codex 0.171.0 archive launch succeeded; systemStartId={id}");
}

fn run_scope(
    capture: &argentic_runtime::persistence::start030::StartCapture030,
) -> api::RuntimeProjectionScope030 {
    api::RuntimeProjectionScope030 {
        system_start_id: capture.identity.system_start_id.clone(),
        snapshot_id: capture.identity.snapshot_id.clone(),
        source: capture.source.clone(),
    }
}

async fn assert_deleted(pool: &SqlitePool, id: &str) {
    for table in [
        "engine_flow030_runs",
        "engine_start030_requests",
        "engine_flow030_events",
        "engine_flow030_clock",
        "engine_flow030_stop_resolutions",
        "engine_human_answer_ids",
        "operate_inbox_runs",
        "operate_inbox_threads",
        "architect_launch_runs",
        "operate_run_deletions",
        "operate_shutdown_holds",
    ] {
        let count: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "SELECT count(*) FROM {table} WHERE system_id=?"
        )))
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap();
        assert_eq!(count, 0, "{table}");
    }
    let uses: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM architect_version_uses WHERE kind='execution' AND owner_id=?",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(uses, 0);
    assert!(sqlx::query("PRAGMA foreign_key_check")
        .fetch_all(pool)
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn archive_operator_replays_the_exact_receipt_after_retirement() {
    let data = tempfile::tempdir().unwrap();
    let (pool, version) = archive_fixture(data.path(), manifest()).await;
    let manager = manager_for_test(data.path()).await;
    observe_fixture(&manager);
    let host = HostState::new();
    let executor = Arc::new(ScriptedAgent::default());
    executor.install(&host);
    let preview = preview(&manager, &pool, data.path(), version.clone(), None).await;
    let run = start::launch(
        runtime(&host, &manager, &pool, data.path()),
        request(version, preview.consent_token),
    )
    .await
    .unwrap();
    let scope = run_scope(&run.capture);
    executor.wait(&host, &scope.system_start_id).await.unwrap();

    // The scripted Codex tests cover live dispatch and loss of the native ack.
    // Exercise the Macro fallback for the same durable format after restart.
    let key = "pause-before-retirement";
    let event_id = format!("operator:{:x}", Sha256::digest(key.as_bytes()));
    let receipt = json!({"eventId":event_id,"revision":"1","effectIds":[]});
    sqlx::query(
        "INSERT INTO engine_flow030_events
        (system_id,invocation_id,event_id,event_json,receipt_json) VALUES (?,?,?,?,?)",
    )
    .bind(&scope.system_start_id)
    .bind(&run.capture.identity.flow_invocation_id)
    .bind(&event_id)
    .bind(json!({"kind":{"Operator":{"Pause":{"activation_ids":[]}}}}).to_string())
    .bind(receipt.to_string())
    .execute(&pool)
    .await
    .unwrap();
    api::interrupt_previous_runs(&pool).await.unwrap();
    let restarted = HostState::new();
    let request = api::OperatorRequest {
        scope,
        request_id: key.into(),
        action: api::OperatorAction::PauseRun,
    };
    let replay = crate::db::operate_inbox::control_run(&restarted, &pool, request.clone())
        .await
        .unwrap();
    assert_eq!(serde_json::to_value(replay).unwrap(), receipt);
    let wrong = api::OperatorRequest {
        action: api::OperatorAction::ResumeRun,
        ..request
    };
    assert_eq!(
        crate::db::operate_inbox::control_run(&restarted, &pool, wrong)
            .await
            .unwrap_err()
            .code,
        "CONFLICT"
    );
}

#[tokio::test]
async fn versioned_host_settings_round_trip() {
    let data = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir_in(data.path()).unwrap();
    let mut source = manifest();
    source["mcpServers"] = json!({"fixture": {"command": ["sh", "fixture.sh"]}});
    source["mcpFiles"] = json!({"fixture": ["fixture.sh"]});
    fs::write(project.path().join("agsdl.json"), source.to_string()).unwrap();
    let script = project.path().join("fixture.sh");
    fs::write(&script, "#!/bin/sh\nexit 0\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&script, fs::Permissions::from_mode(0o700)).unwrap();
    }
    #[cfg(windows)]
    fs::write(
        project.path().join(".agsdl-executables"),
        "AgSDL executable paths v1\nfixture.sh",
    )
    .unwrap();
    let (pool, first) = import_archive_fixture(data.path(), project.path()).await;
    let storage = Storage::new(data.path());
    let draft = storage
        .open_draft_project(&pool, &first.blueprint_id)
        .await
        .unwrap();
    let hint = format!("Précisez le changement à relire.{}", "\n".repeat(34 * 1024));
    let edited = storage.edit_project(&pool, &first.blueprint_id, draft.project.revision,
        serde_json::from_value(json!({
            "files": [], "settings": { "entryMessageHint": hint, "workingFolderMode": "atLaunch" }
        })).unwrap(), true).await.unwrap();
    storage
        .freeze(
            &pool,
            first.blueprint_id.clone(),
            edited.revision,
            None,
            None,
        )
        .await
        .unwrap();
    let version = VersionKey {
        blueprint_id: first.blueprint_id,
        number: 2,
    };

    let exported = data.path().join("macro.agsdl");
    storage
        .export_version_archive(&pool, &version, &exported)
        .await
        .unwrap();
    let input = if let Some(agsdl) = std::env::var_os("AGSDL_REFERENCE_ROOT") {
        let relay = data.path().join("relay");
        let repacked = data.path().join("relay.agsdl");
        let reference = |action: &str, first: &Path, second: &Path| {
            let output = crate::core::process::background_command("python3")
                .current_dir(Path::new(&agsdl).join("tooling"))
                .args(["-m", "agsdl.archive", action])
                .arg(first)
                .arg(second)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        reference("unpack", &exported, &relay);
        reference("pack", &relay, &repacked);
        repacked
    } else {
        exported
    };
    let relayed = OpenedSource::open_path(&input).unwrap();
    assert_eq!(relayed.archive_format(), Some("agsdl-archive-2"));
    assert_eq!(relayed.project_format(), Some("agsdl-project-2"));
    assert!(relayed
        .selected_files()
        .unwrap()
        .any(|file| file.path == "fixture.sh" && file.executable));
    let staging = tempfile::tempdir_in(data.path()).unwrap();
    let candidate = ImportCandidate::open(&input, staging.path()).unwrap();
    let imported = storage
        .import_project(&pool, "demo", "Relayed review", &candidate)
        .await
        .unwrap();
    assert_eq!(
        imported
            .draft
            .project
            .settings
            .entry_message_hint
            .as_deref(),
        Some(hint.as_str())
    );
    let imported_revision = imported.draft.project.revision;
    let imported_key = VersionKey {
        blueprint_id: imported.draft.summary.id,
        number: 1,
    };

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
    let launch = prepare(
        &manager,
        &pool,
        data.path(),
        imported_key.clone(),
        None,
        BTreeMap::new(),
    )
    .await
    .unwrap();
    assert!(launch.start_message_required);
    assert_eq!(launch.start_message_hint.as_deref(), Some(hint.as_str()));
    assert!(matches!(
        launch.working_folder_mode,
        WorkingFolderMode::PerExecution
    ));

    if let Some(output) = std::env::var_os("AGSDL_TRIAL_PREVIEW") {
        fs::write(output, serde_json::to_vec(&launch).unwrap()).unwrap();
    }
    let (original_lease, original, _, _, _) =
        storage.open_launch_version(&pool, &version).await.unwrap();
    let (imported_lease, imported, _, _, _) = storage
        .open_launch_version(&pool, &imported_key)
        .await
        .unwrap();
    assert_eq!(
        original.source().authored_json(),
        imported.source().authored_json()
    );
    drop((original_lease, original, imported_lease, imported));
    for (name, target) in [
        (
            "exported-draft",
            crate::architect_library::project_editor::ProjectTarget::Draft {
                blueprint_id: imported_key.blueprint_id.clone(),
                revision: imported_revision,
            },
        ),
        (
            "exported-version",
            crate::architect_library::project_editor::ProjectTarget::Version {
                key: imported_key.clone(),
            },
        ),
    ] {
        let folder = data.path().join(name);
        storage
            .export_project(&pool, target, &folder)
            .await
            .unwrap();
        assert_eq!(
            OpenedSource::open_path(&folder).unwrap().project_format(),
            Some("agsdl-project-1")
        );
        assert!(!folder
            .join("hosts/com.macro.desktop/presentation.json")
            .exists());
    }
    let copied = data.path().join("copy.agsdl");
    storage
        .export_version_archive(&pool, &imported_key, &copied)
        .await
        .unwrap();
    assert_eq!(fs::read(copied).unwrap(), fs::read(input).unwrap());

    let cleared = storage
        .edit_project(
            &pool,
            &imported_key.blueprint_id,
            imported_revision,
            serde_json::from_value(json!({"files": [], "settings": {"entryMessageHint": null}}))
                .unwrap(),
            true,
        )
        .await
        .unwrap();
    storage
        .freeze(
            &pool,
            imported_key.blueprint_id.clone(),
            cleared.revision,
            None,
            None,
        )
        .await
        .unwrap();
    let cleared_key = VersionKey {
        blueprint_id: imported_key.blueprint_id,
        number: 2,
    };
    let cleared_archive = data.path().join("cleared.agsdl");
    storage
        .export_version_archive(&pool, &cleared_key, &cleared_archive)
        .await
        .unwrap();
    let cleared_source = OpenedSource::open_path(&cleared_archive).unwrap();
    assert_eq!(cleared_source.project_format(), Some("agsdl-project-1"));
    println!(
        "Macro launch preview restored the original hint and kept the working-folder mode local."
    );
}

#[tokio::test]
async fn recovery_reauthorizes_archive_source_and_current_policy() {
    let data = tempfile::tempdir().unwrap();
    let document = json!({
        "projectFormat":"agsdl-project-1", "contract":"agsdl-0.4.0", "id":"recovery-fixture",
        "agents":{}, "mcpServers":{"peer":{"url":"http://127.0.0.1:9/mcp"}},
        "flow":{"entry":"build","steps":{
            "build":{"type":"call","mcp":{"server":"peer","tool":"build"},"next":"ship"},
            "ship":{"type":"call","mcp":{"server":"peer","tool":"ship"}}
        }}
    });
    let (pool, version) = archive_fixture(data.path(), document).await;
    let manager = manager_for_test(data.path()).await;
    set_host_ceiling(&manager, json!("workspace")).await;
    let review = preview(&manager, &pool, data.path(), version.clone(), None).await;
    assert!(
        review.blockers.is_empty(),
        "{}",
        serde_json::to_string(&review.blockers).unwrap()
    );
    let host = HostState::new();
    let started = start::launch(
        runtime(&host, &manager, &pool, data.path()),
        request(version, review.consent_token),
    )
    .await
    .unwrap();
    let row = sqlx::query(
        "SELECT s.capture_json,s.request_json,l.blueprint_id,l.number,l.configuration_json
         FROM engine_start030_requests s JOIN architect_launch_runs l USING(system_id) WHERE s.system_id=?",
    )
    .bind(&started.capture.identity.system_start_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(recovery::authorize(&pool, &manager, data.path(), &row)
        .await
        .is_ok());
    set_host_ceiling(&manager, json!("read-only")).await;
    assert!(recovery::authorize(&pool, &manager, data.path(), &row)
        .await
        .is_err());
}

#[tokio::test]
async fn macro_server_reference() {
    // The test executable can run on a different machine from the compiler.
    let project = tempfile::tempdir().unwrap();
    fs::write(
        project.path().join("agsdl.json"),
        include_bytes!("../../tests/fixtures/macro-server/project/agsdl.json"),
    )
    .unwrap();
    let scenario: Value = serde_json::from_str(include_str!(
        "../../tests/fixtures/macro-server/scenario.json"
    ))
    .unwrap();
    let data = tempfile::tempdir().unwrap();
    let (pool, version) = import_archive_fixture(data.path(), project.path()).await;
    let manager = manager_for_test(data.path()).await;
    observe_fixture(&manager);
    let prepared = preview(&manager, &pool, data.path(), version.clone(), None).await;
    assert!(
        prepared.blockers.is_empty(),
        "{:?}",
        serde_json::to_value(&prepared.blockers).unwrap()
    );
    let host = HostState::new();
    let agent = Arc::new(ScriptedAgent {
        submission: Some(scenario["submission"].to_string()),
        ..Default::default()
    });
    agent.install(&host);
    let mut launch = request(version, prepared.consent_token);
    launch.start_message = Some(scenario["input"].to_string());
    let run = start::launch(runtime(&host, &manager, &pool, data.path()), launch)
        .await
        .unwrap();
    let id = &run.capture.identity.system_start_id;
    tokio::time::timeout(Duration::from_secs(10), agent.wait(&host, id))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(agent.starts.load(Ordering::SeqCst), 1);

    let query = api::RuntimeProjectionQuery030 {
        system_start_id: id.clone(),
        source: run.capture.source.clone(),
        snapshot_id: Some(run.capture.identity.snapshot_id.clone()),
    };
    let projection = host
        .runtime_projection(&pool, query.clone(), None)
        .await
        .unwrap();
    let other = tempfile::tempdir().unwrap();
    let other_pool = crate::db::create_pool(&other.path().join("launch.db"))
        .await
        .unwrap();
    api::interrupt_previous_runs(&other_pool).await.unwrap();
    let denied = HostState::new()
        .runtime_projection(&other_pool, query, None)
        .await
        .unwrap_err();

    // Compare committed events in revision order, excluding generated identities.
    let events: Vec<(String, String)> = sqlx::query_as(
        "SELECT kind.key, kind.value FROM engine_flow030_events AS e,
                json_each(e.event_json, '$.kind') AS kind
         WHERE e.system_id=? AND e.invocation_id=? AND e.receipt_json IS NOT NULL
         ORDER BY CAST(json_extract(e.receipt_json,'$.revision') AS INTEGER)",
    )
    .bind(id)
    .bind(&run.capture.identity.flow_invocation_id)
    .fetch_all(&pool)
    .await
    .unwrap();
    let expected = &scenario["expected"];
    let kinds: Vec<_> = events.iter().map(|(kind, _)| kind).collect();
    assert_eq!(json!(kinds), expected["events"]);
    let entry: Value = serde_json::from_str(&events[0].1).unwrap();
    let message: Value = serde_json::from_str(entry["message_json"].as_str().unwrap()).unwrap();
    assert_eq!(message["resources"]["input"]["value"], scenario["input"]);
    let work: Value = serde_json::from_str(&events[1].1).unwrap();
    let output: Value =
        serde_json::from_str(work["result"]["Completed"]["output_json"].as_str().unwrap()).unwrap();
    assert_eq!(output["results"]["report"], expected["report"]);
    assert_eq!(projection.verdict.unwrap(), expected["verdict"]);
    assert_eq!(denied.code, expected["foreignRead"]);
    remove_test_snapshot(&pool, &manager, id).await;
}

#[tokio::test]
async fn restart_releases_the_folder_only_after_physical_work_ends() {
    let data = tempfile::tempdir().unwrap();
    let (pool, key) = archive_fixture(data.path(), manifest()).await;
    let scope = start::scope_for(data.path(), &owner(&key.blueprint_id)).unwrap();
    let mut db = pool.acquire().await.unwrap();
    // A run paused before shutdown, with no terminal verdict.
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
    assert!(folder_in_use(&mut db, &scope).await.unwrap());
    let physical = "UPDATE engine_flow030_runs SET state_json=json_set(state_json,'$.activations[0].physical',?) WHERE system_id='run'";
    sqlx::query(physical)
        .bind(true)
        .execute(&mut *db)
        .await
        .unwrap();
    drop(db);
    argentic_runtime::api::interrupt_previous_runs(&pool)
        .await
        .unwrap();
    let mut db = pool.acquire().await.unwrap();
    assert!(folder_in_use(&mut db, &scope).await.unwrap());
    sqlx::query(physical)
        .bind(false)
        .execute(&mut *db)
        .await
        .unwrap();
    assert!(!folder_in_use(&mut db, &scope).await.unwrap());
    sqlx::query("INSERT INTO engine_stop_quarantine VALUES ('run','flow')")
        .execute(&mut *db)
        .await
        .unwrap();
    assert!(folder_in_use(&mut db, &scope).await.unwrap());
}
