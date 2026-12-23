//! Real planners on two local test spaces with synthetic mandates, clocks
//! and a launcher that writes the run records without starting an engine.
use super::*;
use crate::{host::Kind, schedule::Schedules};
use macro_engine::schedule::{
    authorize_departure, DepartureLauncher, ObservedClock, Occurrence, Outcome, Planner, Repeat,
    TimingInput,
};

const HOUR: i64 = 3_600_000;

pub(super) async fn prepare(store: &SpaceStore, former: &Server, acknowledge: bool) -> i64 {
    let now = now_ms();
    // With an acknowledgement the old grant would still be valid at the
    // deadline. Without one, both planner clocks must reach its expiry.
    let due = now + HOUR + if acknowledge { 0 } else { MANDATE_MS };
    let timing = TimingInput {
        first_at_ms: due,
        time_zone: "UTC".into(),
        repeat: Repeat::Once,
    }
    .validate(now)
    .unwrap();
    let timing = serde_json::to_string(&timing).unwrap();
    execute(
        store,
        &format!(
            "UPDATE architect_launch_schedules SET timing_json = '{timing}', next_at_ms = {due};
             INSERT INTO server_schedules VALUES ('schedule', 'deploy-live', NULL)"
        ),
    )
    .await;
    grant(store, former, "mandate-former", 2, now).await;
    due
}

// Each agreement has its own immutable deployment revision and instance.
async fn grant(store: &SpaceStore, server: &Server, id: &str, revision: i64, at: i64) {
    let binding = server.associated.binding();
    let instance = &binding.instance_id;
    let hash = "c".repeat(64);
    let validated = timestamp(at).unwrap();
    let expires = timestamp(at + MANDATE_MS).unwrap();
    let configuration = json!({"mandate": {
        "mandate_id": id, "revision": 1, "account_id": binding.account_id,
        "instance_id": instance, "space_id": binding.space_id,
        "deployment_id": "deploy-live", "deployment_revision": revision,
        "plan_sha256": hash, "state": "active", "validated_at": validated,
        "expires_at": expires, "revoked_at": null, "applied_through_sequence": 0,
    }});
    execute(
        store,
        &format!(
            "BEGIN IMMEDIATE;
             INSERT INTO server_deployment_revisions VALUES
                 ('deploy-live', {revision}, 'blueprint', 1, '{hash}', '{configuration}');
             INSERT INTO server_mandates VALUES
                 ('{instance}', '{id}', 1, 'deploy-live', {revision}, '{hash}',
                  '{validated}', '{expires}', NULL, 0);
             UPDATE server_deployments SET active_revision = {revision}, mandate = 'active';
             COMMIT;"
        ),
    )
    .await;
}

struct Deadline(i64);

impl macro_engine::schedule::Clock for Deadline {
    fn now_ms(&self) -> i64 {
        self.0
    }
}

struct Launcher(Arc<SpaceStore>);

impl DepartureLauncher for Launcher {
    async fn launch(
        &self,
        occurrence: &Occurrence,
        clock: &ObservedClock,
    ) -> argentic_runtime::persistence::Result<()> {
        let schedules = Schedules::new(self.0.clone(), Kind::Owner);
        let mut tx = self.0.pool().begin().await.unwrap();
        let mut joined = schedules.join(&mut tx).await?;
        authorize_departure(&mut joined, clock, occurrence).await?;
        drop(joined);
        let revision = occurrence.scope.deployment_revision;
        let due = occurrence.due_at_ms;
        let hash = &occurrence.scope.plan_sha256;
        let sql = format!(
            r#"INSERT INTO engine_flow030_runs VALUES
                ('scheduled', 'flow', 'snap', '0', '{{}}', '{{}}',
                 '{{"verdict":null,"stopping":false,"activations":[]}}');
             INSERT INTO engine_start030_requests VALUES
                ('request-scheduled', '{{}}', 'scheduled', 'flow', 'snap', '0', '{{}}', '{{}}');
             INSERT INTO architect_launch_runs VALUES
                ('scheduled', 'blueprint', 1, '{hash}', NULL, '/synthetic/scheduled', 0, '{{}}');
             INSERT INTO server_runs VALUES ('scheduled', 'deploy-live', {revision}, NULL, {due}, NULL);"#
        );
        sqlx::raw_sql(sqlx::AssertSqlSafe(sql))
            .execute(&mut *tx)
            .await
            .unwrap();
        schedules
            .join(&mut tx)
            .await?
            .link_run(occurrence, "scheduled")
            .await?;
        tx.commit().await.unwrap();
        Ok(())
    }
}

fn planner(store: &Arc<SpaceStore>, due: i64) -> Planner<Schedules, Launcher> {
    Planner::new(
        Schedules::new(store.clone(), Kind::Owner),
        Deadline(due),
        Launcher(store.clone()),
    )
}

pub(super) async fn check(
    old: SpaceStore,
    restored: SpaceStore,
    new: &Server,
    due: i64,
    acknowledge: bool,
) {
    // The pre-backup run must not mask a duplicate by keeping B busy.
    execute(
        &old,
        "UPDATE server_runs SET ended_at_ms = 6 WHERE system_id = 'live'",
    )
    .await;
    grant(&restored, new, "mandate-new", 3, due - HOUR / 2).await;
    let (old, restored) = (Arc::new(old), Arc::new(restored));
    let mut former = planner(&old, due);
    let mut current = planner(&restored, due);
    let (left, right) = tokio::join!(former.tick(), current.tick());
    assert!(left.settled.is_empty() && !left.clock_untrusted);
    if acknowledge {
        assert_eq!(left.failures.len(), 1);
        assert_eq!(left.failures[0].code, "SPACE_ADMISSION_CLOSED");
    } else {
        assert!(left.failures.is_empty());
        assert!(matches!(left.refused.as_slice(), [item]
            if item.schedule_id == "schedule" && item.last_due_at_ms == due
                && item.refusal.code() == "mandate_expired"));
    }
    assert!(right.failures.is_empty() && right.refused.is_empty());
    assert!(matches!(right.settled.as_slice(),
        [(occurrence, Outcome::Started { .. })] if occurrence.due_at_ms == due
            && occurrence.scope.instance_id == new.associated.binding().instance_id));

    // Repeat the same deadline with fresh planners, then inspect both databases.
    drop((former, current));
    for (store, expected) in [(&old, 0_i64), (&restored, 1)] {
        let replay = planner(store, due).tick().await;
        assert!(replay.settled.is_empty() && replay.refused.is_empty());
        assert_eq!(
            replay.failures.len(),
            usize::from(expected == 0 && acknowledge)
        );
        let effects: (i64, i64, i64, i64) = sqlx::query_as(
            "SELECT (SELECT count(*) FROM server_runs WHERE system_id <> 'live'),
                    (SELECT count(*) FROM architect_launch_schedule_runs),
                    (SELECT count(*) FROM server_departures WHERE state <> 'refused'),
                    (SELECT count(*) FROM server_departures d
                     JOIN architect_launch_schedule_runs l USING (schedule_id, due_at_ms, system_id)
                     JOIN server_runs r USING (system_id, deployment_id, revision)
                     WHERE d.schedule_id = 'schedule' AND d.due_at_ms = ? AND d.state = 'started')",
        )
        .bind(due)
        .fetch_one(store.pool())
        .await
        .unwrap();
        assert_eq!(effects, (expected, expected, expected, expected));
    }
    Arc::try_unwrap(old).unwrap().close().await;
    Arc::try_unwrap(restored).unwrap().close().await;
}
