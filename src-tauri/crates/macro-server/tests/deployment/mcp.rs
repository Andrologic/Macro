//! Personal MCP servers used by the real launches, engine, vault and transport of
//! Argentic. Only the model provider and the MCP service are synthetic.
use super::*;
use macro_server::connections::mcp::{McpCatalog, McpServer, Protocol, SecretDelivery};

#[path = "../support/mcp.rs"]
mod service;
#[path = "mcp_steps.rs"]
mod steps;
use service::Service;

const CONNECTION: &str = "connection-orders";
const COMPONENT: &str = "mcpServers/orders";
const SETTINGS: &[u8] =
    br#"{"schemaVersion":1,"startMessageRequired":false,"hiddenAgentIds":[],"workingFolderMode":"perExecution"}"#;
const READ: &str = "mcp__orders__read-orders";
const REAUTH: &str = "CONNECTION_REAUTH_REQUIRED";

fn declared(service: &Service) -> McpServer {
    McpServer {
        connection_id: CONNECTION.into(),
        origin: McpServer::origin_of(&source(3)).unwrap(),
        server: "orders".into(),
        secret_name: "ORDERS_TOKEN".into(),
        delivery: SecretDelivery::Bearer,
        destination: service.destination.clone(),
        protocol: Protocol::Auto,
        read_tools: vec!["read-orders".into(), "ask-day".into()],
    }
}

/// Report whose agent may use these tools of the service.
fn version(service: &Service, rules: &[(&str, &str)]) -> Vec<u8> {
    let rules: Vec<_> = rules
        .iter()
        .map(|(tool, effect)| {
            json!({ "action": "mcp", "match": format!("orders/{tool}"), "effect": effect })
        })
        .collect();
    report::connected(&service.destination, json!(rules))
}

/// Model that calls `tool`, then submits its report.
fn calling(tool: &'static str) -> Provider {
    Provider::start(move |index| {
        Some(if index % 2 == 0 {
            (tool, json!({}))
        } else {
            (
                "agsdl_submit_result",
                json!({ "results": { "report": "done" } }),
            )
        })
    })
}

impl Fixture {
    async fn with_service(provider: &Provider) -> (Self, Service) {
        let mut fixture = Self::new(provider).await;
        let authority = fixture.installation.path("authority.pem");
        let service = Service::start(&authority);
        // Read by the TLS library of Argentic, like the authorities of the system.
        std::env::set_var("SSL_CERT_FILE", &authority);
        fixture.connect(&service, 0, "first-secret").await;
        let server = declared(&service);
        server
            .save(&fixture.server.store, Kind::Owner)
            .await
            .unwrap();
        fixture.server.qualified.insert(AgentCapability::RemoteMcp);
        fixture.offer().await;
        fixture.open(provider).await;
        (fixture, service)
    }

    /// Give the inspector of publications the current declarations.
    async fn offer(&mut self) {
        let store = &self.server.store;
        let servers = McpCatalog::open(store, Kind::Owner).await.unwrap();
        let inspector = self.server.inspector.1.take().unwrap();
        self.server.inspector.1 = Some(inspector.with_mcp_servers(servers));
        self.server.start().await;
    }

    async fn connect(&self, service: &Service, generation: i64, secret: &str) {
        let connection = ConnectionRef {
            id: CONNECTION.into(),
            class: ConnectionClass::Mcp,
            binding_sha256: declared(service).binding_sha256(),
            generation,
        };
        let operation = Operation {
            id: format!("operation-orders-{generation}"),
            actor: "synthetic".into(),
            params_sha256: sha256_hex(b"orders"),
        };
        let reason = WriteReason::Reconnection;
        let store = &self.server.store;
        let written = store.write_secret(&operation, &connection, reason, secret.as_bytes());
        assert!(written.await.unwrap().succeeded);
    }

    async fn publish_connected(&self, archive: Vec<u8>) -> Value {
        let configuration = json!({ "start_message": null, "inputs": [],
            "connections": [{ "component": COMPONENT, "connection_id": CONNECTION }] });
        self.publish_configured(new(), 3, archive, SETTINGS, configuration)
            .await
    }

