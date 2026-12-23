//! Scheduled departures on synthetic spaces, with the real planner and SQLite.
//! The launcher only writes the rows of a run: no engine, process or network.
#![cfg(target_os = "linux")]
#[allow(dead_code, reason = "shared by every test target")]
mod support;

use argentic_runtime::persistence::{failure, Result};
use macro_engine::schedule::*;
use macro_server::{
    connect::canonical::timestamp,
    host::Kind,
    identity::{effective_uid, ServerSpaceId, SpaceContext},
    lock::LockedSpace,
    recovery::{self, FormerStop, Reassociation, StopProof},
    schedule::Schedules,
    store::SpaceStore,
    vault::SpaceKey,
};
use serde_json::{json, Value};
use sqlx::AssertSqlSafe;
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicI64, Ordering::SeqCst},
        Arc, Mutex,
    },
    time::Duration,
};
use support::*;

const SECOND: i64 = 1_000;
const HOUR: i64 = 3_600 * SECOND;
const DAY: i64 = 24 * HOUR;
const RELAY: &str = "https://relay.example";

#[derive(Clone)]
struct TestClock(Arc<AtomicI64>);

impl TestClock {
    fn set(&self, now: i64) {
        self.0.store(now, SeqCst);
    }
}

impl Clock for TestClock {
    fn now_ms(&self) -> i64 {
        self.0.load(SeqCst)
    }
}

/// Admits a run as the real launcher must: check, create and link in one
/// transaction that belongs to someone else.
#[derive(Clone)]
struct Launcher {
    store: Arc<SpaceStore>,
    schedules: Schedules,
    clock: TestClock,
    /// Committed while the launch is being prepared.
    meanwhile: Arc<Mutex<Option<String>>>,
    advance: i64,
}

impl DepartureLauncher for Launcher {
    async fn launch(&self, occurrence: &Occurrence, clock: &ObservedClock) -> Result<()> {
        let change = self.meanwhile.lock().unwrap().take();
        if let Some(sql) = change {
            execute(&self.store, &sql).await;
        }
        self.clock.0.fetch_add(self.advance, SeqCst);
        // Deferred on purpose: joining must take the write lock by itself.
        let mut tx = self.store.pool().begin().await.unwrap();
        let mut joined = self.schedules.join(&mut tx).await?;
        authorize_departure(&mut joined, clock, occurrence).await?;
        let code = joined.commit().await.unwrap_err().code;
        assert_eq!(code, "CORRELATION", "only the owner commits");
        let id = format!("run-{}-{}", occurrence.schedule_id, occurrence.due_at_ms);
        let sql = manual_sql(&id, occurrence);
        sqlx::raw_sql(AssertSqlSafe(sql))
            .execute(&mut *tx)
            .await
            .map_err(|error| failure("SYNTHETIC_RUN", "", &error.to_string()))?;
        self.schedules
            .join(&mut tx)
            .await?
            .link_run(occurrence, &id)
            .await?;
        tx.commit().await.unwrap();
        Ok(())
    }
}

fn manual_sql(id: &str, occurrence: &Occurrence) -> String {
    let due = occurrence.due_at_ms;
    let (deployment, revision) = (
        &occurrence.scope.deployment_id,
        occurrence.scope.deployment_revision,
    );
    let hash = "c".repeat(64);
    format!(
        r#"INSERT INTO engine_flow030_runs VALUES
            ('{id}', 'flow', 'snap', '0', '{{}}', '{{}}',
             '{{"verdict":null,"stopping":false,"activations":[]}}');
        INSERT INTO engine_start030_requests VALUES
            ('request-{id}', '{{}}', '{id}', 'flow', 'snap', '0', '{{}}', '{{}}');
        INSERT INTO architect_launch_runs VALUES
            ('{id}', 'blueprint-{deployment}', 1, '{hash}', NULL, '/synthetic/{id}', 0, '{{}}');
        INSERT INTO server_runs VALUES ('{id}', '{deployment}', {revision}, NULL, {due}, NULL);"#
    )
}

async fn execute(store: &SpaceStore, sql: &str) {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await.unwrap();
    sqlx::raw_sql(AssertSqlSafe(sql.to_owned()))
        .execute(&mut *tx)
        .await
        .unwrap_or_else(|error| panic!("{error}: {sql}"));
    tx.commit().await.unwrap();
}

