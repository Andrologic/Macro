//! Two questions for Operate. The seeded one is opened on the live engine clock, as
//! in tests/deployment/control.rs: without a validator, Argentic must reject its
//! answer. The other one comes from an MCP server and has its real validator.
use super::elicitation::{QuestionRun, QuestionServer};
use crate::{
    connect::{
        canonical::{canonical_json, parameters_digest, text},
        identity::Binding,
        message::Message,
        operation::Operation,
        producer::{ControlService, DeliveryAuthority},
        rights::{authorize, Actor, Scope},
        session::RelayOrigin,
        Check, Code,
    },
    store::SpaceStore,
};
use serde_json::{json, Value};
use sqlx::SqlitePool;
use std::{
    sync::{Arc, OnceLock},
    time::Duration,
};

pub(super) async fn open(pool: &SqlitePool) {
    tokio::time::timeout(Duration::from_secs(15), open_on_clock(pool))
        .await
        .expect("engine did not open the question");
}

async fn open_on_clock(pool: &SqlitePool) {
    loop {
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        let busy: bool = sqlx::query_scalar(
            "SELECT count(*) = 0 OR count(*) <> count(output_json)
             FROM engine_flow030_clock_events",
        )
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        if busy {
            drop(tx);
            tokio::time::sleep(Duration::from_millis(10)).await;
            continue;
        }
        let (run, invocation, revision, head, activation, ticket) =
            sqlx::query_as::<_, (String, String, String, String, String, String)>(
                "SELECT c.system_id, c.invocation_id, c.revision, c.state_json,
                        json_extract(r.state_json, '$.activations[0].id'), e.ticket_json
                 FROM engine_flow030_clock c JOIN engine_flow030_runs r USING(system_id)
                 JOIN engine_flow030_clock_events e USING(system_id, invocation_id) LIMIT 1",
            )
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis()
            .to_string();
        let form = json!({"question":"Quel jour ?", "schema":{"properties":{"content":{
                "type":"object","properties":{"day":{"type":"string"}}}}}});
        sqlx::query(
            "INSERT INTO engine_flow030_human_requests (system_id, invocation_id, request_id,
                 kind, work_ids_json, payload_json, opened_ms, deadline_json)
                 VALUES (?, ?, 'question-1', 'question', ?, ?, ?, ?)",
        )
        .bind(&run)
        .bind(&invocation)
        .bind(json!([activation]).to_string())
        .bind(form.to_string())
        .bind(&now)
        .bind(json!({"openedAtMs":now,"timeoutMs":null}).to_string())
        .execute(&mut *tx)
        .await
        .unwrap();

        let owner = &serde_json::from_str::<Value>(&ticket).unwrap()["owner"];
        let event = json!({"owner":owner,"eventId":"event-question-1","nowMs":now,"event":{
                "kind":"open","requestId":"question-1","requestKind":"question",
                "reviewer":"person","workIds":[activation]}});
        // Preserve the ticket's field order for the engine's byte comparison.
        let (identity, _) = ticket.split_once("\"eventId\":").unwrap();
        let ticket = format!(
            "{identity}\"eventId\":\"event-question-1\",\"expectedRevision\":{},\"stateJson\":{},\
                 \"eventJson\":{},\"optionsJson\":{}}}",
            json!(revision),
            json!(head),
            json!(event.to_string()),
            json!(r#"{"maxSliceMs":2147483647}"#),
        );
        sqlx::query(
            "INSERT INTO engine_flow030_clock_events
             (system_id, invocation_id, event_id, ticket_json)
                 VALUES (?, ?, 'event-question-1', ?)",
        )
        .bind(run)
        .bind(invocation)
        .bind(ticket)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        break;
    }
    while !sqlx::query_scalar::<_, bool>(
        "SELECT output_json IS NOT NULL FROM engine_flow030_clock_events
         WHERE event_id='event-question-1'",
    )
    .fetch_one(pool)
    .await
    .unwrap()
    {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

pub(super) async fn check_rejection(pool: &SqlitePool) {
    let receipts: Vec<String> = sqlx::query_scalar(
        "SELECT receipt_json FROM server_operations WHERE kind='question.answer'",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(receipts.len(), 1);
    let receipt: Value = serde_json::from_str(&receipts[0]).unwrap();
    assert_eq!(receipt["state"], "rejected");
    assert_eq!(receipt["failure"], "validation_failed");
    let submissions: i64 =
        sqlx::query_scalar("SELECT count(*) FROM engine_flow030_human_submissions")
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(submissions, 0);
}

/// Controls of the space, completed for the run of an MCP question.
///
/// `SpaceControls` only reaches the engine of `Launches`, which refuses MCP calls.
/// For this run only, the double records the operation as
/// `SpaceControls` does, then gives the answer to the engine that holds the
/// validator. `SpaceControls` still derives and returns every receipt.
pub(super) struct Controls<S> {
    pub inner: S,
    pub store: Arc<SpaceStore>,
    pub run: Arc<OnceLock<QuestionRun>>,
}

impl<S: ControlService + Sync> ControlService for Controls<S> {
    fn serves(&self, origin: &RelayOrigin, binding: &Binding) -> bool {
        self.inner.serves(origin, binding)
    }

    async fn handle(
        &self,
        request: &Message,
        scope: Scope<'_>,
        authority: &impl DeliveryAuthority,
    ) -> Check<Message> {
        let body = &request.value()["body"];
        let run = self.run.get().filter(|run| {
            request.operation() == Operation::QuestionAnswer && body["run_id"] == run.system_id
        });
        if let Some(run) = run {
            authorize(request, scope)?;
            let Actor::Session { device, .. } = scope.actor else {
                return Err(Code("forbidden"));
            };
            authority.authorize().await?;
            let id = text(&body["operation_id"]);
            let target = json!({
                "instance_id": scope.binding.instance_id, "run_id": body["run_id"],
                "thread_id": body["thread_id"], "request_id": body["request_id"],
            });
            // A repetition would break the primary key, hence fail the test.
            sqlx::query(
                "INSERT INTO server_operations
                 (operation_id, actor_id, kind, target_id, params_sha256, created_at_ms)
                 VALUES (?, ?, 'question.answer', ?, ?,
                         CAST(unixepoch('subsec') * 1000 AS INTEGER))",
            )
            .bind(id)
            .bind(canonical_json(&json!(device))?)
            .bind(canonical_json(&target)?)
            .bind(parameters_digest(request.value())?)
            .execute(self.store.pool())
            .await?;
            assert_eq!(body["answer"]["kind"], "text");
            run.answer(id, text(&body["answer"]["text"])).await.unwrap();
        }
        self.inner.handle(request, scope, authority).await
    }
}

/// Start the MCP run of the only deployment and check its validator.
pub(super) async fn elicit(pool: &SqlitePool, server: &QuestionServer) -> QuestionRun {
    let deployment: String = sqlx::query_scalar("SELECT deployment_id FROM server_deployments")
        .fetch_one(pool)
        .await
        .unwrap();
    let run = QuestionRun::open(pool, &deployment, server).await;
    run.refuse_invalid().await;
    run
}

/// Operate had its answer accepted once, by the engine and by the MCP server.
pub(super) async fn check_acceptance(
    pool: &SqlitePool,
    run: &QuestionRun,
    server: &QuestionServer,
) {
    run.check_accepted(server, "Lundi").await;
    let operations: Vec<(String, String)> = sqlx::query_as(
        "SELECT o.state, o.receipt_json ->> '$.state' FROM server_operations o
         JOIN engine_human_answer_ids k ON k.answer_id = o.operation_id
         WHERE o.kind = 'question.answer'",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(operations, [("succeeded".into(), "applied".into())]);
}
