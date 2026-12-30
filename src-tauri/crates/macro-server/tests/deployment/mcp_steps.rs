//! Steps of a published version that call a declared service without any agent.
use super::*;

const WITHDRAW: &str = "UPDATE app_settings
     SET value_json = json_set(value_json, '$.read-tools', json('[]'))
     WHERE key LIKE 'macro-server:personal-mcp:%'";
const RESTORE: &str = "UPDATE app_settings
     SET value_json = json_set(value_json, '$.read-tools', json('[\"read-orders\"]'))
     WHERE key LIKE 'macro-server:personal-mcp:%'";
const REVOKE: &str = "UPDATE server_connections SET state = 'revoked' WHERE class = 'mcp'";
const REACTIVATE: &str = "UPDATE server_connections SET state = 'active' WHERE class = 'mcp'";

/// Report without input, in a version that names the service but gives it to no agent.
fn stepped(service: &Service, edit: impl FnOnce(&mut Value)) -> Vec<u8> {
    report::archive_with(json!({ "name": "demo/model" }), |project| {
        project["mcpServers"] = json!({ "orders": { "url": service.destination } });
        project["secrets"] = json!({ "file": "secrets.json" });
        project["flow"].as_object_mut().unwrap().remove("input");
        edit(project);
    })
}

/// The first step gives what it read to the agent.
fn fetched(service: &Service) -> Vec<u8> {
    stepped(service, |project| {
        project["flow"]["entry"] = json!("fetch");
        project["flow"]["steps"]["fetch"] = json!({
            "type": "call", "mcp": { "server": "orders", "tool": "read-orders" },
            "arguments": { "day": { "value": "monday" } },
            "next": { "step": "summarize", "message": { "prompt": "Report the orders.",
                "resources": { "orders": { "from": ["data"] } } } },
        });
    })
}

fn submit() -> (&'static str, Value) {
    (
        "agsdl_submit_result",
        json!({ "results": { "report": "done" } }),
    )
}

