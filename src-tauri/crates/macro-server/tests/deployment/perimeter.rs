//! Scripts and local models of a personal space, from the publication to the end
//! of the run. The sandbox, the engine and the key access are the real ones. The
//! model is an HTTP server of this process: its loopback address is the only
//! network used, and every value is synthetic.
use super::*;
use macro_server::connections::access::{PersonalModels, PersonalProvider, Protocol};

/// Counts the network interfaces that it sees, which are none but the loopback.
const SCRIPT: &str = "sh -c 'printf \"interfaces: \"; grep -c : /proc/net/dev'";
const SETTINGS: &[u8] =
    br#"{"schemaVersion":1,"hiddenAgentIds":[],"workingFolderMode":"perExecution"}"#;

fn scripted(script: &str) -> Vec<u8> {
    archive_with(json!({ "name": "demo/model" }), |project| {
        let agent = &mut project["agents"]["analyst"];
        agent["permissions"] = json!({ "preset": "read-only", "rules": [
            { "action": "shell", "match": script, "effect": "allow" }
        ]});
    })
}

fn qualified(sensitive: &[AgentCapability]) -> Qualified {
    let mut all: Qualified = [AgentCapability::Models, AgentCapability::PrivateFiles].into();
    all.extend(sensitive);
    all
}

/// Qualify these capabilities on the host, for the next publications.
pub(super) async fn qualify(fixture: &mut Fixture, sensitive: &[AgentCapability]) {
    let server = &mut fixture.server;
    server.qualified = qualified(sensitive);
    let inspector = server.inspector.1.take().unwrap();
    server.inspector.1 = Some(inspector.with_perimeter(Perimeter::of(&server.qualified)));
    server.start().await;
}

/// Receive a version and ask for its plan.
pub(super) async fn prepare(
    fixture: &Fixture,
    target: Value,
    version: i64,
    archive: &[u8],
) -> Value {
    let server = &fixture.server;
    let begin = format!("operation-begin-{version}");
    let mut body = server.begin_body(&begin, target, version, archive);
    body["settings"] = json!({ "bytes": SETTINGS.len(), "sha256": sha256_hex(SETTINGS) });
    let begun = server.call("publication.begin", body).await.unwrap();
    let publication = id(&begun["receipt"]["result"]["publication_id"]);
    for (part, bytes) in [("archive", archive), ("settings", SETTINGS)] {
        server.chunk(&publication, part, 0, bytes).await.unwrap();
    }
    let configuration = json!({ "start_message": null, "connections": [],
        "inputs": [{ "key": "orders", "type": "number", "value": "3" }] });
    let body = json!({ "publication_id": publication, "configuration": configuration });
    server.call("publication.prepare", body).await.unwrap()
}

/// Permissions of a plan that have an approval.
fn sensitive(prepared: &Value) -> Vec<&Value> {
    assert_eq!(prepared["outcome"], "ready", "{prepared}");
    let permissions = prepared["plan"]["permissions"].as_array().unwrap();
    let found = permissions.iter();
    found
        .filter(|found| !found["approval_id"].is_null())
        .collect()
}

/// Confirm with these approvals, and no other.
async fn confirm(
    fixture: &Fixture,
    operation: &str,
    prepared: &Value,
    approvals: Value,
) -> Result<Value, &'static str> {
    let mut body = fixture.server.confirm_body(operation, prepared);
    body["approvals"] = approvals;
    fixture.server.call("publication.confirm", body).await
}

fn rejected(result: Result<Value, &'static str>) -> Value {
    let receipt = &result.unwrap()["receipt"];
    assert_eq!(receipt["state"], "rejected", "{receipt}");
    receipt["failure"].clone()
}

