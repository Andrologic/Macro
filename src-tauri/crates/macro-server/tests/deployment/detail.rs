//! `run.read` over the real deployments, launches, journal of the engine, rights,
//! deletion and SQLite of a synthetic space. The requests are written in the journal
//! as the engine writes them, to exercise every kind and every end of one.
use super::*;
use macro_server::connect::{inventory::SpaceInventory, producer::InventoryService, MESSAGE_BYTES};
use Permission::{DeploymentsRead, RunsRead, ServerRead};

impl Fixture {
    /// Space whose device may only read the runs.
    async fn detailed(provider: &Provider) -> (Self, Value) {
        Self::remote_for(provider, Capability::Details, RunsRead).await
    }

    async fn detail(&self, run: &str, thread: Option<&str>, cursor: Value) -> Message {
        let body = json!({ "run_id": run, "thread_id": thread, "cursor": cursor });
        let request = self.server.request("run.read", body);
        let store = self.server.store.clone();
        let clock = self.server.clock.clone();
        let service = SpaceInventory::new(store, self.instance().await, clock, "Serveur").unwrap();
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
        let answer = match service.handle(&request, scope).await {
            Ok(answer) => answer,
            Err(code) => Message::refusal(&request, code).unwrap(),
        };
        request.validate_exchange(&answer).unwrap();
        answer
    }

    async fn page(&self, run: &str, thread: Option<&str>, cursor: Value) -> Value {
        let answer = self.detail(run, thread, cursor).await;
        assert!(answer.is_response(), "{}", answer.value());
        assert!(answer.to_bytes().unwrap().len() <= MESSAGE_BYTES);
        answer.value()["result"].clone()
    }

    /// Text of each part, once every page is read.
    pub(super) async fn whole(
        &self,
        run: &str,
        thread: Option<&str>,
    ) -> (Vec<(Value, String)>, usize) {
        let mut cursor = Value::Null;
        let mut parts: Vec<(Value, String)> = Vec::new();
        for pages in 1.. {
            let page = self.page(run, thread, cursor).await;
            for part in page["parts"].as_array().unwrap() {
                let index = part["index"].as_u64().unwrap() as usize;
                if index == parts.len() {
                    parts.push((part.clone(), String::new()));
                }
                let text = &mut parts[index].1;
                assert_eq!(part["offset"], text.chars().count());
                text.push_str(part["text"].as_str().unwrap());
            }
            if page["next"].is_null() {
                return (parts, pages);
            }
            cursor = following(&page);
        }
        unreachable!()
    }

    async fn refused(&self, run: &str, thread: Option<&str>, cursor: Value) -> String {
        id(&self.detail(run, thread, cursor).await.value()["code"])
    }

    async fn alter(&self, sql: &'static str) {
        let database = Database(self.server.root.join("data/macro.db"));
        let change = tokio::task::spawn_blocking(move || database.change(sql));
        change.await.unwrap();
    }
}

fn following(page: &Value) -> Value {
    let mut cursor = page["next"].clone();
    cursor["content_sha256"] = page["content_sha256"].clone();
    cursor
}

fn reporting(report: String) -> Provider {
    Provider::start(move |_| {
        Some((
            "agsdl_submit_result",
            json!({ "results": { "report": report } }),
        ))
    })
}

