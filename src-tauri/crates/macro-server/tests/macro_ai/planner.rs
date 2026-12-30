//! Real guest planner and storage. The runs and their results come from the
//! engine of [`GuestEngine`].
use super::engine::{EngineLauncher, GuestEngine};
use super::*;
use macro_engine::schedule::{Outcome, Planner, Repeat, TickReport, TimingInput};
use macro_server::{connect::canonical::timestamp, schedule::Schedules};

/// 11, 12 and 13 January 2026 at 08:00 in Paris.
pub(super) const FIRST: i64 = RENEWED + DAY - HOUR;
pub(super) const SECOND: i64 = FIRST + DAY;
pub(super) const THIRD: i64 = SECOND + DAY;

impl macro_engine::schedule::Clock for TestClock {
    fn now_ms(&self) -> i64 {
        self.now()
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

fn planner(
    store: &Arc<SpaceStore>,
    clock: &TestClock,
    engine: &Arc<GuestEngine>,
) -> Planner<Schedules, EngineLauncher> {
    Planner::new(
        Schedules::new(store.clone(), Kind::Guest),
        clock.clone(),
        EngineLauncher(engine.clone()),
    )
}

/// Outcome of the only departure of a morning.
pub(super) async fn depart(
    store: &Arc<SpaceStore>,
    clock: &TestClock,
    engine: &Arc<GuestEngine>,
    due: i64,
) -> Outcome {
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
    let mut planner = planner(store, clock, engine);
    idle(planner.tick().await);
    clock.0.store(due, SeqCst);
    let pass = planner.tick().await;
    assert!(
        !pass.clock_untrusted && pass.failures.is_empty() && pass.refused.is_empty(),
        "{pass:?}"
    );
    let [(occurrence, outcome)] = pass.settled.as_slice() else {
        panic!("{pass:?}")
    };
    assert_eq!(occurrence.due_at_ms, due);
    assert_eq!(occurrence.schedule_id, "daily");
    idle(planner.tick().await);
    outcome.clone()
}

/// Deadline, verdict of the engine, submitted report and measured units.
pub(super) type RunSummary = (i64, String, Option<String>, i64);

/// Everything is read from the journals of the engine and of Macro AI.
pub(super) async fn recorded(store: &SpaceStore) -> Vec<RunSummary> {
    let counts: (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM server_departures WHERE state = 'started'),
                (SELECT count(*) FROM server_runs),
                (SELECT count(*) FROM engine_flow030_runs)",
    )
    .fetch_one(store.pool())
    .await
    .unwrap();
    let runs: Vec<RunSummary> = sqlx::query_as(
        "SELECT d.due_at_ms, e.state_json ->> '$.verdict',
                (SELECT json_extract(a.value, '$.result.outputJson') ->> '$.results.report'
                 FROM json_each(e.state_json, '$.activations') a
                 WHERE a.value ->> '$.result.kind' = 'completed'),
                (SELECT sum(measured_units) FROM server_macro_ai_calls
                 WHERE system_id = d.system_id)
         FROM server_departures d
         JOIN architect_launch_schedule_runs l USING (schedule_id, due_at_ms, system_id)
         JOIN server_runs r USING (system_id) JOIN engine_flow030_runs e USING (system_id)
         WHERE d.state = 'started' AND r.ended_at_ms IS NOT NULL ORDER BY d.due_at_ms",
    )
    .fetch_all(store.pool())
    .await
    .unwrap();
    let count = i64::try_from(runs.len()).unwrap();
    assert_eq!(counts, (count, count, count));
    runs
}

/// A new planner starts nothing again.
pub(super) async fn resumed(store: &Arc<SpaceStore>, clock: &TestClock, engine: &Arc<GuestEngine>) {
    idle(planner(store, clock, engine).tick().await);
}