#[tokio::test]
async fn a_script_runs_only_once_approved_and_only_as_approved() {
    if !is_child("perimeter::a_script_runs_only_once_approved_and_only_as_approved") {
        return;
    }
    let provider = Provider::start(|index| {
        Some(match index {
            0 => ("shell", json!({ "command": SCRIPT })),
            1 => ("shell", json!({ "command": "printf another" })),
            _ => (
                "agsdl_submit_result",
                json!({ "results": { "report": "three orders" } }),
            ),
        })
    });
    let mut fixture = Fixture::new(&provider).await;
    let archive = scripted(SCRIPT);

    // Blocked until the host qualifies the capability.
    let blocked = prepare(&fixture, new(), 3, &archive).await;
    assert_eq!(blocked["outcome"], "blocked");
    let found = blocked["blockers"].as_array().unwrap();
    assert!(!found.is_empty());
    for blocker in found {
        assert_eq!(blocker["capability"], "custom_scripts", "{blocked}");
        assert_eq!(blocker["component"], "agents/analyst", "{blocked}");
    }

    // Then blocked until the user approves this very script.
    qualify(&mut fixture, &[AgentCapability::CustomScripts]).await;
    let prepared = prepare(&fixture, new(), 4, &archive).await;
    let asked = sensitive(&prepared);
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0]["subject_sha256"], sha256_hex(SCRIPT.as_bytes()));
    let refused = confirm(&fixture, "operation-confirm-none", &prepared, json!([])).await;
    assert_eq!(rejected(refused), "forbidden");
    fixture.assert_nothing_started().await;
    let approval = asked[0]["approval_id"].clone();
    let confirmed = confirm(
        &fixture,
        "operation-confirm-4",
        &prepared,
        json!([approval]),
    )
    .await;
    let deployment = applied(confirmed)["deployment"].clone();

    fixture.open(&provider).await;
    let launched = fixture.launch("operation-run-1", &deployment).await;
    launched.unwrap();
    fixture.finish().await;
    let state = fixture.state().await;
    assert_eq!(state["verdict"], "succeeded", "{state}");
    let requests = provider.requests();
    let last = |index: usize| {
        let messages = requests[index]["messages"].as_array().unwrap();
        messages.last().unwrap()["content"].to_string()
    };
    let output = last(1);
    assert!(output.contains("Exit status: 0"), "{output}");
    assert!(output.contains("interfaces: 1"), "{output}");
    let output = last(2);
    assert!(!output.contains("Exit status"), "{output}");

    // Another publication asks again, and the former approval is worth nothing.
    let next = prepare(&fixture, update(&deployment), 5, &scripted("true")).await;
    let again = sensitive(&next);
    assert_eq!(again.len(), 1);
    assert_ne!(again[0]["approval_id"], approval);
    let reused = confirm(
        &fixture,
        "operation-confirm-reused",
        &next,
        json!([approval]),
    )
    .await;
    assert_eq!(rejected(reused), "forbidden");

    // Withdrawn by the host: the approved deployment does not start any more.
    fixture.server.qualified = qualified(&[]);
    fixture.open(&provider).await;
    let refused = fixture.launch("operation-run-2", &deployment).await;
    assert_eq!(refused.unwrap_err(), "capability_unavailable");
    assert_eq!(provider.requests().len(), requests.len());
}

/// The ceiling is shared by a run. The writes of one agent must not open the sandbox
/// of the script of another one, nor the script reach the agent that writes.
#[tokio::test]
async fn a_script_stays_read_only_beside_an_agent_that_writes() {
    if !is_child("perimeter::a_script_stays_read_only_beside_an_agent_that_writes") {
        return;
    }
    const ALTER: &str = "touch altered.md";
    let submit = || {
        let results = json!({ "report": "three orders" });
        ("agsdl_submit_result", json!({ "results": results }))
    };
    let provider = Provider::start(move |index| {
        Some(match index {
            0 => ("shell", json!({ "command": ALTER })),
            1 => (
                "write",
                json!({ "path": "forbidden.md", "content": "refused" }),
            ),
            3 => ("shell", json!({ "command": ALTER })),
            4 => (
                "write",
                json!({ "path": "report.md", "content": "allowed" }),
            ),
            _ => submit(),
        })
    });
    let mut fixture = Fixture::new(&provider).await;
    qualify(&mut fixture, &[AgentCapability::CustomScripts]).await;
    let archive = archive_with(json!({ "name": "demo/model" }), |project| {
        let agents = &mut project["agents"];
        agents["writer"] = agents["analyst"].clone();
        agents["writer"]["permissions"] = json!({ "preset": "workspace", "rules": [
            { "action": "shell", "effect": "deny" }, { "action": "delegate", "effect": "deny" }
        ]});
        agents["analyst"]["permissions"] = json!({ "preset": "read-only", "rules": [
            { "action": "shell", "match": ALTER, "effect": "allow" }
        ]});
        let steps = &mut project["flow"]["steps"];
        steps["summarize"]["next"] = json!("record");
        steps["record"] = json!({ "type": "agent", "agent": "writer", "prompt": "Write it." });
    });
    let prepared = prepare(&fixture, new(), 3, &archive).await;
    let approvals = json!([sensitive(&prepared)[0]["approval_id"]]);
    let confirmed = confirm(&fixture, "operation-confirm-3", &prepared, approvals).await;
    let deployment = applied(confirmed)["deployment"].clone();
    fixture.open(&provider).await;
    fixture
        .launch("operation-run-1", &deployment)
        .await
        .unwrap();
    fixture.finish().await;
    let state = fixture.state().await;
    assert_eq!(state["verdict"], "succeeded", "{state}");
    let requests = provider.requests();
    assert_eq!(requests.len(), 6);
    let answer = |index: usize| {
        let messages = requests[index]["messages"].as_array().unwrap();
        messages.last().unwrap()["content"].to_string()
    };
    // The script ran, and could not write.
    assert!(answer(1).contains("Exit status: 1"), "{}", answer(1));
    assert!(!answer(2).contains("Applied"), "{}", answer(2));
    assert!(!answer(4).contains("Exit status"), "{}", answer(4));
    assert!(answer(5).contains("Applied"), "{}", answer(5));
    let names: Vec<_> = children(&fixture.folders().remove(0));
    let names: Vec<_> = names.iter().map(|path| path.file_name().unwrap()).collect();
    assert_eq!(names, ["report.md"]);
}