fn answers(provider: &Provider) -> Vec<String> {
    let requests = provider.requests().into_iter();
    let last = |request: Value| {
        let messages = request["messages"].as_array().unwrap();
        messages.last().unwrap()["content"].to_string()
    };
    requests.map(last).collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_step_reads_a_service_for_an_agent_that_stays_read_only() {
    if !is_child("mcp::steps::a_step_reads_a_service_for_an_agent_that_stays_read_only") {
        return;
    }
    let provider = Provider::start(|index| {
        Some(match index % 3 {
            0 => (READ, json!({})),
            1 => (
                "write",
                json!({ "path": "forbidden.md", "content": "refused" }),
            ),
            _ => submit(),
        })
    });
    let (mut fixture, service) = Fixture::with_service(&provider).await;
    let deployment = fixture.publish_connected(fetched(&service)).await;
    let plan = fixture.plan().await;
    let shown: Vec<_> = plan["permissions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|it| {
            json!([
                it["component"],
                it["capability"],
                it["access"],
                it["destination"]
            ])
        })
        .collect();
    assert_eq!(
        shown.len(),
        3,
        "nothing beyond the model, the reads and the step: {plan}"
    );
    assert!(
        shown.contains(&json!([
            "flow/steps/fetch",
            "remote_mcp",
            "call",
            service.destination
        ])),
        "{plan}"
    );
    assert!(
        shown.contains(&json!(["agents/analyst", "private_files", "read", null])),
        "{plan}"
    );
    assert!(service.received().is_empty());

    let launched = fixture.launch("operation-run-1", &deployment).await;
    launched.unwrap();
    fixture.finish().await;
    let state = fixture.state().await;
    assert_eq!(state["verdict"], "succeeded", "{state}");
    assert_eq!(service.tools(), ["read-orders"]);
    let received = service.received();
    let call = received.iter().find(|it| it.called == "tools/call");
    assert_eq!(
        call.unwrap().message["params"]["arguments"],
        json!({ "day": "monday" })
    );
    assert!(received
        .iter()
        .all(|request| request.authorization.as_deref() == Some("Bearer first-secret")));

    // The agent got the text, and neither the tool nor a right to write.
    let requests = provider.requests();
    assert!(requests[0]["messages"].to_string().contains("orders: 42"));
    let tools = requests[0]["tools"].to_string();
    for hidden in ["mcp__", "orders", "\"write\"", "\"shell\"", "\"bash\""] {
        assert!(!tools.contains(hidden), "{tools}");
    }
    assert!(!json!(requests).to_string().contains("first-secret"));
    for refused in &answers(&provider)[1..] {
        assert!(!refused.contains("Applied") && !refused.contains("orders: 42"));
    }
    assert!(children(&fixture.folders().remove(0)).is_empty());

    // Every refusal of a departure comes before any request to the service.
    let (sent, asked) = (received.len(), requests.len());
    let database = Database(fixture.server.root.join("data/macro.db"));
    for (change, undo, before, during) in [
        (WITHDRAW, RESTORE, "capability_forbidden", "plan_changed"),
        (REVOKE, REACTIVATE, REAUTH, REAUTH),
    ] {
        // After the version was read, then before the next attempt.
        let changed = database.clone();
        // The verdict can precede the engine's last journal writes. Let
        // Tokio finish them while the synchronous hook waits for SQLite.
        *fixture.prepared.lock().unwrap() = Some(Box::new(move || {
            tokio::task::block_in_place(|| changed.change(change));
        }));
        for code in [during, before] {
            let refused = fixture.launch("operation-run-2", &deployment).await;
            assert_eq!(refused.unwrap_err(), code);
        }
        tokio::task::block_in_place(|| database.change(undo));
    }
    fixture.server.qualified.remove(&AgentCapability::RemoteMcp);
    fixture.open(&provider).await;
    let refused = fixture.launch("operation-run-2", &deployment).await;
    assert_eq!(refused.unwrap_err(), "capability_unavailable");
    fixture.server.qualified.insert(AgentCapability::RemoteMcp);
    fixture.open(&provider).await;
    let guest = open_policy().replace("\"owner\"", "\"guest\"");
    fixture.installation.write_policy(A, &guest);
    let refused = fixture.launch("operation-run-2", &deployment).await;
    assert_eq!(refused.unwrap_err(), "provider_forbidden");
    fixture.installation.write_policy(A, &open_policy());
    assert_eq!(fixture.server.count("server_runs").await, 1);
    assert_eq!(service.received().len(), sent);
    assert_eq!(provider.requests().len(), asked);

    // No refusal used the operation.
    let launched = fixture.launch("operation-run-2", &deployment).await;
    launched.unwrap();
    fixture.finish().await;
    assert_eq!(service.tools().len(), 2);
}