    async fn plan(&self) -> Value {
        let raw: String = sqlx::query_scalar(
            "SELECT configuration_json FROM server_deployment_revisions ORDER BY revision DESC",
        )
        .fetch_one(self.server.store.pool())
        .await
        .unwrap();
        serde_json::from_str::<Value>(&raw).unwrap()["plan"].clone()
    }
}

#[tokio::test]
async fn a_run_reads_with_the_current_secret_and_never_writes() {
    if !is_child("mcp::a_run_reads_with_the_current_secret_and_never_writes") {
        return;
    }
    let provider = Provider::start(|index| {
        Some(match index % 3 {
            0 => (READ, json!({})),
            // Offered by the service, but neither declared nor named.
            1 => ("mcp__orders__cancel-order", json!({ "id": 1 })),
            _ => (
                "agsdl_submit_result",
                json!({ "results": { "report": "done" } }),
            ),
        })
    });
    let (fixture, service) = Fixture::with_service(&provider).await;
    let deployment = fixture
        .publish_connected(version(&service, &[("read-orders", "allow")]))
        .await;
    let plan = fixture.plan().await;
    assert_eq!(
        plan["connections"],
        json!([{ "component": COMPONENT, "connection_id": CONNECTION, "generation": 1,
                 "destination": service.destination, "secret_names": ["ORDERS_TOKEN"] }])
    );
    let granted = plan["permissions"].as_array().unwrap().iter();
    let granted: Vec<_> = granted
        .filter(|it| it["capability"] == "remote_mcp")
        .collect();
    assert_eq!(
        granted,
        [
            &json!({ "component": "agents/analyst", "capability": "remote_mcp", "access": "call",
                  "destination": service.destination, "subject_sha256": null,
                  "approval_id": null })
        ]
    );
    // Neither the publication nor its confirmation contacts the service.
    assert!(service.received().is_empty());

    fixture
        .launch("operation-run-1", &deployment)
        .await
        .unwrap();
    assert_eq!(fixture.verdict().await, "succeeded");
    fixture.finish().await;
    assert_eq!(service.tools(), ["read-orders"]);
    let requests = provider.requests();
    let tools = requests[0]["tools"].to_string();
    assert!(tools.contains(READ), "{tools}");
    for hidden in [
        "cancel-order",
        "ask-day",
        "\"write\"",
        "\"shell\"",
        "\"bash\"",
    ] {
        assert!(!tools.contains(hidden), "{tools}");
    }
    assert!(requests[1]["messages"]
        .to_string()
        .contains("fresh orders: 42"));
    let bearer = |request: &service::Received| request.authorization.clone();
    assert!(service
        .received()
        .iter()
        .all(|request| bearer(request).as_deref() == Some("Bearer first-secret")));

    // A rotation keeps the approved deployment, and applies to the next session.
    fixture.connect(&service, 1, "second-secret").await;
    let before = service.received().len();
    fixture
        .launch("operation-run-2", &deployment)
        .await
        .unwrap();
    assert_eq!(fixture.verdict().await, "succeeded");
    fixture.finish().await;
    assert_eq!(service.tools(), ["read-orders", "read-orders"]);
    assert!(service.received()[before..]
        .iter()
        .all(|request| bearer(request).as_deref() == Some("Bearer second-secret")));

    // A deadline reads fresh data with the same access, without any device.
    let due = START + HOUR;
    fixture
        .schedule("operation-daily", &deployment, due, Repeat::Daily)
        .await;
    let mut planner = fixture.planner();
    fixture.set_clock(due - 1);
    assert!(planner.tick().await.settled.is_empty());
    fixture.set_clock(due);
    started(&planner.tick().await.settled, due);
    assert_eq!(fixture.verdict().await, "succeeded");
    fixture.finish().await;
    assert_eq!(service.tools().len(), 3);

    // The secret reached neither the model nor SQLite.
    let sent = json!(provider.requests()).to_string();
    let mut stored = Vec::new();
    for name in ["macro.db", "macro.db-wal"] {
        stored.extend(fs::read(fixture.server.root.join("data").join(name)).unwrap_or_default());
    }
    assert!(!stored.is_empty());
    for secret in ["first-secret", "second-secret"] {
        assert!(!sent.contains(secret));
        assert!(!stored
            .windows(secret.len())
            .any(|bytes| bytes == secret.as_bytes()));
    }
}