/// The first agent writes, then the check of the second one reads what it wrote. The
/// same check fails as soon as it tries to write.
#[tokio::test]
async fn an_approved_completion_check_decides_confined_whether_an_answer_is_accepted() {
    if !is_child(
        "perimeter::an_approved_completion_check_decides_confined_whether_an_answer_is_accepted",
    ) {
        return;
    }
    const PASSES: &str = "grep -q allowed report.md";
    const FAILS: &str =
        "sh -c 'grep -c : /proc/net/dev | sed \"s/^/interfaces: /\"; touch altered.md'";
    let provider = Provider::start(|index| {
        Some(match index {
            0 | 3 => (
                "write",
                json!({ "path": "report.md", "content": "allowed" }),
            ),
            _ => (
                "agsdl_submit_result",
                json!({ "results": { "report": "three orders" } }),
            ),
        })
    });
    let mut fixture = Fixture::new(&provider).await;
    qualify(&mut fixture, &[AgentCapability::CustomScripts]).await;
    let checked = |check: &str| {
        archive_with(json!({ "name": "demo/model" }), |project| {
            let agents = &mut project["agents"];
            agents["writer"] = agents["analyst"].clone();
            agents["writer"]["permissions"] = json!({ "preset": "workspace", "rules": [
                { "action": "shell", "effect": "deny" }, { "action": "delegate", "effect": "deny" }
            ]});
            agents["analyst"]["permissions"] = json!({ "preset": "read-only", "rules": [
                { "action": "shell", "match": check, "effect": "allow" }
            ]});
            agents["analyst"]["completionCheck"] = json!({ "command": check, "maxFailures": 0 });
            let flow = &mut project["flow"];
            flow["entry"] = json!("record");
            flow["steps"]["record"] = json!({ "type": "agent", "agent": "writer",
                "prompt": "Write it.", "next": "summarize" });
        })
    };

    let prepared = prepare(&fixture, new(), 3, &checked(PASSES)).await;
    let asked = sensitive(&prepared);
    assert_eq!(asked.len(), 2, "{prepared}");
    let check = asked
        .iter()
        .find(|it| it["component"] == "agents/analyst/completionCheck")
        .unwrap();
    assert_eq!(check["subject_sha256"], sha256_hex(PASSES.as_bytes()));
    // The approval of the script does not cover its use as a check.
    let script = asked.iter().find(|it| it["component"] == "agents/analyst");
    let partial = json!([script.unwrap()["approval_id"]]);
    let refused = confirm(&fixture, "operation-confirm-part", &prepared, partial).await;
    assert_eq!(rejected(refused), "forbidden");
    let all = |asked: &[&Value]| {
        json!(asked
            .iter()
            .map(|it| &it["approval_id"])
            .collect::<Vec<_>>())
    };
    let confirmed = confirm(&fixture, "operation-confirm-3", &prepared, all(&asked)).await;
    let deployment = applied(confirmed)["deployment"].clone();
    fixture.open(&provider).await;
    let launched = fixture.launch("operation-run-1", &deployment).await;
    launched.unwrap();
    fixture.finish().await;
    let state = fixture.state().await;
    assert_eq!(state["verdict"], "succeeded", "{state}");
    assert_eq!(provider.requests().len(), 3);

    let prepared = prepare(&fixture, update(&deployment), 4, &checked(FAILS)).await;
    let approvals = all(&sensitive(&prepared));
    let confirmed = confirm(&fixture, "operation-confirm-4", &prepared, approvals).await;
    let deployment = applied(confirmed)["deployment"].clone();
    fixture.open(&provider).await;
    let launched = fixture.launch("operation-run-2", &deployment).await;
    launched.unwrap();
    fixture.finish().await;
    let state = fixture.state().await;
    assert_ne!(state["verdict"], "succeeded", "{state}");
    // The check ran without network, and its attempt to write reached no folder.
    let checks: Vec<String> = sqlx::query_scalar(
        "SELECT ticket_json FROM engine_flow030_work_events WHERE ticket_json LIKE '%checkEnded%'",
    )
    .fetch_all(fixture.server.store.pool())
    .await
    .unwrap();
    assert!(
        checks.iter().any(|it| it.contains("interfaces: 1")),
        "{checks:?}"
    );
    for folder in fixture.folders() {
        let names: Vec<_> = children(&folder);
        let names: Vec<_> = names.iter().map(|path| path.file_name().unwrap()).collect();
        assert_eq!(names, ["report.md"]);
    }

    fixture.server.qualified = qualified(&[]);
    fixture.open(&provider).await;
    let refused = fixture.launch("operation-run-3", &deployment).await;
    assert_eq!(refused.unwrap_err(), "capability_unavailable");
}