/// One plan: two steps, an agent that only reads and another one that writes. The
/// ceiling is shared, yet each part keeps its own rights.
#[tokio::test]
async fn steps_and_agents_of_one_plan_keep_their_own_rights() {
    if !is_child("mcp::steps::steps_and_agents_of_one_plan_keep_their_own_rights") {
        return;
    }
    let write = |path: &str| ("write", json!({ "path": path, "content": "42" }));
    let provider = Provider::start(move |index| {
        Some(match index {
            // The reader, then the writer.
            0 => write("forbidden.md"),
            2 => (READ, json!({})),
            3 => ("shell", json!({ "command": "touch altered.md" })),
            4 => write("report.md"),
            _ => submit(),
        })
    });
    let (fixture, service) = Fixture::with_service(&provider).await;
    let archive = stepped(&service, |project| {
        let agents = &mut project["agents"];
        agents["writer"] = agents["analyst"].clone();
        agents["writer"]["permissions"] = json!({ "preset": "workspace", "rules": [
            { "action": "shell", "effect": "deny" }, { "action": "delegate", "effect": "deny" }
        ]});
        let call = |next: Value| {
            let mut step = json!({ "type": "call",
                "mcp": { "server": "orders", "tool": "read-orders" } });
            if !next.is_null() {
                step["next"] = next;
            }
            step
        };
        project["flow"]["entry"] = json!("before");
        let steps = &mut project["flow"]["steps"];
        steps["before"] = call(json!("summarize"));
        steps["summarize"]["next"] = json!("record");
        steps["record"] = json!({ "type": "agent", "agent": "writer", "prompt": "Write it.",
            "next": "after" });
        steps["after"] = call(Value::Null);
    });
    let deployment = fixture.publish_connected(archive).await;
    let launched = fixture.launch("operation-run-1", &deployment).await;
    launched.unwrap();
    fixture.finish().await;
    let state = fixture.state().await;
    assert_eq!(state["verdict"], "succeeded", "{state}");
    // Both calls come from the steps: no agent was given the service.
    assert_eq!(service.tools(), ["read-orders", "read-orders"]);
    let requests = provider.requests();
    assert_eq!(requests.len(), 6);
    for request in &requests {
        let tools = request["tools"].to_string();
        assert!(!tools.contains("mcp__") && !tools.contains("\"shell\""));
    }
    let answers = answers(&provider);
    for refused in [1, 3, 4] {
        let text = &answers[refused];
        assert!(!text.contains("Applied") && !text.contains("orders: 42"));
    }
    assert!(answers[5].contains("Applied"), "{}", answers[5]);
    let names = children(&fixture.folders().remove(0));
    let names: Vec<_> = names.iter().map(|path| path.file_name().unwrap()).collect();
    assert_eq!(names, ["report.md"]);
}

/// The agent works first. Meanwhile the owner narrows the declaration, or disconnects
/// the service.
#[tokio::test]
async fn a_step_sends_nothing_once_its_tool_is_withdrawn() {
    if !is_child("mcp::steps::a_step_sends_nothing_once_its_tool_is_withdrawn") {
        return;
    }
    const CHANGES: [&str; 3] = ["SELECT 1", WITHDRAW, REVOKE];
    let database: Arc<Mutex<Option<Database>>> = Arc::default();
    let changed = database.clone();
    let provider = Provider::start(move |index| {
        let database = changed.lock().unwrap().clone().unwrap();
        database.change(CHANGES[index]);
        Some(submit())
    });
    let (fixture, service) = Fixture::with_service(&provider).await;
    *database.lock().unwrap() = Some(Database(fixture.server.root.join("data/macro.db")));
    let archive = stepped(&service, |project| {
        let steps = &mut project["flow"]["steps"];
        steps["summarize"]["next"] = json!("check");
        steps["check"] = json!({ "type": "call",
            "mcp": { "server": "orders", "tool": "read-orders" } });
    });
    let deployment = fixture.publish_connected(archive).await;
    let mut sent = 0;
    for run in 0..CHANGES.len() {
        let operation = format!("operation-run-{run}");
        fixture.launch(&operation, &deployment).await.unwrap();
        fixture.finish().await;
        let state = fixture.state().await;
        assert_eq!(state["verdict"] == "succeeded", run == 0, "{run}: {state}");
        // The outcome that an `onError` of the step would follow.
        assert_eq!(state.to_string().contains("CALL_FAILED"), run > 0);
        if run == 0 {
            sent = service.received().len();
        }
        // Not even a session was opened for the other runs.
        assert_eq!(service.received().len(), sent, "{run}");
        assert_eq!(service.tools(), ["read-orders"], "{run}");
        fixture.server.execute(RESTORE).await;
    }
    assert_eq!(provider.requests().len(), CHANGES.len());
}