fn lock(id: &str, root: &Path) -> LockedSpace {
    let id = ServerSpaceId::parse(id).unwrap();
    SpaceContext::open(id, root.to_owned(), effective_uid())
        .unwrap()
        .lock()
        .unwrap()
}

async fn open(id: &str, root: &Path) -> Arc<SpaceStore> {
    let credentials = root.parent().unwrap();
    create_key(credentials);
    let key = SpaceKey::from_credentials(credentials).unwrap();
    Arc::new(SpaceStore::open(lock(id, root), key).await.unwrap())
}

struct Server {
    id: &'static str,
    kind: Kind,
    store: Arc<SpaceStore>,
    clock: TestClock,
}

impl Server {
    /// Associated space, one hour before `first`.
    async fn new(spaces: &Spaces, id: &'static str, kind: Kind) -> (Self, i64) {
        let store = open(id, &spaces.create(id)).await;

        execute(
            &store,
            &format!(
                "UPDATE server_space SET hold = 'none', relay_origin = '{RELAY}',
                 account_id = 'account-demo', instance_id = 'instance-{id}',
                 rights_validated_at_ms = 1"
            ),
        )
        .await;
        // After the real time, which a restoration records.
        let first = (SystemClock.now_ms() / HOUR + 2) * HOUR;
        let clock = TestClock(Arc::new(AtomicI64::new(first - HOUR)));
        let server = Self {
            id,
            kind,
            store,
            clock,
        };
        (server, first)
    }

    async fn personal(spaces: &Spaces) -> (Self, i64) {
        let (server, first) = Self::new(spaces, A, Kind::Owner).await;
        server.daily("daily", "report", first).await;
        (server, first)
    }

    fn schedules(&self) -> Schedules {
        Schedules::new(self.store.clone(), self.kind)
    }

    fn launcher(&self) -> Launcher {
        Launcher {
            store: self.store.clone(),
            schedules: self.schedules(),
            clock: self.clock.clone(),
            meanwhile: Arc::default(),
            advance: 0,
        }
    }

    fn planner(&self) -> Planner<Schedules, Launcher> {
        self.planner_with(self.launcher())
    }

    fn planner_with(&self, launcher: Launcher) -> Planner<Schedules, Launcher> {
        Planner::new(self.schedules(), self.clock.clone(), launcher)
    }

    /// Close everything, then open the same root as a new process would.
    async fn restart(self) -> Self {
        let (id, kind, clock) = (self.id, self.kind, self.clock.clone());
        let store = open(id, &self.stop().await).await;
        Self {
            id,
            kind,
            store,
            clock,
        }
    }

    /// Release the lock. No planner may remain.
    async fn stop(self) -> PathBuf {
        let root = self.store.space().context().root().to_owned();
        Arc::try_unwrap(self.store).unwrap().close().await;
        root
    }

    fn mandate(&self, deployment: &str, revision: i64, validated: i64) -> Value {
        json!({
            "mandate_id": format!("mandate-{deployment}"),
            "revision": revision,
            "account_id": "account-demo",
            "instance_id": format!("instance-{}", self.id),
            "space_id": self.id,
            "deployment_id": deployment,
            "deployment_revision": revision,
            "plan_sha256": plan(revision),
            "state": "active",
            "validated_at": timestamp(validated).unwrap(),
            "expires_at": timestamp(validated + DAY).unwrap(),
            "revoked_at": null,
            "applied_through_sequence": 0,
        })
    }

    fn revision_sql(&self, deployment: &str, revision: i64) -> String {
        let mandate = self.mandate(deployment, revision, self.clock.now_ms());
        let configuration = json!({ "format": "synthetic", "mandate": mandate });
        format!(
            "INSERT INTO server_deployment_revisions VALUES
                 ('{deployment}', {revision}, 'blueprint-{deployment}', 1, '{}', '{configuration}');
             INSERT INTO server_mandates VALUES ('instance-{}', 'mandate-{deployment}', {revision},
                 '{deployment}', {revision}, '{}', '{}', '{}', NULL, 0)
             ON CONFLICT DO UPDATE SET revision=excluded.revision, deployment_revision=excluded.deployment_revision,
                 plan_sha256=excluded.plan_sha256;
             UPDATE server_deployments SET active_revision = {revision}
             WHERE deployment_id = '{deployment}';",
            plan(revision), self.id, plan(revision), mandate["validated_at"].as_str().unwrap(), mandate["expires_at"].as_str().unwrap()
        )
    }