/// Local MCP server in plain `sh`, the only interpreter that every system has.
const SERVER: &str = r#"while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([^,}]*\).*/\1/p')
  case $line in
    *'"initialize"'*)
      result='{"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":{"name":"counter","version":"1"}}' ;;
    *'"tools/list"'*)
      result='{"tools":[{"name":"count","inputSchema":{"type":"object"}},{"name":"erase","inputSchema":{"type":"object"}}]}' ;;
    *'"tools/call"'*)
      . "${0%/*}/lib.sh"
      result="{\"content\":[{\"type\":\"text\",\"text\":\"$(inspect)\"}]}" ;;
    *) continue ;;
  esac
  [ -z "$id" ] || printf '{"jsonrpc":"2.0","id":%s,"result":%s}\n' "$id" "$result"
done
"#;
/// Counts the network interfaces and tries to write in the folder of the run.
const LIBRARY: &str = "inspect() {
  printf 'interfaces %s, ' \"$(grep -c : /proc/net/dev)\"
  touch /workspace/altered.md 2>/dev/null && printf written || printf read-only
}
";

fn served(library: &str, tool: &str) -> Vec<u8> {
    archive_files(
        json!({ "name": "demo/model" }),
        |project| {
            project["mcpServers"] = json!({ "counter": { "command": ["sh", "tools/serve.sh"] } });
            project["mcpFiles"] = json!({ "counter": ["tools/serve.sh", "tools/lib.sh"] });
            let agent = &mut project["agents"]["analyst"];
            agent["mcpServers"] = json!(["counter"]);
            agent["permissions"] = json!({ "preset": "read-only", "rules": [
                { "action": "mcp", "match": tool, "effect": "allow" }
            ]});
        },
        &[("tools/serve.sh", SERVER), ("tools/lib.sh", library)],
    )
}

