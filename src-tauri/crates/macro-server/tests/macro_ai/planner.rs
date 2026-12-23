//! Real guest planner and storage, synthetic run admission and results.
use super::*;
use macro_engine::schedule::{
    authorize_departure, DepartureLauncher, ObservedClock, Occurrence, Outcome, Planner, Repeat,
    TickReport, TimingInput,
};
use macro_server::{connect::canonical::timestamp, schedule::Schedules};

/// 11 and 12 January 2026 at 08:00 in Paris.
pub(super) const FIRST: i64 = RENEWED + DAY - HOUR;
pub(super) const SECOND: i64 = FIRST + DAY;

impl macro_engine::schedule::Clock for TestClock {
    fn now_ms(&self) -> i64 {
        self.now()
    }
}

struct SyntheticLauncher(Arc<SpaceStore>);

impl DepartureLauncher for SyntheticLauncher {
    async fn launch(
        &self,
        occurrence: &Occurrence,
        clock: &ObservedClock,
    ) -> argentic_runtime::persistence::Result<()> {
        let schedules = Schedules::new(self.0.clone(), Kind::Guest);
        let mut tx = self.0.pool().begin().await.unwrap();
        authorize_departure(&mut schedules.join(&mut tx).await?, clock, occurrence).await?;
        let run = format!("run-{}", occurrence.due_at_ms);
        insert_run(&mut tx, &run, occurrence.due_at_ms).await;
        schedules
            .join(&mut tx)
            .await?
            .link_run(occurrence, &run)
            .await?;
        tx.commit().await.unwrap();
        Ok(())
    }
}

pub(super) async fn scheduled(installation: &Installation, id: &str) -> Arc<SpaceStore> {
    let mandate = json!({
        "mandate_id":"daily", "revision":1, "account_id":format!("account-{id}"),
        "instance_id":format!("instance-{id}"), "space_id":id, "deployment_id":"deployment",
        "deployment_revision":1, "plan_sha256":"a".repeat(64), "state":"active",
        "validated_at":timestamp(FIRST-1).unwrap(), "expires_at":timestamp(SECOND-1).unwrap(),
        "revoked_at":null, "applied_through_sequence":0
    });
    let store = deployment(installation, id, "guest", Some(mandate)).await;
    let timing = TimingInput {
        first_at_ms: FIRST,
        time_zone: "Europe/Paris".into(),
        repeat: Repeat::Daily,
    }
    .validate(FIRST - 1)
    .unwrap();
    sqlx::query(
        "INSERT INTO architect_launch_schedules
        (id, blueprint_id, number, settings_json, timing_json, next_at_ms)
        VALUES ('daily', 'blueprint', 1, '{}', ?, ?)",
    )
    .bind(serde_json::to_string(&timing).unwrap())
    .bind(FIRST)
    .execute(store.pool())
    .await
    .unwrap();
    sqlx::query("INSERT INTO server_schedules VALUES ('daily', 'deployment', NULL)")
        .execute(store.pool())
        .await
        .unwrap();
    store
}

fn idle(pass: TickReport) {
    assert!(
        !pass.clock_untrusted
            && pass.failures.is_empty()
            && pass.refused.is_empty()
            && pass.settled.is_empty(),
        "{pass:?}"
    );
}

fn planner(store: &Arc<SpaceStore>, clock: &TestClock) -> Planner<Schedules, SyntheticLauncher> {
    Planner::new(
        Schedules::new(store.clone(), Kind::Guest),
        clock.clone(),
        SyntheticLauncher(store.clone()),
    )
}

pub(super) async fn depart(store: &Arc<SpaceStore>, clock: &TestClock, due: i64) -> String {
    clock.0.store(due - 1, SeqCst);
    // Simulate fresh rights and mandate validation before each departure.
    sqlx::query("UPDATE server_space SET rights_validated_at_ms = ?")
        .bind(due - 1)
        .execute(store.pool())
        .await
        .unwrap();
    sqlx::query(
        "INSERT OR REPLACE INTO server_mandates
        SELECT instance_id, 'daily', 1, 'deployment', 1, ?, ?, ?, NULL, 0 FROM server_space",
    )
    .bind("a".repeat(64))
    .bind(timestamp(due - 1).unwrap())
    .bind(timestamp(due - 1 + DAY).unwrap())
    .execute(store.pool())
    .await
    .unwrap();
    let mut planner = planner(store, clock);
    idle(planner.tick().await);
    clock.0.store(due, SeqCst);
    let pass = planner.tick().await;
    assert!(
        !pass.clock_untrusted && pass.failures.is_empty() && pass.refused.is_empty(),
        "{pass:?}"
    );
    let [(occurrence, Outcome::Started { system_id })] = pass.settled.as_slice() else {
        panic!("{pass:?}")
    };
    assert_eq!(occurrence.due_at_ms, due);
    assert_eq!(occurrence.schedule_id, "daily");
    idle(planner.tick().await);
    system_id.clone()
}

/// Only a delivered answer supplies results.report. No Argentic engine runs here.
pub(super) async fn finish(store: &SpaceStore, run: &str, answer: Option<Vec<u8>>) {
    let state = match answer {
        Some(body) => {
            let output = json!({"results":{"report":String::from_utf8(body).unwrap()}});
            json!({"verdict":"succeeded","activations":[{"result":{"kind":"completed","outputJson":output.to_string()}}]})
        }
        None => json!({"verdict":"failed","activations":[]}),
    };
    let mut tx = store.pool().begin().await.unwrap();
    sqlx::query("UPDATE engine_flow030_runs SET state_json=? WHERE system_id=?")
        .bind(state.to_string())
        .bind(run)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("UPDATE server_runs SET ended_at_ms=started_at_ms WHERE system_id=?")
        .bind(run)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

/// Deadline, delivered report and measured units of the linked run.
pub(super) type RunSummary = (i64, Option<String>, i64);

pub(super) async fn recovered(store: &Arc<SpaceStore>, clock: &TestClock, expected: &[RunSummary]) {
    idle(planner(store, clock).tick().await);
    let reports: Vec<RunSummary> = sqlx::query_as(
        "SELECT d.due_at_ms,
                json_extract(e.state_json, '$.activations[0].result.outputJson') ->> '$.results.report',
                (SELECT sum(measured_units) FROM server_macro_ai_calls WHERE system_id=d.system_id)
         FROM server_departures d JOIN architect_launch_schedule_runs l USING (schedule_id, due_at_ms, system_id)
         JOIN server_runs r USING (system_id) JOIN engine_flow030_runs e USING (system_id)
         WHERE d.state='started' AND r.ended_at_ms IS NOT NULL ORDER BY d.due_at_ms",
    )
    .fetch_all(store.pool())
    .await
    .unwrap();
    assert_eq!(reports, expected);
    let counts: (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM server_departures), (SELECT count(*) FROM server_runs)",
    )
    .fetch_one(store.pool())
    .await
    .unwrap();
    let n = i64::try_from(expected.len()).unwrap();
    assert_eq!(counts, (n, n));
}