    /// Schedule a new deployment every 24 hours, with a mandate valid now.
    async fn daily(&self, id: &str, deployment: &str, first: i64) {
        let timing = TimingInput {
            first_at_ms: first,
            time_zone: "Europe/Paris".into(),
            repeat: Repeat::Hourly { hours: 24 },
        };
        let timing = timing.validate(first - 1).unwrap();
        let timing = serde_json::to_string(&timing).unwrap();
        let (artifact, hash) = ("f".repeat(36), "e".repeat(64));
        execute(
            &self.store,
            &format!(
                "INSERT INTO architect_projects (id, name) VALUES ('p-{deployment}', 'Synthetic');
                 INSERT INTO architect_blueprints
                     (id, project_id, name, artifact_id, storage_state)
                     VALUES ('blueprint-{deployment}', 'p-{deployment}', 'S', '{artifact}', 'draft');
                 INSERT INTO architect_versions
                     (blueprint_id, number, revision, artifact_id, storage_state, archive_sha256)
                     VALUES ('blueprint-{deployment}', 1, 1, '{artifact}', 'archive', '{hash}');
                 INSERT INTO server_deployments VALUES
                     ('{deployment}', 'system-{deployment}', 'enabled', 'active', 1);
                 {}
                 INSERT INTO architect_launch_schedules
                     (id, blueprint_id, number, settings_json, timing_json, next_at_ms)
                     VALUES ('{id}', 'blueprint-{deployment}', 1, '{{}}', '{timing}', {first});
                 INSERT INTO server_schedules VALUES ('{id}', '{deployment}', NULL);",
                self.revision_sql(deployment, 1)
            ),
        )
        .await;
    }

    /// What Connect integration will write after `mandate.validate`.
    async fn renew(&self, deployment: &str, validated: i64) {
        let mandate = self.mandate(deployment, 1, validated);
        execute(
            &self.store,
            &format!(
                "UPDATE server_mandates SET validated_at = '{}', expires_at = '{}' WHERE deployment_id = '{deployment}'",
                mandate["validated_at"].as_str().unwrap(), mandate["expires_at"].as_str().unwrap()
            ),
        )
        .await;
    }

    async fn finish_runs(&self) {
        execute(
            &self.store,
            "UPDATE server_runs SET ended_at_ms = started_at_ms",
        )
        .await;
    }

    /// Every departure as `schedule state code`, with its deadlines.
    async fn departures(&self) -> Vec<(String, i64, i64)> {
        sqlx::query_as(
            "SELECT schedule_id || ' ' || state || coalesce(' ' || code, ''),
                    first_due_at_ms, due_at_ms
             FROM server_departures ORDER BY due_at_ms, schedule_id",
        )
        .fetch_all(self.store.pool())
        .await
        .unwrap()
    }

    async fn number(&self, sql: &'static str) -> i64 {
        sqlx::query_scalar(sql)
            .fetch_one(self.store.pool())
            .await
            .unwrap()
    }

    async fn runs(&self) -> i64 {
        self.number("SELECT count(*) FROM architect_launch_schedule_runs")
            .await
    }

    async fn occurrence(&self, id: &str, due_at_ms: i64) -> Occurrence {
        let schedules = self.schedules();
        let mut tx = schedules.begin().await.unwrap();
        let schedule = tx.schedule(id).await.unwrap().unwrap();
        Occurrence {
            schedule_id: id.into(),
            due_at_ms,
            scope: schedule.scope,
        }
    }
}

fn plan(revision: i64) -> String {
    format!("{revision:064}")
}

fn row(text: &str, first: i64, last: i64) -> (String, i64, i64) {
    (text.into(), first, last)
}