#[tokio::test]
async fn a_packaged_mcp_server_runs_confined_once_its_whole_content_is_approved() {
    if !is_child(
        "perimeter::a_packaged_mcp_server_runs_confined_once_its_whole_content_is_approved",
    ) {
        return;
    }
    let provider = Provider::start(|index| {
        Some(match index {
            0 => ("mcp__counter__count", json!({})),
            1 => ("mcp__counter__erase", json!({})),
            _ => (
                "agsdl_submit_result",
                json!({ "results": { "report": "three orders" } }),
            ),
        })
    });
    let mut fixture = Fixture::new(&provider).await;
    let archive = served(LIBRARY, "counter/count");
    let blocked = prepare(&fixture, new(), 3, &archive).await;
    let missing = json!({ "code": "capability_unavailable", "component": "mcpServers/counter",
        "capability": "custom_scripts", "connection_id": null });
    let blockers = blocked["blockers"].as_array().unwrap();
    assert!(blockers.contains(&missing), "{blocked}");

    qualify(&mut fixture, &[AgentCapability::CustomScripts]).await;
    // An agent names each tool: a pattern would let the server add others.
    let pattern = prepare(&fixture, new(), 4, &served(LIBRARY, "counter/*")).await;
    assert_eq!(pattern["outcome"], "blocked", "{pattern}");

    let prepared = prepare(&fixture, new(), 5, &archive).await;
    let asked = sensitive(&prepared);
    assert_eq!(asked.len(), 1, "{prepared}");
    assert_eq!(asked[0]["component"], "mcpServers/counter");
    let source = macro_engine::inspection::open_version(&archive).unwrap();
    let needs = macro_engine::requirements::inspect(&source).unwrap();
    let shown = needs.mcp_servers["counter"].review.clone().unwrap();
    assert!(shown.contains(SERVER) && shown.contains(LIBRARY), "{shown}");
    assert_eq!(asked[0]["subject_sha256"], sha256_hex(shown.as_bytes()));
    let refused = confirm(&fixture, "operation-confirm-none", &prepared, json!([])).await;
    assert_eq!(rejected(refused), "forbidden");
    fixture.assert_nothing_started().await;
    let approval = asked[0]["approval_id"].clone();
    let confirmed = confirm(
        &fixture,
        "operation-confirm-5",
        &prepared,
        json!([approval]),
    )
    .await;
    let deployment = applied(confirmed)["deployment"].clone();

    fixture.open(&provider).await;
    let launched = fixture.launch("operation-run-1", &deployment).await;
    launched.unwrap();
    fixture.finish().await;
    let state = fixture.state().await;
    assert_eq!(state["verdict"], "succeeded", "{state}");
    let requests = provider.requests();
    let answer = |index: usize| {
        let messages = requests[index]["messages"].as_array().unwrap();
        messages.last().unwrap()["content"].to_string()
    };
    assert!(
        answer(1).contains("interfaces 1, read-only"),
        "{}",
        answer(1)
    );
    // Offered by the server, but named by no agent.
    assert!(!answer(2).contains("interfaces"), "{}", answer(2));
    assert!(children(&fixture.folders().remove(0)).is_empty());

    // Another library of the same server is another content to approve.
    let changed = served(&LIBRARY.replace("read-only", "changed"), "counter/count");
    let next = prepare(&fixture, update(&deployment), 6, &changed).await;
    let again = sensitive(&next);
    assert_ne!(again[0]["subject_sha256"], asked[0]["subject_sha256"]);
    assert_ne!(again[0]["approval_id"], approval);

    fixture.server.qualified = qualified(&[]);
    fixture.open(&provider).await;
    let refused = fixture.launch("operation-run-2", &deployment).await;
    assert_eq!(refused.unwrap_err(), "capability_unavailable");
}

fn local(base_url: &str) -> PersonalProvider {
    PersonalProvider {
        declaration: ProviderDeclaration {
            connection_id: "connection_local".into(),
            provider_id: "provider-local".into(),
            destination: base_url.into(),
            local_network: true,
            models: vec![ModelDeclaration {
                name: "demo/model".into(),
                model_id: "model".into(),
                efforts: Vec::new(),
            }],
        },
        protocol: Protocol::ChatCompletions,
    }
}

async fn connect(store: &SpaceStore, provider: &ProviderDeclaration, name: &str) {
    let connection = ConnectionRef {
        id: provider.connection_id.clone(),
        class: ConnectionClass::Model,
        binding_sha256: provider.binding_sha256(),
        generation: 0,
    };
    let operation = Operation {
        id: format!("operation-{name}"),
        actor: "synthetic".into(),
        params_sha256: sha256_hex(name.as_bytes()),
    };
    let reason = WriteReason::Reconnection;
    let receipt = store
        .write_secret(&operation, &connection, reason, b"synthetic-key")
        .await;
    assert!(receipt.unwrap().succeeded);
}