/// A question of the service reaches the owner, as for the tool of an agent.
#[tokio::test]
async fn a_question_during_a_step_reaches_the_owner() {
    if !is_child("mcp::steps::a_question_during_a_step_reaches_the_owner") {
        return;
    }
    let provider = Provider::start(|_| Some(submit()));
    let (mut fixture, service) = Fixture::with_service(&provider).await;
    let archive = stepped(&service, |project| {
        project["flow"]["entry"] = json!("ask");
        // The synthetic service then answers with an error, which has its own route.
        project["flow"]["steps"]["ask"] = json!({ "type": "call",
            "mcp": { "server": "orders", "tool": "ask-day" },
            "next": "summarize", "onError": "summarize" });
    });
    let deployment = fixture.publish_connected(archive).await;
    fixture
        .register_device(Capability::Inventory, Permission::RunsRead)
        .await;
    fixture.server.capabilities.insert(Capability::Decisions);
    fixture
        .allow(&[
            Permission::ServerRead,
            Permission::RunsRead,
            Permission::DecisionsRespond,
        ])
        .await;
    let run = fixture.launch("operation-run-1", &deployment).await;
    let run = run.unwrap();
    let request = fixture.asked(&run.system_id).await;
    assert_eq!(request["kind"], "question");
    let asked = control::Asked {
        run: run.system_id,
        thread: id(&request["thread_id"]),
        request: id(&request["request_id"]),
    };
    let answer = json!({ "kind": "text", "text": "Lundi" });
    let message = fixture.reply("question.answer", "operation-answer", &asked, answer);
    let receipt = fixture.settled("question.answer", &message).await;
    assert_eq!(receipt["state"], "applied", "{receipt}");
    fixture.finish().await;
    assert_eq!(service.tools(), ["ask-day"]);
    let received = service.received().into_iter();
    let answers: Vec<_> = received
        .filter(|request| request.message["id"] == "question-day")
        .map(|request| request.message["result"].clone())
        .collect();
    assert_eq!(
        answers,
        [json!({ "action": "accept", "content": { "day": "Lundi" } })]
    );
}

#[tokio::test]
async fn a_command_and_a_remote_step_keep_separate_permissions() {
    if !is_child("mcp::steps::a_command_and_a_remote_step_keep_separate_permissions") {
        return;
    }
    let provider = Provider::start(|_| Some(submit()));
    let (mut fixture, service) = Fixture::with_service(&provider).await;
    perimeter::qualify(
        &mut fixture,
        &[AgentCapability::CustomScripts, AgentCapability::RemoteMcp],
    )
    .await;
    let archive = stepped(&service, |project| {
        project["flow"]["entry"] = json!("fetch");
        let steps = &mut project["flow"]["steps"];
        steps["fetch"] = json!({
            "type": "call", "mcp": { "server": "orders", "tool": "read-orders" },
            "next": { "step": "summarize", "message": { "prompt": "Report the orders.",
                "resources": { "orders": { "from": ["data"] } } } }
        });
        steps["summarize"]["next"] = json!("probe");
        steps["probe"] = json!({ "type": "call", "command": "if touch forbidden; then exit 1; fi; printf confined" });
    });
    let config = json!({ "start_message": null, "inputs": [],
        "connections": [{ "component": COMPONENT, "connection_id": CONNECTION }] });
    let prepared = fixture
        .prepare_configured(new(), 3, archive, SETTINGS, config)
        .await;
    let permissions = prepared["plan"]["permissions"].as_array().unwrap();
    let command = permissions
        .iter()
        .find(|p| p["component"] == "flow/steps/probe")
        .unwrap();
    assert!(command["approval_id"].is_string());
    let mut body = fixture
        .server
        .confirm_body("operation-confirm-3", &prepared);
    body["approvals"] = json!([command["approval_id"]]);
    let confirmed = fixture.server.call("publication.confirm", body).await;
    let deployment = applied(confirmed)["deployment"].clone();
    fixture.open(&provider).await;
    fixture
        .launch("operation-run-1", &deployment)
        .await
        .unwrap();
    fixture.finish().await;
    let state = fixture.state().await;
    assert_eq!(state["verdict"], "succeeded", "{state}");
    assert!(state.to_string().contains("confined"));
    assert_eq!(service.tools(), ["read-orders"]);
    let requests = provider.requests();
    assert!(requests[0]["messages"].to_string().contains("orders: 42"));
    let tools = requests[0]["tools"].to_string();
    assert!(!tools.contains("mcp__") && !tools.contains("\"shell\""));
    assert!(!fixture.folders()[0].join("forbidden").exists());
}