fn failed(code: &str) -> Outcome {
    Outcome::Failed { code: code.into() }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_planners_start_each_deadline_once() {
    let spaces = Spaces::new();
    let (server, first) = Server::personal(&spaces).await;
    let mut planners: Vec<_> = (0..4).map(|_| server.planner()).collect();
    // A space has one planner, whose recovery settles every open reservation.
    // End theirs first, so that only the deadlines are in competition.
    for planner in &mut planners {
        assert!(planner.tick().await.failures.is_empty());
    }
    for day in 0..3 {
        let due = first + day * DAY;
        server.clock.set(due);
        server.renew("report", due).await;
        let passes: Vec<_> = planners
            .drain(..)
            .map(|mut planner| {
                tokio::spawn(async move {
                    let report = planner.tick().await;
                    (planner, report)
                })
            })
            .collect();
        for pass in passes {
            let (planner, report) = pass.await.unwrap();
            assert!(report.refused.is_empty(), "{report:?}");
            planners.push(planner);
        }
        assert_eq!(server.runs().await, day + 1);
        server.finish_runs().await;
    }
    let departures = server.departures().await;
    assert_eq!(departures.len(), 3);
    assert!(!departures.iter().any(|found| found.0.contains("refused")));
}

#[tokio::test]
async fn a_reservation_is_exclusive_unique_and_undone_when_dropped() {
    let spaces = Spaces::new();
    let (server, first) = Server::personal(&spaces).await;
    let occurrence = server.occurrence("daily", first).await;
    let schedules = server.schedules();
    let mut tx = schedules.begin().await.unwrap();
    tx.reserve(&occurrence).await.unwrap();
    // Another writer, such as a revocation, waits for the end.
    let waiting = tokio::time::timeout(Duration::from_millis(200), schedules.begin()).await;
    assert!(waiting.is_err());
    drop(tx);
    assert!(server.departures().await.is_empty());

    let mut tx = schedules.begin().await.unwrap();
    assert_eq!(
        tx.schedule("daily")
            .await
            .unwrap()
            .unwrap()
            .handled_through_ms,
        None
    );
    tx.reserve(&occurrence).await.unwrap();
    assert_eq!(tx.unsettled().await.unwrap(), [occurrence.clone()]);
    assert_eq!(
        tx.occupancy("report", None).await.unwrap(),
        Occupancy::Deployment { system_id: None }
    );
    tx.commit().await.unwrap();
    assert_eq!(
        server
            .number("SELECT next_at_ms FROM architect_launch_schedules")
            .await,
        first + DAY
    );
    for due in [first, first - DAY] {
        let mut tx = schedules.begin().await.unwrap();
        let again = Occurrence {
            due_at_ms: due,
            ..occurrence.clone()
        };
        let error = tx.reserve(&again).await.unwrap_err();
        assert_eq!(error.code, "SCHEDULE_ALREADY_HANDLED");
    }

    let mut tx = schedules.begin().await.unwrap();
    tx.settle(&occurrence, &Outcome::Interrupted).await.unwrap();
    let error = tx.settle(&occurrence, &failed("late")).await.unwrap_err();
    assert_eq!(error.code, "SCHEDULE_CONFLICT", "a result is final");
    tx.commit().await.unwrap();
    let rewrite = sqlx::query("UPDATE server_departures SET state = 'failed', code = 'late'")
        .execute(server.store.pool())
        .await;
    assert!(rewrite
        .unwrap_err()
        .to_string()
        .contains("immutable_departure"));
}

#[tokio::test]
async fn manual_run_between_reservation_and_launch_occupies_the_guest_space() {
    let spaces = Spaces::new();
    let (server, first) = Server::new(&spaces, A, Kind::Guest).await;
    server.daily("a", "report", first).await;
    server.daily("b", "digest", first + DAY).await;
    let other = server.occurrence("b", first + DAY).await;
    let launcher = server.launcher();
    *launcher.meanwhile.lock().unwrap() = Some(manual_sql("manual", &other));
    server.clock.set(first);
    let report = server.planner_with(launcher).tick().await;
    assert_eq!(report.settled[0].1, failed("space_busy"));
    assert_eq!(server.runs().await, 0);
    assert_eq!(server.number("SELECT count(*) FROM server_runs").await, 1);
}

#[tokio::test]
async fn simultaneous_deadlines_share_the_single_run_of_a_guest() {
    for (kind, expected) in [
        (Kind::Owner, ["a started", "b started"]),
        (Kind::Guest, ["a started", "b refused space_busy"]),
    ] {
        let spaces = Spaces::new();
        let (server, first) = Server::new(&spaces, A, kind).await;
        server.daily("a", "report", first).await;
        server.daily("b", "digest", first).await;
        let mut planner = server.planner();
        server.clock.set(first);
        assert!(planner.tick().await.failures.is_empty());
        let expected = expected.map(|text| row(text, first, first));
        assert_eq!(server.departures().await, expected);
        // The next day the first run is still active, and it is named.
        server.clock.set(first + DAY);
        let report = planner.tick().await;
        let system_id = Some(format!("run-a-{first}"));
        let refusal = &report.refused[0].refusal;
        // The mandate expired at the same time, and it is checked first.
        assert_eq!(refusal, &Refusal::Mandate(MandateRefusal::Expired));
        server.renew("report", first + 2 * DAY).await;
        server.clock.set(first + 2 * DAY);
        let report = planner.tick().await;
        let busy = Refusal::DeploymentBusy { system_id };
        assert_eq!(report.refused[0].refusal, busy);
    }
}

#[tokio::test]
async fn a_restart_records_missed_deadlines_without_catching_up() {
    let spaces = Spaces::new();
    let (mut server, first) = Server::personal(&spaces).await;
    server.planner().tick().await;
    server = server.restart().await;
    // Back 30 seconds after the third deadline.
    let back = first + 2 * DAY + 30 * SECOND;
    server.clock.set(back);
    server.renew("report", back).await;
    let mut planner = server.planner();
    for _ in 0..2 {
        assert!(planner.tick().await.failures.is_empty());
    }
    let missed = row("daily refused schedule_missed", first, first + 2 * DAY);
    assert_eq!(server.departures().await, [missed.clone()]);
    assert_eq!(server.runs().await, 0);
    server.clock.set(first + 3 * DAY);
    planner.tick().await;
    let started = row("daily started", first + 3 * DAY, first + 3 * DAY);
    assert_eq!(server.departures().await, [missed, started]);
}

#[tokio::test]
async fn a_restart_settles_reservations_from_their_link_only() {
    for linked in [false, true] {
        let spaces = Spaces::new();
        let (mut server, first) = Server::personal(&spaces).await;
        let occurrence = server.occurrence("daily", first).await;
        let schedules = server.schedules();
        let mut tx = schedules.begin().await.unwrap();
        tx.reserve(&occurrence).await.unwrap();
        tx.commit().await.unwrap();
        drop(schedules);
        let outcome = if linked {
            // The run was created, then its schedule removed, before the stop.
            let mut tx = server.store.pool().begin().await.unwrap();
            sqlx::raw_sql(AssertSqlSafe(manual_sql("run-1", &occurrence)))
                .execute(&mut *tx)
                .await
                .unwrap();
            server
                .schedules()
                .join(&mut tx)
                .await
                .unwrap()
                .link_run(&occurrence, "run-1")
                .await
                .unwrap();
            tx.commit().await.unwrap();
            execute(
                &server.store,
                "DELETE FROM architect_launch_schedules WHERE id = 'daily'",
            )
            .await;
            Outcome::Started {
                system_id: "run-1".into(),
            }
        } else {
            Outcome::Interrupted
        };
        server = server.restart().await;
        server.clock.set(first);
        let mut planner = server.planner();
        let report = planner.tick().await;
        assert_eq!(report.settled, [(occurrence, outcome)]);
        assert!(planner.tick().await.settled.is_empty());
        assert_eq!(server.departures().await.len(), 1, "never launched again");
    }
}

#[tokio::test]
async fn the_latest_instant_survives_a_refusal_and_a_restart() {
    let spaces = Spaces::new();
    let (mut server, first) = Server::personal(&spaces).await;
    let mut launcher = server.launcher();
    // The launch sees a clock one day ahead, which expires the mandate.
    launcher.advance = DAY;
    let mut planner = server.planner_with(launcher);
    server.clock.set(first);
    let report = planner.tick().await;
    assert_eq!(report.settled[0].1, failed("mandate_expired"));
    drop(planner);
    server = server.restart().await;
    let floor = "SELECT clock_floor_ms FROM server_space";
    assert_eq!(server.number(floor).await, first + DAY);

    // Set back, the clock neither extends a mandate nor lowers the floor.
    server.clock.set(first + SECOND);
    server.daily("late", "digest", first + 2 * SECOND).await;
    let mut planner = server.planner();
    server.clock.set(first + 2 * SECOND);
    let report = planner.tick().await;
    assert!(report.clock_untrusted);
    let refusal = Refusal::Mandate(MandateRefusal::ClockUntrusted);
    assert_eq!(report.refused[0].refusal, refusal);
    assert_eq!(server.number(floor).await, first + DAY);
    assert_eq!(server.runs().await, 0);
}

#[tokio::test]
async fn revoked_absent_and_damaged_mandates_start_nothing() {
    let spaces = Spaces::new();
    let (server, first) = Server::personal(&spaces).await;
    let mut planner = server.planner();
    let mut expected = Vec::new();
    for (day, state) in [(0, "revoked"), (1, "none")] {
        let due = first + day * DAY;
        // A renewal that arrives late does not undo the revocation.
        server.renew("report", due).await;
        let sql = format!("UPDATE server_deployments SET mandate = '{state}'");
        execute(&server.store, &sql).await;
        server.clock.set(due);
        assert!(planner.tick().await.failures.is_empty());
        let code = if state == "none" { "missing" } else { state };
        expected.push(row(&format!("daily refused mandate_{code}"), due, due));
    }
    assert_eq!(server.departures().await, expected);

    // Damage only blocks its own schedule, and does not consume the deadline.
    let due = first + 2 * DAY;
    execute(
        &server.store,
        "UPDATE server_deployments SET mandate = 'active';
         UPDATE server_mandates SET revision = revision + 1",
    )
    .await;
    server.clock.set(due - SECOND);
    server.daily("other", "digest", due).await;
    server.clock.set(due);
    let report = planner.tick().await;
    assert_eq!(report.failures[0].code, "INVALID_SCHEDULE_DATA");
    expected.push(row("other started", due, due));
    assert_eq!(server.departures().await, expected);
}

#[tokio::test]
async fn a_change_during_preparation_cancels_the_reserved_departure() {
    for (code, change) in [
        (
            "mandate_revoked",
            "UPDATE server_deployments SET mandate = 'revoked'",
        ),
        (
            "deployment_suspended",
            "UPDATE server_deployments SET state = 'suspended'",
        ),
        (
            "deployment_suspended",
            "UPDATE architect_launch_schedules SET suspended = 1",
        ),
        (
            "SCHEDULE_CANCELLED",
            "DELETE FROM architect_launch_schedules",
        ),
        (
            "SCHEDULE_CANCELLED",
            "UPDATE server_deployments SET mandate = 'none', state = 'removed'",
        ),
        ("SCHEDULE_CHANGED", "update"),
        (
            "SPACE_ADMISSION_CLOSED",
            "UPDATE server_space SET hold = 'restore'",
        ),
    ] {
        let spaces = Spaces::new();
        let (server, first) = Server::personal(&spaces).await;
        let change = match change {
            "update" => server.revision_sql("report", 2),
            sql => sql.to_owned(),
        };
        let launcher = server.launcher();
        *launcher.meanwhile.lock().unwrap() = Some(change);
        let mut planner = server.planner_with(launcher);
        server.clock.set(first);
        let report = planner.tick().await;
        assert_eq!(server.runs().await, 0, "{code}");
        if code == "SPACE_ADMISSION_CLOSED" {
            // Kept for the recovery that follows the release.
            assert_eq!(report.failures[0].code, code);
            let kept = [row("daily reserved", first, first)];
            assert_eq!(server.departures().await, kept);
        } else {
            assert_eq!(report.settled[0].1, failed(code));
            assert!(planner.tick().await.settled.is_empty(), "never retried");
        }
    }
}

#[tokio::test]
async fn only_an_agreed_and_readable_schedule_is_planned() {
    let spaces = Spaces::new();
    let (server, first) = Server::personal(&spaces).await;
    server.daily("desktop", "digest", first).await;
    server.daily("unbound", "weather", first).await;
    server.daily("removed", "archive", first).await;
    execute(
        &server.store,
        "UPDATE architect_launch_schedules
         SET timing_json = json_remove(timing_json, '$.time_zone') WHERE id = 'desktop';
         DELETE FROM server_schedules WHERE schedule_id = 'unbound';
         UPDATE server_deployments SET state = 'removed', mandate = 'revoked'
         WHERE deployment_id = 'archive'",
    )
    .await;
    let mut planner = server.planner();
    server.clock.set(first);
    let report = planner.tick().await;
    let failures: Vec<_> = report.failures.iter().map(|f| &f.pointer[..]).collect();
    assert_eq!(failures, ["desktop", "unbound"]);
    let started = [row("daily started", first, first)];
    assert_eq!(server.departures().await, started);
}

#[tokio::test]
async fn a_restored_space_plans_nothing_until_a_new_agreement() {
    let spaces = Spaces::new();
    let (server, first) = Server::personal(&spaces).await;
    let occurrence = server.occurrence("daily", first).await;
    let schedules = server.schedules();
    let mut tx = schedules.begin().await.unwrap();
    tx.reserve(&occurrence).await.unwrap();
    tx.commit().await.unwrap();
    drop(schedules);

    let (kind, clock) = (server.kind, server.clock.clone());
    let root = server.stop().await;
    let backup = spaces.path().join("backup");
    recovery::back_up(lock(A, &root), &backup).await.unwrap();
    recovery::restore(lock(A, &root), &backup).await.unwrap();
    let server = Server {
        id: A,
        kind,
        store: open(A, &root).await,
        clock,
    };
    assert!(recovery::reconcile(&server.store).await.unwrap().on_hold);

    server.clock.set(first + DAY);
    let mut planner = server.planner();
    let report = planner.tick().await;
    assert_eq!(report.failures[0].code, "SPACE_ADMISSION_CLOSED");
    let mut db = server.store.pool().begin().await.unwrap();
    let error = server.schedules().join(&mut db).await.unwrap_err();
    assert_eq!(error.code, "SPACE_ADMISSION_CLOSED");
    drop(db);
    let reserved = row("daily reserved", first, first);
    assert_eq!(server.departures().await, [reserved]);

    let association = Reassociation {
        relay_origin: RELAY.into(),
        account_id: "account-demo".into(),
        instance_id: "instance-new".into(),
        rights_generation: 1,
        rights_validated_at_ms: SystemClock.now_ms(),
    };
    let stop = FormerStop {
        relay_origin: RELAY.into(),
        instance_id: format!("instance-{A}"),
        proof: StopProof::Acknowledged,
    };
    recovery::release_hold(&server.store, &association, &[stop])
        .await
        .unwrap();
    // The old reservation keeps its former scope and is not launched again. The
    // old mandate names the former instance.
    let report = planner.tick().await;
    assert_eq!(report.settled, [(occurrence, Outcome::Interrupted)]);
    assert_eq!(
        server.departures().await,
        [
            row("daily interrupted", first, first),
            row("daily refused mandate_scope", first + DAY, first + DAY)
        ]
    );
    assert_eq!(server.runs().await, 0);
}

#[tokio::test]
async fn spaces_with_the_same_identifiers_never_mix() {
    let spaces = Spaces::new();
    let (left, first) = Server::personal(&spaces).await;
    let (right, _) = Server::new(&spaces, B, Kind::Guest).await;
    right.daily("daily", "report", first).await;
    left.clock.set(first);
    left.planner().tick().await;
    assert_eq!(left.runs().await, 1);
    assert_eq!(right.runs().await, 0);
    assert!(right.departures().await.is_empty());
    let floor = "SELECT clock_floor_ms FROM server_space";
    assert_eq!(right.number(floor).await, 0);

    // The transaction of a space is refused by the schedules of another one.
    let mut tx = right.store.pool().begin().await.unwrap();
    let error = left.schedules().join(&mut tx).await.unwrap_err();
    assert_eq!(error.code, "SPACE_IDENTITY_MISMATCH");
    drop(tx);
    // A mandate copied from the other space does not cover this one.
    execute(
        &right.store,
        &format!(
            "
        INSERT INTO server_mandates SELECT 'instance-{A}', mandate_id, revision, deployment_id,
        deployment_revision, plan_sha256, validated_at, '{}', NULL, 0 FROM server_mandates; DELETE FROM server_mandates WHERE instance_id = 'instance-{B}'",
            timestamp(first + DAY).unwrap()
        ),
    )
    .await;
    let mut planner = right.planner();
    right.clock.set(first);
    planner.tick().await;
    assert_eq!(right.runs().await, 0);
    assert_eq!(
        right.departures().await,
        [row("daily refused mandate_missing", first, first)]
    );
}

#[tokio::test]
async fn missing_departure_table_fails_closed() {
    let spaces = Spaces::new();
    let store = open(A, &spaces.create(A)).await;
    execute(
        &store,
        "UPDATE server_space SET hold = 'none', relay_origin = 'r', account_id = 'a',
         instance_id = 'i', rights_validated_at_ms = 1;
         DROP TABLE IF EXISTS server_departures",
    )
    .await;
    let clock = TestClock(Arc::new(AtomicI64::new(DAY)));
    let server = Server {
        id: A,
        kind: Kind::Owner,
        store,
        clock,
    };
    let report = server.planner().tick().await;
    assert_eq!(report.failures[0].code, "SPACE_STORAGE_FAILED");
    assert!(!report.failures[0].message.contains("server_departures"));
}