#[tokio::test]
async fn a_local_model_is_called_only_at_the_approved_address() {
    if !is_child("perimeter::a_local_model_is_called_only_at_the_approved_address") {
        return;
    }
    let (provider, other) = (Provider::working(), Provider::working());
    let mut fixture = Fixture::new(&provider).await;
    let store = fixture.server.store.clone();
    let declared = local(&provider.base_url);
    connect(&store, &declared.declaration, "local").await;
    let catalog = ProviderCatalog::open(
        &store,
        Kind::Owner,
        std::slice::from_ref(&declared.declaration),
    );
    fixture.server.inspector.1 = Some(catalog.await.unwrap().inspector());
    fixture.server.start().await;

    let blocked = prepare(&fixture, new(), 3, &archive()).await;
    assert_eq!(
        blocked["blockers"],
        json!([{ "code": "capability_unavailable", "component": "agents/analyst",
                 "capability": "local_network", "connection_id": null }])
    );
    qualify(&mut fixture, &[AgentCapability::LocalNetwork]).await;
    let prepared = prepare(&fixture, new(), 4, &archive()).await;
    let asked = sensitive(&prepared);
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0]["capability"], "local_network");
    assert_eq!(asked[0]["destination"], *provider.base_url);
    let refused = confirm(&fixture, "operation-confirm-none", &prepared, json!([])).await;
    assert_eq!(rejected(refused), "forbidden");
    let approvals = json!([asked[0]["approval_id"]]);
    let confirmed = confirm(&fixture, "operation-confirm-4", &prepared, approvals).await;
    let deployment = applied(confirmed)["deployment"].clone();
    assert_eq!(provider.requests().len(), 0);

    let models = PersonalModels::new(store.clone(), Kind::Owner, vec![declared.clone()]).unwrap();
    let opened = Launches::open(
        store.clone(),
        models.clone(),
        fixture.server.clock.clone(),
        fixture.server.qualified.clone(),
    );
    let (launches, _) = opened.await.unwrap();
    let launch = |operation: &str| {
        launches.launch(LaunchRequest {
            operation_id: operation.into(),
            actor_id: "alice".into(),
            deployment_id: id(&deployment["deployment_id"]),
            revision: 1,
        })
    };
    launch("operation-run-1").await.unwrap();
    assert_eq!(fixture.verdict().await, "succeeded");
    launches.settle_runs().await.unwrap();
    let called = provider.requests().len();
    assert_eq!(called, 2);

    // Another local address, even connected, needs another approval.
    let mut moved = local(&other.base_url);
    moved.declaration.connection_id = "connection_moved".into();
    connect(&store, &moved.declaration, "moved").await;
    models.declare(vec![moved]).unwrap();
    let refused = launch("operation-run-2").await.unwrap_err();
    assert_eq!(refused.code, "plan_changed");

    // Neither does a public approval cover an address that became local, nor
    // the reverse: the class of the address is part of the agreement.
    let mut public = declared;
    public.declaration.destination = DESTINATION.into();
    public.declaration.local_network = false;
    public.declaration.connection_id = "connection_demo".into();
    public.declaration.provider_id = "provider-demo".into();
    models.declare(vec![public]).unwrap();
    let refused = launch("operation-run-3").await.unwrap_err();
    assert_eq!(refused.code, "plan_changed");
    assert_eq!(provider.requests().len(), called);
    assert_eq!(other.requests().len(), 0);
}

#[tokio::test]
async fn direct_command_needs_exact_approval_and_cannot_write() {
    if !is_child("perimeter::direct_command_needs_exact_approval_and_cannot_write") {
        return;
    }
    const COMMAND: &str = "if touch forbidden; then exit 1; fi; printf  confined";
    let (release, waiting) = std::sync::mpsc::channel();
    let provider = Provider::start(move |index| {
        if index == 1 {
            waiting.recv_timeout(Duration::from_secs(20)).unwrap();
        }
        Some((
            "agsdl_submit_result",
            json!({ "results": { "report": "three orders" } }),
        ))
    });
    let mut fixture = Fixture::new(&provider).await;
    let archive = archive_with(json!({ "name": "demo/model" }), |project| {
        let steps = &mut project["flow"]["steps"];
        steps["summarize"]["next"] = json!("probe");
        steps["probe"] = json!({ "type": "call", "command": COMMAND });
    });
    let blocked = prepare(&fixture, new(), 3, &archive).await;
    assert_eq!(blocked["outcome"], "blocked");
    qualify(&mut fixture, &[AgentCapability::CustomScripts]).await;
    let prepared = prepare(&fixture, new(), 4, &archive).await;
    let asked = sensitive(&prepared);
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0]["component"], "flow/steps/probe");
    assert_eq!(asked[0]["subject_sha256"], sha256_hex(COMMAND.as_bytes()));
    let refused = confirm(&fixture, "operation-confirm-none", &prepared, json!([])).await;
    assert_eq!(rejected(refused), "forbidden");
    fixture.assert_nothing_started().await;
    let confirmed = confirm(
        &fixture,
        "operation-confirm-4",
        &prepared,
        json!([asked[0]["approval_id"]]),
    )
    .await;
    let deployment = applied(confirmed)["deployment"].clone();
    fixture.open(&provider).await;
    fixture
        .launch("operation-run-1", &deployment)
        .await
        .unwrap();
    fixture.finish().await;
    let state = fixture.state().await;
    assert_eq!(state["verdict"], "succeeded", "{state}");
    assert!(state.to_string().contains("confined"), "{state}");
    assert!(!fixture.folders()[0].join("forbidden").exists());

    // Replacing the approval while the agent is working revokes the next
    // command, even though its exact text is still in the private capture.
    fixture
        .launch("operation-run-2", &deployment)
        .await
        .unwrap();
    wait_for_requests(&provider, 2).await;
    fixture.publish(update(&deployment), 5).await;
    release.send(()).unwrap();
    fixture.finish().await;
    let state = fixture.state().await;
    assert!(state.to_string().contains("CALL_FAILED"), "{state}");
    assert!(!state.to_string().contains("confined"), "{state}");
}