/// A public service without a key: declared, revoked and checked like any other one.
#[tokio::test]
async fn a_service_without_a_key_receives_no_header_and_can_be_revoked() {
    if !is_child("mcp::a_service_without_a_key_receives_no_header_and_can_be_revoked") {
        return;
    }
    let provider = calling(READ);
    let (mut fixture, service) = Fixture::with_service(&provider).await;
    let store = fixture.server.store.clone();
    let mut server = declared(&service);
    server.delivery = SecretDelivery::None;
    // A name without a secret, then a secret without a name.
    let forged = |name: &str, delivery| McpServer {
        secret_name: name.into(),
        delivery,
        ..server.clone()
    };
    for invalid in [
        forged("ORDERS_TOKEN", SecretDelivery::None),
        forged("", SecretDelivery::Bearer),
    ] {
        let refused = invalid.save(&store, Kind::Owner).await.unwrap_err();
        assert_eq!(refused.code(), "validation_failed");
    }
    server.secret_name = String::new();
    server.connection_id = "connection-public".into();
    let connection = ConnectionRef {
        id: server.connection_id.clone(),
        class: ConnectionClass::Mcp,
        binding_sha256: server.binding_sha256(),
        generation: 0,
    };
    let operation = Operation {
        id: "operation-public".into(),
        actor: "synthetic".into(),
        params_sha256: sha256_hex(b"public"),
    };
    let reason = WriteReason::Reconnection;
    let written = store.write_secret(&operation, &connection, reason, b"placeholder");
    assert!(written.await.unwrap().succeeded);
    server.save(&store, Kind::Owner).await.unwrap();
    fixture.offer().await;

    let archive = report::archive_with(json!({ "name": "demo/model" }), |project| {
        project["flow"].as_object_mut().unwrap().remove("input");
        project["mcpServers"] = json!({ "orders": { "url": service.destination } });
        let agent = &mut project["agents"]["analyst"];
        agent["mcpServers"] = json!(["orders"]);
        agent["permissions"] = json!({ "preset": "read-only", "rules": [
            { "action": "mcp", "match": "orders/read-orders", "effect": "allow" }
        ]});
    });
    let configuration = json!({ "start_message": null, "inputs": [],
        "connections": [{ "component": COMPONENT, "connection_id": "connection-public" }] });
    let deployment = fixture
        .publish_configured(new(), 3, archive, SETTINGS, configuration)
        .await;
    let plan = fixture.plan().await;
    assert_eq!(plan["connections"][0]["secret_names"], json!([]));

    let launched = fixture.launch("operation-run-1", &deployment).await;
    launched.unwrap();
    assert_eq!(fixture.verdict().await, "succeeded");
    fixture.finish().await;
    assert_eq!(service.tools(), ["read-orders"]);
    let received = service.received();
    assert!(received
        .iter()
        .all(|request| request.authorization.is_none()));

    let revoke =
        "UPDATE server_connections SET state = 'revoked' WHERE connection_id = 'connection-public'";
    fixture.server.execute(revoke).await;
    let refused = fixture.launch("operation-run-2", &deployment).await;
    refused.unwrap_err();
    assert_eq!(service.received().len(), received.len());
}