#[tokio::test]
async fn a_whole_report_is_read_page_by_page_after_a_restart_until_it_is_deleted() {
    if !is_child("detail::a_whole_report_is_read_page_by_page_after_a_restart_until_it_is_deleted")
    {
        return;
    }
    let long = "Ligne « 😀 » \"citée\"\n".repeat(9_000);
    let report = format!("# Rapport\n\nLu dans /home/alice/notes.md\n{long}Clé ghp_secret\nFin.");
    let shown = format!("# Rapport\n\nLu dans •••\n{long}Clé •••\nFin.");
    let provider = reporting(report);
    let (mut fixture, deployment) = Fixture::detailed(&provider).await;
    let launched = fixture.launch("operation-run", &deployment).await.unwrap();
    let run = launched.system_id;
    fixture.finish().await;

    let (parts, pages) = fixture.whole(&run, None).await;
    assert!(pages > 2, "{pages}");
    assert_eq!(parts.len(), 1);
    assert_eq!(parts[0].0["section"], "report");
    assert_eq!(parts[0].0["request"], Value::Null);
    assert_eq!(parts[0].0["redacted"], true);
    assert!(parts[0].1 == shown);

    // The position still holds in the next process, and only for this content.
    let first = fixture.page(&run, None, Value::Null).await;
    assert_eq!(first["status"], "succeeded");
    let next = following(&first);
    let second = fixture.page(&run, None, next.clone()).await;
    fixture.launches.take().unwrap().shutdown().await.unwrap();
    fixture.server.restart().await;
    assert_eq!(fixture.page(&run, None, next.clone()).await, second);
    let mut other = next.clone();
    other["content_sha256"] = "0".repeat(64).into();
    assert_eq!(fixture.refused(&run, None, other).await, "stale_revision");
    for (part, offset) in [(1, 0), (0, 10_000_000)] {
        let mut beyond = next.clone();
        (beyond["part"], beyond["offset"]) = (part.into(), offset.into());
        assert_eq!(
            fixture.refused(&run, None, beyond).await,
            "validation_failed"
        );
    }

    // Unknown runs and threads, then each condition of the access.
    assert_eq!(
        fixture.refused("run-unknown", None, Value::Null).await,
        "not_found"
    );
    let thread = Some("thread-unknown");
    assert_eq!(
        fixture.refused(&run, thread, Value::Null).await,
        "not_found"
    );
    fixture.server.capabilities.remove(&Capability::Details);
    assert_eq!(
        fixture.refused(&run, None, next.clone()).await,
        "capability_unavailable"
    );
    fixture.server.capabilities.insert(Capability::Details);
    let known = fixture.server.rights.clone();
    fixture.grant(&[ServerRead, DeploymentsRead]).await;
    assert_eq!(fixture.refused(&run, None, next.clone()).await, "forbidden");
    // The rights changed after the producer read them.
    let current = std::mem::replace(&mut fixture.server.rights, known);
    assert_eq!(
        fixture.refused(&run, None, next.clone()).await,
        "stale_rights"
    );
    fixture.server.rights = current;
    fixture.grant(&[RunsRead]).await;
    fixture.page(&run, None, next.clone()).await;

    // A deletion between two pages leaves nothing to read.
    let account = Account {
        relay_origin: RELAY.into(),
        account_id: "account-alice".into(),
    };
    let delete = async |space| delete_run(space, &account, &run).await.unwrap();
    fixture.server.offline(delete).await;
    for cursor in [next, Value::Null] {
        assert_eq!(fixture.refused(&run, None, cursor).await, "not_found");
    }
}

