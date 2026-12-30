//! `run.stop`, `question.answer` and `approval.resolve` over the real launches,
//! engine, rights and SQLite of a synthetic space. The relay and the model provider
//! are doubles. The published flow opens its own approval. Other
//! tests seed requests to exercise additional payloads and races.
use super::{remote::*, *};
use macro_server::connect::{
    canonical::parameters_digest,
    controls::SpaceControls,
    producer::{ControlService, DeliveryAuthority, InstanceStore},
};
use Permission::{DecisionsRespond, RunsStop, ToolsApprove};

#[path = "../support/elicitation.rs"]
mod elicitation;
use elicitation::QUESTION;
pub(super) use elicitation::{rule, QuestionRun, QuestionServer};

const SALT: &str = "FRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRU";
const STALE: &str = "stale_revision";

impl Fixture {
    /// Space with a run whose model never answers, and a device with these rights.
    async fn controlled(provider: &Provider, permissions: &[Permission]) -> (Self, String) {
        let (mut fixture, deployment) =
            Self::remote_for(provider, Capability::Stop, RunsStop).await;
        fixture.server.capabilities.insert(Capability::Decisions);
        fixture.allow(permissions).await;
        let run = fixture.launch("operation-run", &deployment).await.unwrap();
        wait_for_requests(provider, 1).await;
        (fixture, run.system_id)
    }

