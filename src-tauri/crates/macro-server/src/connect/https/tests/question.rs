//! As in tests/deployment/control.rs, open a request on the live engine clock.
//! No MCP host has registered a validator, so Argentic must reject the answer.
use serde_json::{json, Value};
use sqlx::SqlitePool;
use std::time::Duration;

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