#[tokio::test]
async fn threads_keep_their_whole_questions_and_answers() {
    if !is_child("detail::threads_keep_their_whole_questions_and_answers") {
        return;
    }
    // The model never answers: the run stays active.
    let provider = Provider::start(|_| None);
    let (mut fixture, deployment) = Fixture::detailed(&provider).await;
    let launched = fixture.launch("operation-run", &deployment).await.unwrap();
    let run = launched.system_id;
    wait_for_requests(&provider, 1).await;
    let empty = fixture.page(&run, None, Value::Null).await;
    assert_eq!(
        (&empty["parts"], &empty["next"]),
        (&json!([]), &Value::Null)
    );
    // The engine must not read the states written below.
    fixture.launches = None;
    fixture.server.restart().await;

    let state = fixture.state().await;
    let activation = id(&state["activations"][0]["id"]);
    let instance = id(&state["activations"][0]["instanceId"]);
    let thread = format!("thread-{}", sha256_hex(instance.as_bytes()));
    let step = format!("thread-{}", sha256_hex(b"approval-step"));
    fixture
        .alter(
            "UPDATE engine_flow030_runs SET state_json = json_set(state_json,
             '$.activations[#]', json('{\"id\":\"approval-step\",\"physical\":false}'))",
        )
        .await;
    let form = |fields: Value| json!({ "properties": { "content": { "properties": fields } } });
    let long = format!("Quel jour ?\n{}", "é".repeat(60_000));
    let ended = |end: Value| {
        let mut end = end;
        end["resolvedAtMs"] = "2000".into();
        end
    };
    let answered = |answer: Value| json!({ "kind": "question", "answerJson": answer.to_string() });
    for (request, kind, work, payload, resolution, answer) in [
        (
            "question-1",
            "question",
            &*activation,
            json!({ "question": long, "schema": form(json!({ "day": { "type": "string" } })) }),
            Some(ended(json!({}))),
            Some(answered(
                json!({ "action": "accept", "content": { "day": "Lundi\nou mardi" } }),
            )),
        ),
        (
            "question-2",
            "question",
            &*activation,
            json!({ "question": "Où ?", "schema": form(json!({
                "place": { "title": "Lieu", "enum": ["Lyon", "Paris"] },
                "code": { "format": "password" } })) }),
            None,
            Some(answered(
                json!({ "action": "accept", "content": { "code": "1234", "place": "Lyon" } }),
            )),
        ),
        (
            "ask-00001",
            "ask",
            &*activation,
            json!({ "title": "Lire /home/alice/a ?", "nativeRequest": { "command": "privé" } }),
            None,
            None,
        ),
        (
            "ask-00002",
            "ask",
            &*activation,
            json!({ "title": "Envoyer ?" }),
            Some(ended(json!({ "expired": true }))),
            None,
        ),
        (
            "choice-01",
            "approval",
            "approval-step",
            json!({ "title": "Relire", "description": "Avant l’envoi", "choices": ["ok", "revoir"],
                "message": { "brouillon": "Bonjour" } }),
            Some(ended(json!({}))),
            Some(json!({ "kind": "approval", "choice": "revoir", "comment": "Trop court" })),
        ),
        (
            "plan-0001",
            "plan",
            &*activation,
            json!({ "planId": "plan", "text": "Tout le plan" }),
            Some(ended(json!({ "withdrawn": true }))),
            None,
        ),
    ] {
        sqlx::query(
            "INSERT INTO engine_flow030_human_requests (system_id, invocation_id, request_id, kind,
                 work_ids_json, payload_json, opened_ms, deadline_json, resolution_json)
             SELECT system_id, invocation_id, ?, ?, ?, ?, '1000', '{}', ? FROM engine_flow030_clock",
        )
        .bind(request)
        .bind(kind)
        .bind(json!([work]).to_string())
        .bind(payload.to_string())
        .bind(resolution.map(|resolution| resolution.to_string()))
        .execute(fixture.server.store.pool())
        .await
        .unwrap();
        if let Some(answer) = answer {
            sqlx::query(
                "INSERT INTO engine_flow030_human_submissions (system_id, invocation_id, receipt_id,
                     request_id, received_ms, origin, answer_json)
                 SELECT system_id, invocation_id, 'receipt-' || ?1, ?1, '1500', 'person', ?2
                 FROM engine_flow030_clock",
            )
            .bind(request)
            .bind(answer.to_string())
            .execute(fixture.server.store.pool())
            .await
            .unwrap();
        }
    }

    let (parts, pages) = fixture.whole(&run, None).await;
    assert_eq!(pages, 2);
    let told = |parts: &[(Value, String)]| -> Vec<Value> {
        let part = |(part, text): &(Value, String)| {
            let request = &part["request"];
            json!([
                request["request_id"],
                request["state"],
                request["outcome"],
                part["section"],
                text,
                part["redacted"]
            ])
        };
        parts.iter().map(part).collect()
    };
    let choices = "code\nLieu: Lyon, Paris";
    let message = "{\n  \"brouillon\": \"Bonjour\"\n}";
    let expected = json!([
        ["question-1", "resolved", "answered", "prompt", long, false],
        [
            "question-1",
            "resolved",
            "answered",
            "answer",
            "Lundi\nou mardi",
            false
        ],
        [
            "question-2",
            "submitted",
            "answered",
            "prompt",
            "Où ?",
            false
        ],
        [
            "question-2",
            "submitted",
            "answered",
            "choices",
            choices,
            false
        ],
        [
            "question-2",
            "submitted",
            "answered",
            "answer",
            "code: •••\nLieu: Lyon",
            true
        ],
        ["ask-00001", "open", null, "prompt", "Lire ••• ?", true],
        ["ask-00002", "expired", null, "prompt", "Envoyer ?", false],
        [
            "choice-01",
            "resolved",
            "answered",
            "prompt",
            "Relire",
            false
        ],
        [
            "choice-01",
            "resolved",
            "answered",
            "description",
            "Avant l’envoi",
            false
        ],
        [
            "choice-01",
            "resolved",
            "answered",
            "content",
            message,
            false
        ],
        [
            "choice-01",
            "resolved",
            "answered",
            "choices",
            "ok\nrevoir",
            false
        ],
        [
            "choice-01",
            "resolved",
            "answered",
            "answer",
            "revoir",
            false
        ],
        [
            "choice-01",
            "resolved",
            "answered",
            "comment",
            "Trop court",
            false
        ],
        [
            "plan-0001",
            "cancelled",
            null,
            "prompt",
            "Tout le plan",
            false
        ],
    ]);
    assert_eq!(json!(told(&parts)), expected);
    let ask = &parts[5].0["request"];
    assert_eq!(ask["withheld"], true);
    assert_eq!(
        (&ask["opened_at_ms"], &ask["closed_at_ms"]),
        (&json!(1000), &Value::Null)
    );
    assert_eq!(parts[0].0["request"]["closed_at_ms"], 2000);
    assert_eq!(parts[0].0["request"]["thread_ids"], json!([thread]));

    // One thread shows only its own requests.
    let (alone, _) = fixture.whole(&run, Some(&step)).await;
    assert_eq!(
        json!(told(&alone)),
        json!(expected.as_array().unwrap()[7..13])
    );

    // An answer between two pages changes the content: the reader starts again.
    let first = fixture.page(&run, None, Value::Null).await;
    fixture
        .alter(
            "UPDATE engine_flow030_human_requests SET resolution_json = '{\"resolvedAtMs\":\"3000\"}'
             WHERE request_id = 'ask-00001'",
        )
        .await;
    let refused = fixture.refused(&run, None, following(&first)).await;
    assert_eq!(refused, "stale_revision");

    // The next process interrupts the run. Its threads stay readable.
    fixture.open(&provider).await;
    let read = fixture.page(&run, Some(&step), Value::Null).await;
    assert_eq!(read["status"], "interrupted");
    assert_eq!(read["parts"].as_array().unwrap().len(), 6);
    let (parts, _) = fixture.whole(&run, Some(&thread)).await;
    let pending = parts
        .iter()
        .find(|part| part.0["request"]["request_id"] == "question-2");
    assert_eq!(pending.unwrap().0["request"]["state"], "cancelled");

    // More text than a detail may hold is refused, never cut in silence.
    sqlx::query(
        "INSERT INTO engine_flow030_human_requests (system_id, invocation_id, request_id, kind,
             work_ids_json, payload_json, opened_ms, deadline_json)
         SELECT system_id, invocation_id, 'too-long-1', 'question', '[\"approval-step\"]', ?, '1', '{}'
         FROM engine_flow030_clock",
    )
    .bind(json!({ "question": "a".repeat(4 * 1024 * 1024) }).to_string())
    .execute(fixture.server.store.pool())
    .await
    .unwrap();
    assert_eq!(
        fixture.refused(&run, None, Value::Null).await,
        "resource_limit"
    );
}