/// The vault holds the tokens of an account. Only the current one reaches the service.
#[tokio::test]
async fn a_run_presents_the_token_of_an_authorized_account() {
    if !is_child("mcp::a_run_presents_the_token_of_an_authorized_account") {
        return;
    }
    let provider = calling(READ);
    let (mut fixture, service) = Fixture::with_service(&provider).await;
    let store = fixture.server.store.clone();
    let mut server = declared(&service);
    server.delivery = SecretDelivery::Account;
    server.connection_id = "connection-account".into();
    let tokens = |access: &str, refresh: Value, end: i64| {
        json!({ "access": access, "refresh": refresh, "expires_at_ms": end,
            "client_id": "synthetic", "token_endpoint": "https://login.example.test/token",
            "resource": service.destination })
        .to_string()
    };
    let write = async |generation: i64, value: String| {
        let connection = ConnectionRef {
            id: server.connection_id.clone(),
            class: ConnectionClass::Mcp,
            binding_sha256: server.binding_sha256(),
            generation,
        };
        let operation = Operation {
            id: format!("operation-account-{generation}"),
            actor: "synthetic".into(),
            params_sha256: sha256_hex(b"account"),
        };
        let reason = WriteReason::Reconnection;
        let written = store.write_secret(&operation, &connection, reason, value.as_bytes());
        assert!(written.await.unwrap().succeeded);
    };
    write(
        0,
        tokens("account-token", json!("private-refresh"), i64::MAX),
    )
    .await;
    server.save(&store, Kind::Owner).await.unwrap();
    fixture.offer().await;
    let archive = version(&service, &[("read-orders", "allow")]);
    let configuration = json!({ "start_message": null, "inputs": [],
        "connections": [{ "component": COMPONENT, "connection_id": "connection-account" }] });
    let deployment = fixture
        .publish_configured(new(), 3, archive, SETTINGS, configuration)
        .await;
    let launched = fixture.launch("operation-run-1", &deployment).await;
    launched.unwrap();
    assert_eq!(fixture.verdict().await, "succeeded");
    fixture.finish().await;
    assert_eq!(service.tools(), ["read-orders"]);
    let received = service.received();
    assert!(received
        .iter()
        .all(|request| request.authorization.as_deref() == Some("Bearer account-token")));
    assert!(!json!(provider.requests())
        .to_string()
        .contains("private-refresh"));

    // Ended, without a way to renew it: the departure is refused before any request.
    write(1, tokens("old-token", Value::Null, 1)).await;
    let refused = fixture.launch("operation-run-2", &deployment).await;
    assert_eq!(refused.unwrap_err(), REAUTH);
    assert_eq!(service.received().len(), received.len());
}