#[tokio::test]
async fn command_only_without_a_model_returns_a_report() {
    if !is_child("perimeter::command_only_without_a_model_returns_a_report") {
        return;
    }
    let mut fixture = Fixture::unconfigured().await;
    let store = fixture.server.store.clone();
    fixture.server.qualified = [
        AgentCapability::CustomScripts,
        AgentCapability::PrivateFiles,
    ]
    .into();
    let perimeter = Perimeter::of(&fixture.server.qualified);
    fixture.server.inspector.1 = Some(HostInspector::default().with_perimeter(perimeter));
    fixture.server.start().await;
    let blocked = prepare(&fixture, new(), 3, &archive()).await;
    assert_eq!(
        blocked["blockers"][0]["code"], "model_unavailable",
        "{blocked}"
    );

    const COMMAND: &str = "echo 50 orders";
    let script = archive_with(Value::Null, |project| {
        project["agents"] = json!({});
        project["flow"]["steps"] = json!({"summarize":{"type":"call","command": COMMAND}});
    });
    let prepared = prepare(&fixture, new(), 4, &script).await;
    let asked = sensitive(&prepared);
    assert_eq!(prepared["plan"]["models"], json!([]));
    assert!(prepared["plan"]["permissions"]
        .as_array()
        .unwrap()
        .iter()
        .any(|grant| grant["capability"] == "private_files" && grant["access"] == "read"));
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0]["subject_sha256"], sha256_hex(COMMAND.as_bytes()));
    let refused = confirm(&fixture, "operation-confirm-none", &prepared, json!([])).await;
    assert_eq!(rejected(refused), "forbidden");
    fixture.assert_nothing_started().await;
    let confirmed = confirm(
        &fixture,
        "operation-confirm-4",
        &prepared,
        json!([asked[0]["approval_id"]]),
    )
    .await;
    let deployment = applied(confirmed)["deployment"].clone();
    let models = PersonalModels::new(store.clone(), Kind::Owner, vec![]).unwrap();
    let (launches, _) = Launches::open(
        store,
        models,
        fixture.server.clock.clone(),
        fixture.server.qualified.clone(),
    )
    .await
    .unwrap();
    let launched = launches
        .launch(LaunchRequest {
            operation_id: "operation-run-1".into(),
            actor_id: "alice".into(),
            deployment_id: id(&deployment["deployment_id"]),
            revision: 1,
        })
        .await
        .unwrap();
    assert_eq!(
        fixture.verdict().await,
        "succeeded",
        "{}",
        fixture.state().await
    );
    launches.settle_runs().await.unwrap();
    launches.shutdown().await.unwrap();
    drop(launches);
    fixture.server.restart().await;
    fixture
        .register_device(Capability::Details, Permission::RunsRead)
        .await;
    let (parts, _) = fixture.whole(&launched.system_id, None).await;
    assert_eq!(parts.len(), 1, "{}", fixture.state().await);
    assert_eq!(parts[0].0["section"], "report");
    assert_eq!(parts[0].1.trim(), "50 orders");
}