    /// First open request of a run, as its user reads it.
    pub(super) async fn asked(&self, run: &str) -> Value {
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let read = self.inventory().await;
                let mut runs = read["runs"].as_array().unwrap().iter();
                let current = runs.find(|found| found["run_id"] == run).unwrap();
                if let Some(request) = current["requests"].get(0) {
                    break request.clone();
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the engine did not open a request")
    }

    pub(super) async fn allow(&mut self, permissions: &[Permission]) {
        let rights = &mut self.server.rights;
        rights.permissions = permissions.to_vec();
        rights.generation += 1;
        sqlx::query("UPDATE server_devices SET generation = ?, permissions_json = ?")
            .bind(rights.generation)
            .bind(json!(permissions).to_string())
            .execute(self.server.store.pool())
            .await
            .unwrap();
    }

    async fn control(
        &self,
        request: &Message,
        relay: &impl DeliveryAuthority,
    ) -> Result<Value, String> {
        let service = SpaceControls::new(self.launches.clone().unwrap(), self.instance().await);
        let rights = &self.server.rights;
        let actor = Actor::Session {
            device: Device {
                account_id: rights.account_id.clone(),
                session_id: rights.session_id.clone(),
                device_id: rights.device_id.clone(),
            },
            active: true,
        };
        let scope = Scope {
            actor: &actor,
            binding: &self.server.binding,
            rights: Some(rights),
            capabilities: &self.server.capabilities,
        };
        match service.handle(request, scope, relay).await {
            Ok(answer) => {
                request.validate_exchange(&answer).unwrap();
                Ok(answer.value()["result"].clone())
            }
            Err(code) => {
                let refusal = Message::refusal(request, code).unwrap();
                Err(id(&refusal.value()["code"]))
            }
        }
    }

    async fn send_control(&self, request: &Message) -> Result<Value, String> {
        self.control(request, &Relay::open()).await
    }

    fn stop(&self, operation: &str, run: &str) -> Message {
        let body = json!({ "operation_id": operation, "run_id": run });
        self.server.request("run.stop", body)
    }

    pub(super) fn reply(
        &self,
        kind: &str,
        operation: &str,
        asked: &Asked,
        answer: Value,
    ) -> Message {
        let body = json!({
            "operation_id": operation, "run_id": asked.run, "thread_id": asked.thread,
            "request_id": asked.request, "answer_salt": SALT, "answer": answer,
        });
        self.server.request(kind, body)
    }

    pub(super) fn resolve(&self, operation: &str, asked: &Asked, answer: &str) -> Message {
        self.reply(
            "approval.resolve",
            operation,
            asked,
            json!({ "kind": answer }),
        )
    }

    /// `operation.read`, which never asks the relay.
    async fn receipt(&self, kind: &str, operation: &str) -> Result<Value, String> {
        let body = json!({ "operation_id": operation, "operation": kind });
        let request = self.server.request("operation.read", body);
        let offline = Relay::new(Err(Code("unavailable")));
        let read = self.control(&request, &offline).await;
        assert_eq!(offline.asked.load(Relaxed), 0);
        read.map(|result| result["receipt"].clone())
    }

    /// Final receipt of a new operation. The controls stop waiting for the engine
    /// after two seconds, and then give a receipt that is still pending.
    pub(super) async fn settled(&self, kind: &str, request: &Message) -> Value {
        let sent = self.send_control(request).await.unwrap();
        assert_eq!(sent["replayed"], false);
        let mut receipt = sent["receipt"].clone();
        let operation = id(&receipt["operation_id"]);
        tokio::time::timeout(Duration::from_secs(10), async {
            while receipt["state"] == "pending" {
                tokio::time::sleep(Duration::from_millis(10)).await;
                receipt = self.receipt(kind, &operation).await.unwrap();
            }
        })
        .await
        .unwrap_or_else(|_| panic!("the operation did not settle: {receipt}"));
        receipt
    }

    /// Repetition while the relay is offline: the receipt, without any effect.
    pub(super) async fn repeat(&self, request: &Message) -> Value {
        let offline = Relay::new(Err(Code("unavailable")));
        let result = self.control(request, &offline).await.unwrap();
        assert_eq!(offline.asked.load(Relaxed), 0);
        assert_eq!(result["replayed"], true);
        result["receipt"].clone()
    }

    async fn controls(&self) -> i64 {
        let kinds = "server_operations WHERE kind IN
            ('run.stop', 'question.answer', 'approval.resolve')";
        self.server.count(kinds).await
    }

    async fn submissions(&self) -> i64 {
        self.server.count("engine_flow030_human_submissions").await
    }

    /// Open a request in the engine, as its executor would.
    async fn open_request(
        &self,
        run: &str,
        request: &str,
        kind: &str,
        payload: Value,
        timeout: Option<&str>,
    ) -> Asked {
        let pool = self.server.store.pool();
        let state = self.state().await;
        let activation = id(&state["activations"][0]["id"]);
        let thread = sha256_hex(id(&state["activations"][0]["instanceId"]).as_bytes());
        for _ in 0..1000 {
            let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
            let busy: bool = sqlx::query_scalar(
                "SELECT count(*) = 0 OR count(*) <> count(output_json)
                 FROM engine_flow030_clock_events WHERE system_id = ?",
            )
            .bind(run)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            if busy {
                drop(tx);
                tokio::time::sleep(Duration::from_millis(10)).await;
                continue;
            }
            let ticket: String = sqlx::query_scalar(
                "SELECT ticket_json FROM engine_flow030_clock_events WHERE system_id = ? LIMIT 1",
            )
            .bind(run)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            let (invocation, revision, head): (String, String, String) = sqlx::query_as(
                "SELECT invocation_id, revision, state_json FROM engine_flow030_clock
                 WHERE system_id = ?",
            )
            .bind(run)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            let now: String = sqlx::query_scalar(
                "SELECT CAST(CAST(unixepoch('subsec') * 1000 AS INTEGER) AS TEXT)",
            )
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO engine_flow030_human_requests (system_id, invocation_id, request_id,
                     kind, work_ids_json, payload_json, opened_ms, deadline_json)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(run)
            .bind(&invocation)
            .bind(request)
            .bind(kind)
            .bind(json!([activation]).to_string())
            .bind(payload.to_string())
            .bind(&now)
            .bind(json!({ "openedAtMs": now, "timeoutMs": timeout }).to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
            let event = format!("event-{request}");
            let owner = serde_json::from_str::<Value>(&ticket).unwrap()["owner"].clone();
            let event_json = json!({ "owner": owner, "eventId": event, "nowMs": now, "event": {
                "kind": "open", "requestId": request, "requestKind": kind,
                "reviewer": "person", "workIds": [activation],
            }});
            // The engine compares these bytes, so the fields keep its order.
            let (identity, _) = ticket.split_once("\"eventId\":").unwrap();
            let text = |value: &str| json!(value).to_string();
            let ticket = format!(
                "{identity}\"eventId\":{},\"expectedRevision\":{},\"stateJson\":{},\
                 \"eventJson\":{},\"optionsJson\":{}}}",
                text(&event),
                text(&revision),
                text(&head),
                text(&event_json.to_string()),
                text(r#"{"maxSliceMs":2147483647}"#),
            );
            sqlx::query(
                "INSERT INTO engine_flow030_clock_events
                 (system_id, invocation_id, event_id, ticket_json) VALUES (?, ?, ?, ?)",
            )
            .bind(run)
            .bind(&invocation)
            .bind(&event)
            .bind(ticket)
            .execute(&mut *tx)
            .await
            .unwrap();
            tx.commit().await.unwrap();
            for _ in 0..1000 {
                let opened = format!(
                    "engine_flow030_clock_events
                     WHERE event_id = '{event}' AND output_json IS NOT NULL"
                );
                if self.server.count(&opened).await == 1 {
                    return Asked {
                        run: run.into(),
                        thread: format!("thread-{thread}"),
                        request: request.into(),
                    };
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            panic!(
                "the engine did not open the request: {}",
                self.state().await
            );
        }
        panic!("the clock of the engine never settled");
    }

    /// Record an operation as a process that stopped before its receipt.
    async fn abandoned(&self, request: &Message) {
        let body = &request.value()["body"];
        let mut target = json!({ "instance_id": self.server.binding.instance_id });
        for field in ["run_id", "thread_id", "request_id"] {
            if !body[field].is_null() {
                target[field] = body[field].clone();
            }
        }
        let rights = &self.server.rights;
        let actor = json!({ "account_id": rights.account_id, "session_id": rights.session_id,
            "device_id": rights.device_id });
        sqlx::query(
            "INSERT INTO server_operations
             (operation_id, actor_id, kind, target_id, params_sha256, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(body["operation_id"].as_str())
        .bind(actor.to_string())
        .bind(request.value()["operation"].as_str())
        .bind(target.to_string())
        .bind(parameters_digest(request.value()).unwrap())
        .bind(START)
        .execute(self.server.store.pool())
        .await
        .unwrap();
    }
}

pub(super) struct Asked {
    pub run: String,
    pub thread: String,
    pub request: String,
}

#[tokio::test]
async fn a_published_approval_controls_the_report() {
    if !is_child("control::a_published_approval_controls_the_report") {
        return;
    }
    let provider = Provider::working();
    let mut fixture = Fixture::new(&provider).await;
    let archive = report::reviewed();
    let settings = br#"{"schemaVersion":1,"startMessageRequired":false,"hiddenAgentIds":[],"workingFolderMode":"perExecution"}"#;
    let deployment = fixture
        .publish_with_inputs(new(), 3, archive, settings, json!([]))
        .await;
    fixture
        .register_device(Capability::Inventory, Permission::RunsRead)
        .await;
    fixture.server.capabilities.insert(Capability::Decisions);
    for (index, answer) in ["refuse", "accept"].into_iter().enumerate() {
        fixture
            .allow(&[Permission::ServerRead, Permission::RunsRead])
            .await;
        let run = fixture
            .launch(&format!("operation-run-{index}"), &deployment)
            .await
            .unwrap()
            .system_id;
        let request = fixture.asked(&run).await;
        assert_eq!(request["kind"], "approval");
        assert_eq!(request["title"], "Préparer le rapport ?");
        assert!(provider.requests().is_empty());
        let asked = Asked {
            run,
            thread: id(&request["thread_id"]),
            request: id(&request["request_id"]),
        };
        // A suspension must still allow the owner to finish an already
        // admitted run. It cannot authorize the next run.
        if answer == "accept" {
            let mut policy: Value = serde_json::from_str(&open_policy()).unwrap();
            policy["revision"] = 3.into();
            policy["admission"] = "closed".into();
            policy["reason"] = "suspended".into();
            fixture.installation.write_policy(A, &policy.to_string());
        }
        let operation = format!("operation-resolve-{index}");
        let message = fixture.resolve(&operation, &asked, answer);
        assert_eq!(
            fixture.send_control(&message).await.unwrap_err(),
            "forbidden"
        );
        fixture
            .allow(&[Permission::ServerRead, Permission::RunsRead, ToolsApprove])
            .await;
        let message = fixture.resolve(&operation, &asked, answer);
        let receipt = fixture.send_control(&message).await.unwrap()["receipt"].clone();
        assert_eq!(receipt["state"], "applied", "{receipt}");
        assert_eq!(fixture.repeat(&message).await, receipt);
        assert_eq!(fixture.verdict().await, "succeeded");
        fixture.finish().await;
        assert_eq!(
            provider.requests().len(),
            if answer == "accept" { 2 } else { 0 }
        );
        assert_eq!(
            fixture.inventory().await["runs"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["run_id"] == asked.run)
                .unwrap()["requests"],
            json!([])
        );
    }
    let blocked = fixture
        .launch("operation-after-suspension", &deployment)
        .await;
    assert_eq!(blocked.unwrap_err(), "SPACE_ADMISSION_CLOSED");
    assert_eq!(provider.requests().len(), 2);
}

/// The question, its validator and its answer are those of Argentic and of an MCP
/// server. This direct call belongs to another engine, so the test hands the answer to
/// the engine that does. The receipt still comes from the real controls.
#[tokio::test]
async fn an_mcp_question_accepts_a_valid_answer() {
    if !is_child("control::an_mcp_question_accepts_a_valid_answer") {
        return;
    }
    let provider = Provider::working();
    let (mut fixture, deployment) =
        Fixture::remote_for(&provider, Capability::Inventory, Permission::RunsRead).await;
    fixture.server.capabilities.insert(Capability::Decisions);
    fixture
        .allow(&[
            Permission::ServerRead,
            Permission::RunsRead,
            DecisionsRespond,
        ])
        .await;
    let server = QuestionServer::start();
    let pool = fixture.server.store.pool();
    let run = QuestionRun::open(pool, &id(&deployment["deployment_id"]), &server).await;

    let shown = fixture.inventory().await["runs"][0].clone();
    assert_eq!(shown["run_id"], run.system_id);
    let request = &shown["requests"][0];
    assert_eq!(
        (&request["kind"], &request["title"]),
        (&json!("question"), &json!(QUESTION))
    );
    let asked = Asked {
        run: run.system_id.clone(),
        thread: id(&request["thread_id"]),
        request: id(&request["request_id"]),
    };
    run.refuse_invalid().await;
    let answer = |operation| {
        let text = json!({ "kind": "text", "text": "Lundi" });
        fixture.reply("question.answer", operation, &asked, text)
    };

    // Missing link: the engine of `Launches` does not own this run, so the same
    // valid answer has no effect when it goes through the controls alone.
    let alone = fixture.send_control(&answer("operation-alone")).await;
    let alone = alone.unwrap()["receipt"].clone();
    assert_eq!(
        (&alone["state"], &alone["failure"]),
        (&json!("rejected"), &json!("validation_failed"))
    );
    assert_eq!(run.submissions().await, 0);
    assert!(server.answers().is_empty());

    let accepted = answer("operation-accepted");
    fixture.abandoned(&accepted).await;
    run.answer("operation-accepted", "Lundi").await.unwrap();
    let receipt = fixture.repeat(&accepted).await;
    assert_eq!(receipt["state"], "applied", "{receipt}");
    let read = fixture.receipt("question.answer", "operation-accepted");
    assert_eq!(read.await.unwrap(), receipt);
    run.check_accepted(&server, "Lundi").await;
    fixture.finish().await;
    let ended = fixture.inventory().await["runs"][0].clone();
    assert_eq!(ended["status"], "succeeded");
    assert_eq!(ended["requests"], json!([]));
    run.close().await;
}

#[tokio::test]
async fn a_stop_is_applied_once_the_engine_proves_the_end() {
    if !is_child("control::a_stop_is_applied_once_the_engine_proves_the_end") {
        return;
    }
    let provider = Provider::start(|_| None);
    let (mut fixture, run) = Fixture::controlled(&provider, &[RunsStop]).await;
    // A stop stays possible without a mandate nor an active deployment.
    fixture
        .server
        .execute("UPDATE server_deployments SET state = 'suspended', mandate = 'revoked'")
        .await;

    // Neither a refusal of the relay nor rights changed meanwhile leave a trace.
    let request = fixture.stop("operation-stop-1", &run);
    let refused = Relay::new(Err(Code("forbidden")));
    assert_eq!(
        fixture.control(&request, &refused).await.unwrap_err(),
        "forbidden"
    );
    let late = Relay::new(Ok(START));
    assert_eq!(
        fixture.control(&request, &late).await.unwrap_err(),
        "unavailable"
    );
    let database = Database(fixture.server.root.join("data/macro.db"));
    let changed = Relay::open();
    *changed.meanwhile.lock().unwrap() = Some(Box::new(move || {
        database.change("UPDATE server_devices SET generation = generation + 1")
    }));
    assert_eq!(
        fixture.control(&request, &changed).await.unwrap_err(),
        "stale_rights"
    );
    fixture.server.rights.generation += 1;
    let request = fixture.stop("operation-stop-1", &run);
    let unknown = fixture.stop("operation-stop-1", "run-unknown");
    assert_eq!(
        fixture.send_control(&unknown).await.unwrap_err(),
        "not_found"
    );
    assert_eq!(
        fixture
            .receipt("run.stop", "operation-stop-1")
            .await
            .unwrap_err(),
        "not_found"
    );
    assert_eq!(fixture.controls().await, 0);
    assert_eq!(
        fixture
            .server
            .count("engine_flow030_system_stop_requests")
            .await,
        0
    );

    let first = fixture.send_control(&request).await.unwrap();
    assert_eq!(first["replayed"], false);
    let mut receipt = first["receipt"].clone();
    for _ in 0..1000 {
        if receipt["state"] != "pending" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
        receipt = fixture
            .receipt("run.stop", "operation-stop-1")
            .await
            .unwrap();
    }
    assert_eq!(receipt["state"], "applied", "{receipt}");
    assert_eq!(receipt["result"], json!({ "run_id": run }));
    let state = fixture.state().await;
    assert_eq!(state["verdict"], "cancelled");
    assert!(state["activations"]
        .as_array()
        .unwrap()
        .iter()
        .all(|it| it["physical"] == false));

    // The same operation gives its receipt, and no other one stops the run again.
    assert_eq!(fixture.repeat(&request).await, receipt);
    let again = fixture.stop("operation-stop-2", &run);
    assert_eq!(fixture.send_control(&again).await.unwrap_err(), STALE);
    let other = fixture.stop("operation-stop-1", "run-unknown");
    assert_eq!(
        fixture.send_control(&other).await.unwrap_err(),
        "operation_conflict"
    );
    let taken = fixture.stop("operation-run", &run);
    assert_eq!(
        fixture.send_control(&taken).await.unwrap_err(),
        "operation_conflict"
    );
    assert_eq!(
        fixture
            .server
            .count("engine_flow030_system_stop_requests")
            .await,
        1
    );

    // The receipt needs the right of its own operation, whatever name is asked.
    fixture.allow(&[ToolsApprove, DecisionsRespond]).await;
    let read = fixture.receipt("run.stop", "operation-stop-1").await;
    assert_eq!(read.unwrap_err(), "forbidden");
    let read = fixture
        .receipt("approval.resolve", "operation-stop-1")
        .await;
    assert_eq!(read.unwrap_err(), "not_found");
    let denied = fixture.stop("operation-stop-3", &run);
    assert_eq!(
        fixture.send_control(&denied).await.unwrap_err(),
        "forbidden"
    );
    fixture.allow(&[RunsStop]).await;

    // Another process reads the same receipt.
    fixture.launches = None;
    fixture.server.restart().await;
    fixture.open(&provider).await;
    assert_eq!(
        fixture
            .receipt("run.stop", "operation-stop-1")
            .await
            .unwrap(),
        receipt
    );
    let stored = fixture.instance().await.receipt("operation-stop-1").await;
    assert_eq!(json!(stored.unwrap()), receipt);
    fixture.server.binding.instance_id = "instance-other".into();
    fixture.server.rights.instance_id = "instance-other".into();
    fixture
        .server
        .execute("UPDATE server_space SET instance_id = 'instance-other'")
        .await;
    let read = fixture.receipt("run.stop", "operation-stop-1").await;
    assert_eq!(read.unwrap_err(), "not_found");
}

#[tokio::test]
async fn the_engine_retains_one_answer_and_no_secret_leaves_it() {
    if !is_child("control::the_engine_retains_one_answer_and_no_secret_leaves_it") {
        return;
    }
    let provider = Provider::start(|_| None);
    let (mut fixture, run) =
        Fixture::controlled(&provider, &[ToolsApprove, DecisionsRespond]).await;
    let send = json!({ "title": "Envoyer le rapport ?" });
    let asked = fixture
        .open_request(&run, "request-ask-1", "ask", send.clone(), None)
        .await;

    // What is asked, where and how must match before anything is recorded.
    let elsewhere = Asked {
        thread: "thread-other".into(),
        request: asked.request.clone(),
        run: run.clone(),
    };
    let missing = Asked {
        request: "request-other".into(),
        thread: asked.thread.clone(),
        run: run.clone(),
    };
    for wrong in [&elsewhere, &missing] {
        let request = fixture.resolve("operation-1", wrong, "accept");
        assert_eq!(
            fixture.send_control(&request).await.unwrap_err(),
            "not_found"
        );
    }
    let question = fixture.reply(
        "question.answer",
        "operation-1",
        &asked,
        json!({ "kind": "decline" }),
    );
    assert_eq!(
        fixture.send_control(&question).await.unwrap_err(),
        "forbidden"
    );
    assert_eq!(fixture.controls().await, 0);
    assert_eq!(fixture.submissions().await, 0);

    // The refused operation may be used again. The engine arbitrates it.
    let request = fixture.resolve("operation-1", &asked, "accept");
    let receipt = fixture.settled("approval.resolve", &request).await;
    assert_eq!(receipt["state"], "applied", "{receipt}");
    assert_eq!(
        receipt["result"],
        json!({ "run_id": run, "thread_id": asked.thread, "request_id": asked.request })
    );
    let resolution: String = sqlx::query_scalar(
        "SELECT resolution_json ->> '$.answer.decision' FROM engine_flow030_human_requests",
    )
    .fetch_one(fixture.server.store.pool())
    .await
    .unwrap();
    assert_eq!(resolution, "yes");
    assert_eq!(fixture.repeat(&request).await, receipt);
    assert_eq!(
        fixture
            .receipt("approval.resolve", "operation-1")
            .await
            .unwrap(),
        receipt
    );
    let opposite = fixture.resolve("operation-1", &asked, "refuse");
    assert_eq!(
        fixture.send_control(&opposite).await.unwrap_err(),
        "operation_conflict"
    );
    let second = fixture.resolve("operation-2", &asked, "refuse");
    assert_eq!(fixture.send_control(&second).await.unwrap_err(), STALE);
    assert_eq!(fixture.submissions().await, 1);

    // An action whose title was hidden can only be refused.
    let hidden = json!({ "title": "Lire /home/alice/notes.md" });
    let asked = fixture
        .open_request(&run, "request-ask-2", "ask", hidden, None)
        .await;
    let accept = fixture.resolve("operation-3", &asked, "accept");
    assert_eq!(
        fixture.send_control(&accept).await.unwrap_err(),
        "validation_failed"
    );
    let refuse = fixture.resolve("operation-3", &asked, "refuse");
    let refused = fixture.settled("approval.resolve", &refuse).await;
    assert_eq!(refused["state"], "applied", "{refused}");

    // A plan needs its whole content, even to be refused.
    let plan = json!({ "planId": "plan", "text": "Tout le plan" });
    let asked = fixture
        .open_request(&run, "request-plan-1", "plan", plan, None)
        .await;
    let refuse = fixture.resolve("operation-4", &asked, "refuse");
    assert_eq!(
        fixture.send_control(&refuse).await.unwrap_err(),
        "validation_failed"
    );

    // The deadline is over. The engine closes the request itself.
    let asked = fixture
        .open_request(&run, "request-ask-3", "ask", send.clone(), None)
        .await;
    fixture
        .server
        .execute(
            "UPDATE engine_flow030_human_requests SET deadline_json = '{\"timeoutMs\":\"0\"}'
             WHERE request_id = 'request-ask-3'",
        )
        .await;
    let expired = fixture.resolve("operation-5", &asked, "accept");
    assert_eq!(fixture.send_control(&expired).await.unwrap_err(), STALE);

    // This question has no protocol to validate it: the engine refuses the answer,
    // which it never received. The operation is closed and says so.
    let form = json!({ "question": "Quel jour ?", "schema": { "properties": { "content": {
        "type": "object", "properties": { "day": { "type": "string" } } } } } });
    let asked = fixture
        .open_request(&run, "question-1", "question", form, None)
        .await;
    let before = fixture.submissions().await;
    let secret = "synthetic-private-answer";
    let text = json!({ "kind": "text", "text": secret });
    let request = fixture.reply("question.answer", "operation-6", &asked, text);
    let rejected = fixture.settled("question.answer", &request).await;
    assert_eq!(rejected["state"], "rejected", "{rejected}");
    assert_eq!(rejected["failure"], "validation_failed");
    assert_eq!(fixture.repeat(&request).await, rejected);
    assert_eq!(fixture.submissions().await, before);

    let rows: Vec<String> = sqlx::query_scalar(
        "SELECT operation_id || actor_id || kind || target_id || params_sha256 || state
             || coalesce(receipt_json, '') FROM server_operations",
    )
    .fetch_all(fixture.server.store.pool())
    .await
    .unwrap();
    for private in [secret, SALT, "accept", "refuse", "\"yes\"", "Envoyer"] {
        assert!(rows.iter().all(|row| !row.contains(private)), "{private}");
    }

    // An operator suspended the turn. The engine reads its state again at any time
    // and interrupts a run whose state it cannot decode: the hold has its real form.
    // Last, because the engine then suspends the agent.
    let asked = fixture
        .open_request(&run, "request-ask-4", "ask", send, None)
        .await;
    let database = Database(fixture.server.root.join("data/macro.db"));
    let held = Relay::open();
    *held.meanwhile.lock().unwrap() = Some(Box::new(move || {
        database.change(
            "UPDATE engine_flow030_runs SET state_json = json_set(state_json, '$.operatorHolds',
                 json_object(json_extract(state_json, '$.activations[0].id'), json('{\"id\":\"hold-1\",\"ready\":false}')))",
        )
    }));
    let request = fixture.resolve("operation-7", &asked, "accept");
    let refused = fixture.control(&request, &held).await;
    assert_eq!(refused.unwrap_err(), "validation_failed");
    assert_eq!(
        fixture
            .receipt("approval.resolve", "operation-7")
            .await
            .unwrap_err(),
        "not_found"
    );

    // Each right only covers its own operation.
    fixture.allow(&[DecisionsRespond]).await;
    let request = fixture.resolve("operation-7", &asked, "accept");
    assert_eq!(
        fixture.send_control(&request).await.unwrap_err(),
        "forbidden"
    );
    let read = fixture.receipt("approval.resolve", "operation-1").await;
    assert_eq!(read.unwrap_err(), "forbidden");
}

#[tokio::test]
async fn a_restart_reads_the_engine_and_never_answers_again() {
    if !is_child("control::a_restart_reads_the_engine_and_never_answers_again") {
        return;
    }
    let provider = Provider::start(|_| None);
    let (mut fixture, run) = Fixture::controlled(&provider, &[ToolsApprove, RunsStop]).await;
    let title = json!({ "title": "Envoyer le rapport ?" });
    let sent = fixture
        .open_request(&run, "request-ask-1", "ask", title.clone(), None)
        .await;
    let unsent = fixture
        .open_request(&run, "request-ask-2", "ask", title, None)
        .await;

    // One process ends after the engine received an answer that it did not judge
    // yet, before it received another one, and before a stop.
    let received = fixture.resolve("operation-received", &sent, "accept");
    let lost = fixture.resolve("operation-lost", &unsent, "accept");
    let stop = fixture.stop("operation-stop", &run);
    for request in [&received, &lost, &stop] {
        fixture.abandoned(request).await;
    }
    // Before the restart, no attempt is in progress: the lost ones are closed.
    let closed = fixture
        .receipt("approval.resolve", "operation-lost")
        .await
        .unwrap();
    assert_eq!(
        (&closed["state"], &closed["failure"]),
        (&json!("rejected"), &json!("validation_failed"))
    );
    fixture
        .server
        .execute(
            "INSERT INTO engine_flow030_human_submissions (system_id, invocation_id, receipt_id,
                 request_id, received_ms, origin, answer_json)
             SELECT system_id, invocation_id, 'receipt-1', request_id, opened_ms, 'person', '{}'
             FROM engine_flow030_human_requests WHERE request_id = 'request-ask-1'",
        )
        .await;
    sqlx::query(
        "INSERT INTO engine_human_answer_ids
         SELECT system_id, invocation_id, 'operation-received', ?, 'receipt-1'
         FROM engine_flow030_human_requests WHERE request_id = 'request-ask-1'",
    )
    .bind("0".repeat(64))
    .execute(fixture.server.store.pool())
    .await
    .unwrap();
    let pending = fixture.repeat(&received).await;
    assert_eq!(
        (&pending["state"], &pending["completed_at"]),
        (&json!("pending"), &Value::Null)
    );

    // The next process interrupts the run, which still holds the space here.
    let report = fixture.open(&provider).await;
    assert_eq!(
        report.uncertain_operations,
        ["operation-received", "operation-stop"]
    );
    for request in [&received, &stop] {
        let receipt = fixture.repeat(request).await;
        assert_eq!(receipt["state"], "unknown", "{receipt}");
        assert_eq!(receipt["failure"], Value::Null);
    }
    assert_eq!(fixture.repeat(&lost).await, closed);
    // Nothing was sent, and a run that is over accepts nothing.
    assert_eq!(fixture.submissions().await, 1);
    assert_eq!(
        fixture
            .server
            .count("engine_flow030_system_stop_requests")
            .await,
        0
    );
    let late = fixture.resolve("operation-late", &unsent, "refuse");
    assert_eq!(fixture.send_control(&late).await.unwrap_err(), STALE);

    // The proof may come later. It still decides.
    fixture
        .server
        .execute("UPDATE engine_flow030_human_submissions SET accepted = 1")
        .await;
    assert_eq!(fixture.repeat(&received).await["state"], "applied");

    // Nothing proves that the work of the lost process ended: the run is kept.
    fixture.launches.take().unwrap().shutdown().await.unwrap();
    let account = Account {
        relay_origin: "https://relay.example.test".into(),
        account_id: "account-alice".into(),
    };
    let run = received.value()["body"]["run_id"].as_str().unwrap();
    let delete = async |space| {
        let refused = delete_run(space, &account, run).await.unwrap_err();
        assert_eq!(refused.code(), "RUN_NOT_FINISHED");
    };
    fixture.server.offline(delete).await;
    // With that proof, it may be deleted. Without its journal, nothing decides any
    // more: every receipt stays as it was.
    fixture
        .server
        .execute(
            "UPDATE engine_flow030_runs
             SET state_json = json_set(state_json, '$.activations[0].physical', json('false'))",
        )
        .await;
    let delete = async |space| delete_run(space, &account, run).await.unwrap();
    fixture.server.offline(delete).await;
    fixture.open(&provider).await;
    assert_eq!(fixture.server.count("engine_flow030_runs").await, 0);
    assert_eq!(fixture.repeat(&received).await["state"], "applied");
    assert_eq!(fixture.repeat(&stop).await["state"], "unknown");
    assert_eq!(fixture.repeat(&lost).await, closed);
}

#[tokio::test]
async fn restart_with_confirmed_stop() {
    if is_child("control::restart_with_confirmed_stop") {
        check_stop_recovery(None).await;
    }
}

#[tokio::test]
async fn restart_with_physical_work_remaining() {
    if is_child("control::restart_with_physical_work_remaining") {
        check_stop_recovery(Some(
            "UPDATE engine_flow030_runs SET state_json =
            json_set(state_json, '$.activations[0].physical', json('true'))",
        ))
        .await;
    }
}

#[tokio::test]
async fn restart_with_quarantined_stop() {
    if is_child("control::restart_with_quarantined_stop") {
        check_stop_recovery(Some(
            "INSERT INTO engine_stop_quarantine
            SELECT system_id, invocation_id FROM engine_flow030_system_stop_requests",
        ))
        .await;
    }
}

#[tokio::test]
async fn restart_with_uncertain_stop_effect() {
    if is_child("control::restart_with_uncertain_stop_effect") {
        check_stop_recovery(Some(
            "UPDATE engine_flow030_outbox SET status = 'uncertain', settlement_json = NULL
            WHERE effect_json ->> '$.kind.kind' = 'stopWork'",
        ))
        .await;
    }
}

#[tokio::test]
async fn restart_with_attested_stop() {
    if is_child("control::restart_with_attested_stop") {
        check_stop_recovery(Some(
            "INSERT INTO engine_flow030_stop_resolutions
            SELECT system_id, invocation_id, request_id, json_object(
                'systemStartId', system_id, 'stopRequestId', request_id,
                'operator', 'test', 'attestation', 'Checked externally')
            FROM engine_flow030_system_stop_requests",
        ))
        .await;
    }
}

#[tokio::test]
async fn restart_without_a_stop_verdict() {
    if is_child("control::restart_without_a_stop_verdict") {
        check_stop_recovery(Some(
            "UPDATE engine_flow030_runs SET state_json = json_remove(state_json, '$.verdict')",
        ))
        .await;
    }
}

async fn check_stop_recovery(change: Option<&'static str>) {
    let provider = Provider::start(|_| None);
    let (mut fixture, run) = Fixture::controlled(&provider, &[RunsStop]).await;
    let request = fixture.stop("operation-stop", &run);
    // Keep the real engine journal but lose the server's final write.
    fixture
        .server
        .execute(
            "CREATE TRIGGER lose_receipt BEFORE UPDATE ON server_operations
             WHEN OLD.kind = 'run.stop' BEGIN SELECT RAISE(IGNORE); END",
        )
        .await;
    fixture.send_control(&request).await.unwrap();
    for _ in 0..1000 {
        if fixture.state().await["verdict"] == "cancelled" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(fixture.state().await["verdict"], "cancelled");
    fixture.launches = None;
    fixture.server.restart().await;
    fixture.server.execute("DROP TRIGGER lose_receipt").await;
    assert_eq!(
        fixture
            .server
            .count("server_operations WHERE kind = 'run.stop' AND state = 'accepted'")
            .await,
        1
    );
    let events = fixture.server.count("engine_flow030_events").await;
    let settlement: String = sqlx::query_scalar(
        "SELECT settlement_json FROM engine_flow030_outbox WHERE effect_json ->> '$.kind.kind' = 'stopWork'",
    )
    .fetch_one(fixture.server.store.pool())
    .await
    .unwrap();
    // Change one piece of evidence before startup reads the journal.
    if let Some(sql) = change {
        let changed = sqlx::query(sql)
            .execute(fixture.server.store.pool())
            .await
            .unwrap();
        assert_eq!(changed.rows_affected(), 1, "{sql}");
    }
    let uncertain = fixture
        .server
        .count("engine_flow030_outbox WHERE status = 'uncertain'")
        .await;
    let report = fixture.open(&provider).await;
    let receipt = fixture.receipt("run.stop", "operation-stop").await.unwrap();
    if change.is_none() {
        assert!(report.uncertain_operations.is_empty());
        assert_eq!(receipt["state"], "applied");
        assert_eq!(receipt["result"], json!({ "run_id": run }));
    } else {
        assert_eq!(report.uncertain_operations, ["operation-stop"], "{receipt}");
        assert_eq!(receipt["state"], "unknown");
        assert_eq!(receipt["completed_at"], Value::Null);
        assert_eq!(receipt["result"], Value::Null);
        assert_eq!(receipt["failure"], Value::Null);
    }
    assert_eq!(fixture.repeat(&request).await, receipt);
    assert_eq!(
        fixture
            .server
            .count("engine_flow030_outbox WHERE status = 'uncertain'")
            .await,
        uncertain
    );
    if uncertain != 0 {
        // A later proof can still settle the original operation.
        sqlx::query(
            "UPDATE engine_flow030_outbox SET status = 'settled', settlement_json = ?
             WHERE status = 'uncertain' AND effect_json ->> '$.kind.kind' = 'stopWork'",
        )
        .bind(settlement)
        .execute(fixture.server.store.pool())
        .await
        .unwrap();
        assert_eq!(fixture.repeat(&request).await["state"], "applied");
    }
    assert_eq!(fixture.server.count("engine_flow030_events").await, events);
    assert_eq!(fixture.controls().await, 1);
    assert_eq!(
        fixture
            .server
            .count("engine_flow030_system_stop_requests")
            .await,
        1
    );
    assert_eq!(provider.requests().len(), 1);
}