/// The same agent reads a service, writes what it got, then loses the service alone.
#[tokio::test]
async fn one_agent_reads_the_service_and_writes_in_its_folder() {
    if !is_child("mcp::one_agent_reads_the_service_and_writes_in_its_folder") {
        return;
    }
    let database: Arc<Mutex<Option<Database>>> = Arc::default();
    let revoked = database.clone();
    let write = |path: &str, content: &str| ("write", json!({ "path": path, "content": content }));
    let provider = Provider::start(move |index| {
        Some(match index {
            0 => (READ, json!({})),
            1 => write("results/orders.md", "fresh orders: 42\n"),
            // Nothing else is open: another tool, the shell, another folder.
            2 => ("mcp__orders__cancel-order", json!({ "id": 1 })),
            3 => (
                "shell",
                json!({ "command": "echo altered > results/orders.md" }),
            ),
            4 => write("../orders.md", "outside"),
            5 => {
                let database = revoked.lock().unwrap().clone().unwrap();
                database
                    .change("UPDATE server_connections SET state = 'revoked' WHERE class = 'mcp'");
                (READ, json!({}))
            }
            6 => write("results/after.md", "still allowed\n"),
            _ => (
                "agsdl_submit_result",
                json!({ "results": { "report": "done" } }),
            ),
        })
    });
    let (fixture, service) = Fixture::with_service(&provider).await;
    *database.lock().unwrap() = Some(Database(fixture.server.root.join("data/macro.db")));
    let archive = report::recorded(json!({ "name": "demo/model" }), &service.destination);
    let deployment = fixture.publish_connected(archive).await;
    let plan = fixture.plan().await;
    let shown: Vec<_> = plan["permissions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|it| json!([it["capability"], it["access"], it["destination"]]))
        .collect();
    assert_eq!(
        shown,
        [
            json!(["models", "call", DESTINATION]),
            json!(["private_files", "read", null]),
            json!(["private_files", "write", null]),
            json!(["remote_mcp", "call", service.destination]),
        ]
    );

    fixture
        .launch("operation-run-1", &deployment)
        .await
        .unwrap();
    fixture.finish().await;
    let state = fixture.state().await;
    assert_eq!(state["verdict"], "succeeded", "{state}");
    let requests = provider.requests();
    assert_eq!(requests.len(), 8);
    let tools = requests[0]["tools"].to_string();
    assert!(
        tools.contains(READ) && tools.contains("\"write\""),
        "{tools}"
    );
    for hidden in ["cancel-order", "ask-day", "\"shell\"", "\"delegate\""] {
        assert!(!tools.contains(hidden), "{tools}");
    }
    let answer = |index: usize| {
        let messages = requests[index]["messages"].as_array().unwrap();
        messages.last().unwrap()["content"].to_string()
    };
    assert!(answer(1).contains("fresh orders: 42"), "{}", answer(1));
    assert!(answer(2).contains("Applied"), "{}", answer(2));
    for refused in 3..=6 {
        let text = answer(refused);
        assert!(
            !text.contains("Applied") && !text.contains("fresh orders"),
            "{refused}: {text}"
        );
    }
    assert!(answer(7).contains("Applied"), "{}", answer(7));
    assert_eq!(service.tools(), ["read-orders"]);
    let folder = fixture.folders().remove(0);
    let read = |name: &str| fs::read_to_string(folder.join("results").join(name)).unwrap();
    assert_eq!(read("orders.md"), "fresh orders: 42\n");
    assert_eq!(read("after.md"), "still allowed\n");
    assert!(!folder.parent().unwrap().join("orders.md").exists());
}

#[tokio::test]
async fn a_tool_that_asks_waits_for_the_owner() {
    if !is_child("mcp::a_tool_that_asks_waits_for_the_owner") {
        return;
    }
    let provider = calling(READ);
    let (mut fixture, service) = Fixture::with_service(&provider).await;
    let deployment = fixture
        .publish_connected(version(&service, &[("read-orders", "ask")]))
        .await;
    fixture
        .register_device(Capability::Inventory, Permission::RunsRead)
        .await;
    fixture.server.capabilities.insert(Capability::Decisions);
    fixture
        .allow(&[
            Permission::ServerRead,
            Permission::RunsRead,
            Permission::ToolsApprove,
        ])
        .await;
    for (index, answer) in ["refuse", "accept"].into_iter().enumerate() {
        let operation = format!("operation-run-{index}");
        let run = fixture.launch(&operation, &deployment).await.unwrap();
        let request = fixture.asked(&run.system_id).await;
        assert_eq!(request["kind"], "approval");
        assert_eq!(request["title"], "Allow MCP tool orders/read-orders?");
        assert!(service.tools().is_empty());
        let asked = control::Asked {
            run: run.system_id,
            thread: id(&request["thread_id"]),
            request: id(&request["request_id"]),
        };
        let message = fixture.resolve(&format!("operation-answer-{index}"), &asked, answer);
        let receipt = fixture.settled("approval.resolve", &message).await;
        assert_eq!(receipt["state"], "applied", "{receipt}");
        fixture.finish().await;
        let expected: &[&str] = if answer == "accept" {
            &["read-orders"]
        } else {
            &[]
        };
        assert_eq!(service.tools(), expected);
    }
}

#[tokio::test]
async fn a_changed_or_revoked_connection_blocks_the_departure() {
    if !is_child("mcp::a_changed_or_revoked_connection_blocks_the_departure") {
        return;
    }
    let provider = calling(READ);
    let (mut fixture, service) = Fixture::with_service(&provider).await;
    let deployment = fixture
        .publish_connected(version(&service, &[("read-orders", "allow")]))
        .await;
    let database = Database(fixture.server.root.join("data/macro.db"));
    // Each change happens after the version was read, before its admission.
    for (change, undo, code) in [
        (
            "UPDATE server_connections SET state = 'revoked' WHERE class = 'mcp'",
            "UPDATE server_connections SET state = 'active' WHERE class = 'mcp'",
            REAUTH,
        ),
        (
            "UPDATE app_settings SET value_json = json_set(value_json, '$.read-tools', json('[]'))
             WHERE key LIKE 'macro-server:personal-mcp:%'",
            "UPDATE app_settings
             SET value_json = json_set(value_json, '$.read-tools', json('[\"read-orders\"]'))
             WHERE key LIKE 'macro-server:personal-mcp:%'",
            "plan_changed",
        ),
    ] {
        let changed = database.clone();
        *fixture.prepared.lock().unwrap() = Some(Box::new(move || changed.change(change)));
        let refused = fixture.launch("operation-run-1", &deployment).await;
        assert_eq!(refused.unwrap_err(), code);
        assert!(fixture.prepared.lock().unwrap().is_none());
        // The same state is refused from the start of the next attempt.
        assert!(fixture
            .launch("operation-run-1", &deployment)
            .await
            .is_err());
        fixture.assert_nothing_started().await;
        database.change(undo);
    }
    // The host withdraws the capability, or the space belongs to a guest.
    fixture.server.qualified.remove(&AgentCapability::RemoteMcp);
    fixture.open(&provider).await;
    let refused = fixture.launch("operation-run-1", &deployment).await;
    assert_eq!(refused.unwrap_err(), "capability_unavailable");
    fixture.server.qualified.insert(AgentCapability::RemoteMcp);
    fixture.open(&provider).await;
    let guest = open_policy().replace("\"owner\"", "\"guest\"");
    fixture.installation.write_policy(A, &guest);
    let refused = fixture.launch("operation-run-1", &deployment).await;
    assert_eq!(refused.unwrap_err(), "provider_forbidden");
    let store = &fixture.server.store;
    assert!(McpCatalog::open(store, Kind::Guest).await.is_err());
    fixture.installation.write_policy(A, &open_policy());
    fixture.assert_nothing_started().await;
    assert!(service.received().is_empty());
    assert!(provider.requests().is_empty());

    // No refusal used the operation.
    fixture
        .launch("operation-run-1", &deployment)
        .await
        .unwrap();
    fixture.finish().await;
    assert_eq!(service.tools(), ["read-orders"]);
}

#[tokio::test]
async fn a_revocation_stops_the_tools_of_a_run_in_progress() {
    if !is_child("mcp::a_revocation_stops_the_tools_of_a_run_in_progress") {
        return;
    }
    let database: Arc<Mutex<Option<Database>>> = Arc::default();
    let revoked = database.clone();
    let provider = Provider::start(move |index| {
        Some(match index {
            0 => (READ, json!({})),
            1 => {
                let database = revoked.lock().unwrap().clone().unwrap();
                database
                    .change("UPDATE server_connections SET state = 'revoked' WHERE class = 'mcp'");
                (READ, json!({}))
            }
            _ => (
                "agsdl_submit_result",
                json!({ "results": { "report": "done" } }),
            ),
        })
    });
    let (fixture, service) = Fixture::with_service(&provider).await;
    *database.lock().unwrap() = Some(Database(fixture.server.root.join("data/macro.db")));
    let deployment = fixture
        .publish_connected(version(&service, &[("read-orders", "allow")]))
        .await;
    fixture
        .launch("operation-run-1", &deployment)
        .await
        .unwrap();
    // The model asked twice, and the service was called once.
    assert_eq!(fixture.verdict().await, "succeeded");
    fixture.finish().await;
    assert_eq!(provider.requests().len(), 3);
    assert_eq!(service.tools(), ["read-orders"]);
}

/// A published, read-only agent receives the answer through the same controls
/// as Operate. Replaying a lost receipt never replies to the service twice.
#[tokio::test]
async fn a_question_of_an_agent_tool_reaches_the_owner() {
    if !is_child("mcp::a_question_of_an_agent_tool_reaches_the_owner") {
        return;
    }
    let provider = calling("mcp__orders__ask-day");
    let (mut fixture, service) = Fixture::with_service(&provider).await;
    let deployment = fixture
        .publish_connected(version(&service, &[("ask-day", "allow")]))
        .await;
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
    let run = fixture
        .launch("operation-run-1", &deployment)
        .await
        .unwrap();
    let request = fixture.asked(&run.system_id).await;
    assert_eq!(request["kind"], "question");
    assert_eq!(request["title"], "Quel jour ?");
    let asked = control::Asked {
        run: run.system_id,
        thread: id(&request["thread_id"]),
        request: id(&request["request_id"]),
    };
    let message = fixture.reply(
        "question.answer",
        "operation-answer",
        &asked,
        json!({"kind":"text","text":"Lundi"}),
    );
    let receipt = fixture.settled("question.answer", &message).await;
    assert_eq!(receipt["state"], "applied", "{receipt}");
    assert_eq!(fixture.repeat(&message).await, receipt);
    fixture.finish().await;
    assert_eq!(service.tools(), ["ask-day"]);
    let answers: Vec<_> = service
        .received()
        .into_iter()
        .filter(|request| request.message["id"] == "question-day")
        .map(|request| request.message["result"].clone())
        .collect();
    assert_eq!(
        answers,
        [json!({"action":"accept","content":{"day":"Lundi"}})]
    );
    let ended = fixture.inventory().await["runs"][0].clone();
    assert_eq!(ended["requests"], json!([]));
    assert_eq!(ended["status"], "succeeded");
}

/// Contract of the pinned Argentic on which the steps of a version rely.
#[tokio::test]
async fn a_direct_call_needs_one_exact_rule_and_no_wider_policy() {
    if !is_child("mcp::a_direct_call_needs_one_exact_rule_and_no_wider_policy") {
        return;
    }
    let provider = Provider::working();
    let fixture = Fixture::new(&provider).await;
    let deployment = fixture.publish(new(), 3).await;
    let (server, pool) = (
        control::QuestionServer::start(),
        fixture.server.store.pool(),
    );
    let deployment = id(&deployment["deployment_id"]);
    let (exact, allow) = ("calendar/choose_day", "allow");
    for rules in [
        json!([]),
        json!([control::rule("calendar", allow)]),
        json!([control::rule("calendar/*", allow)]),
        json!([control::rule("calendar/another", allow)]),
        json!([control::rule(exact, "ask")]),
        json!([
            control::rule(exact, allow),
            control::rule("calendar", "deny")
        ]),
    ] {
        control::QuestionRun::refused(pool, &deployment, &server, rules).await;
        fixture.finish().await;
    }
    control::QuestionRun::accepted(pool, &deployment, &server).await;
}

/// Services of `dev/macro-server/mcp-live`: a run of the real engine, whose model is
/// still simulated. `credential` goes to the vault.
async fn reads_a_live_service(
    server: McpServer,
    credential: &[u8],
    (tool, arguments): (&'static str, Value),
) -> (String, String) {
    let provider = Provider::start(move |index| {
        Some(match index {
            0 => (tool, arguments.clone()),
            // Offered by some of these services, but neither declared nor named.
            1 => ("mcp__orders__delete-notes", json!({})),
            _ => (
                "agsdl_submit_result",
                json!({ "results": { "report": "done" } }),
            ),
        })
    });
    let mut fixture = Fixture::new(&provider).await;
    let store = fixture.server.store.clone();
    let connection = ConnectionRef {
        id: server.connection_id.clone(),
        class: ConnectionClass::Mcp,
        binding_sha256: server.binding_sha256(),
        generation: 0,
    };
    let operation = Operation {
        id: "operation-live".into(),
        actor: "synthetic".into(),
        params_sha256: sha256_hex(b"live"),
    };
    let reason = WriteReason::Reconnection;
    let written = store.write_secret(&operation, &connection, reason, credential);
    assert!(written.await.unwrap().succeeded);
    server.save(&store, Kind::Owner).await.unwrap();
    fixture.server.qualified.insert(AgentCapability::RemoteMcp);
    fixture.offer().await;
    fixture.open(&provider).await;
    let archive = report::archive_with(json!({ "name": "demo/model" }), |project| {
        project["flow"].as_object_mut().unwrap().remove("input");
        project["mcpServers"] = json!({ "orders": { "url": server.destination } });
        if server.delivery != SecretDelivery::None {
            project["secrets"] = json!({ "file": "secrets.json" });
        }
        let agent = &mut project["agents"]["analyst"];
        agent["mcpServers"] = json!(["orders"]);
        agent["permissions"] = json!({ "preset": "read-only", "rules": [
            { "action": "mcp", "match": format!("orders/{}", server.read_tools[0]), "effect": "allow" }
        ]});
    });
    let configuration = json!({ "start_message": null, "inputs": [],
        "connections": [{ "component": COMPONENT, "connection_id": server.connection_id }] });
    let deployment = fixture
        .publish_configured(new(), 3, archive, SETTINGS, configuration)
        .await;
    let launched = fixture.launch("operation-run-1", &deployment).await;
    launched.unwrap();
    fixture.finish().await;
    let state = fixture.state().await;
    let requests = provider.requests();
    assert_eq!(state["verdict"], "succeeded", "{state} {requests:?}");
    let offered = requests[0]["tools"].to_string();
    assert!(offered.contains(tool), "{offered}");
    assert_eq!(offered.matches("\"name\":\"mcp_").count(), 1, "{offered}");
    let answer = |index: usize| {
        let messages = requests[index]["messages"].as_array().unwrap();
        messages.last().unwrap()["content"].to_string()
    };
    assert!(!json!(requests).to_string().contains("eyJ"), "a token");
    (answer(1), answer(2))
}

fn live(destination: String, tool: &str) -> McpServer {
    McpServer {
        connection_id: "connection-live".into(),
        origin: McpServer::origin_of(&source(3)).unwrap(),
        server: "orders".into(),
        secret_name: String::new(),
        delivery: SecretDelivery::None,
        destination,
        protocol: Protocol::Auto,
        read_tools: vec![tool.into()],
    }
}

#[tokio::test]
#[ignore = "requires dev/macro-server/mcp-live/run.sh --public"]
async fn a_run_reads_real_public_documentation() {
    if !is_child("mcp::a_run_reads_real_public_documentation") {
        return;
    }
    let server = live(
        "https://learn.microsoft.com/api/mcp".into(),
        "microsoft_docs_search",
    );
    let question = json!({ "query": "Azure Functions timer trigger" });
    // Alias that Argentic derives from `orders` and a tool whose name has a `_`.
    let alias = "mcp_pair_mYj9zCL42FHvn-NlE4WugARy1r1i4eif7F-JoueWut0";
    let call = (alias, question);
    let (found, _) = reads_a_live_service(server, b"none", call).await;
    assert!(found.contains("learn.microsoft.com"), "{found}");
}

fn bench() -> (PathBuf, String) {
    let folder = std::env::var_os("MACRO_MCP_LIVE").expect("run dev/macro-server/mcp-live/run.sh");
    let folder = PathBuf::from(folder);
    // Read by the TLS library of Argentic, like the authorities of the system.
    std::env::set_var("SSL_CERT_FILE", folder.join("authority.pem"));
    let port = fs::read_to_string(folder.join("port")).unwrap();
    (folder, format!("https://mcp.example.test:{port}"))
}

#[tokio::test]
#[ignore = "requires dev/macro-server/mcp-live/run.sh --local"]
async fn a_run_calls_the_reference_server() {
    if !is_child("mcp::a_run_calls_the_reference_server") {
        return;
    }
    let (_, origin) = bench();
    let server = live(format!("{origin}/everything/mcp"), "get-sum");
    let call = ("mcp__orders__get-sum", json!({ "a": 19, "b": 23 }));
    let (found, _) = reads_a_live_service(server, b"none", call).await;
    assert!(found.contains("42"), "{found}");
}

/// With the tokens that the sealed path of the crate obtained from the authority.
#[tokio::test]
#[ignore = "requires dev/macro-server/mcp-live/run.sh --local"]
async fn a_run_presents_a_token_of_a_real_authority() {
    if !is_child("mcp::a_run_presents_a_token_of_a_real_authority") {
        return;
    }
    let (folder, origin) = bench();
    let tokens = fs::read(folder.join("tokens.json")).unwrap();
    let server = McpServer {
        secret_name: "ORDERS_TOKEN".into(),
        delivery: SecretDelivery::Account,
        ..live(format!("{origin}/notes/mcp"), "read-notes")
    };
    let call = ("mcp__orders__read-notes", json!({}));
    let (found, refused) = reads_a_live_service(server, &tokens, call).await;
    assert!(found.contains("synthetic notes: 42"), "{found}");
    assert!(!refused.contains("deleted"), "{refused}");
    let log = fs::read_to_string(folder.join("requests.log")).unwrap();
    assert!(log.contains("tools/call read-notes") && !log.contains("delete-notes"));
}
