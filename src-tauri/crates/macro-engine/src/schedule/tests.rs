use super::*;
use argentic_runtime::persistence::{failure, Result};
use chrono::{DateTime, Utc};
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicI64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::sync::{Mutex as AsyncMutex, MutexGuard};

const SECOND: i64 = 1_000;
const HOUR: i64 = 3_600 * SECOND;
const DAY: i64 = 24 * HOUR;

fn at(text: &str) -> i64 {
    text.parse::<DateTime<Utc>>().unwrap().timestamp_millis()
}

fn date(millis: i64) -> DateTime<Utc> {
    DateTime::from_timestamp_millis(millis).unwrap()
}

#[derive(Clone)]
struct TestClock(Arc<AtomicI64>);

impl TestClock {
    fn set(&self, now: i64) {
        self.0.store(now, Ordering::SeqCst);
    }
}

impl Clock for TestClock {
    fn now_ms(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
}

/// Durable state. It survives the planner, as SQLite survives the process.
#[derive(Clone, Default)]
struct State {
    last_observed: i64,
    schedules: BTreeMap<String, Schedule>,
    mandates: BTreeMap<String, Mandate>,
    reserved: Vec<Occurrence>,
    runs: Vec<(Occurrence, String)>,
    active: BTreeMap<String, String>,
    single_run: bool,
    refused: Vec<RefusedDepartures>,
    settled: Vec<(Occurrence, Outcome)>,
    unreadable: Option<String>,
    failing_settles: u32,
}

#[derive(Clone, Default)]
struct Store(Arc<AsyncMutex<State>>);

struct Transaction<'a> {
    committed: MutexGuard<'a, State>,
    draft: State,
}

impl ScheduleStore for Store {
    type Transaction<'a> = Transaction<'a>;

    async fn begin(&self) -> Result<Transaction<'_>> {
        let committed = self.0.lock().await;
        let draft = committed.clone();
        Ok(Transaction { committed, draft })
    }
}

impl ScheduleTransaction for Transaction<'_> {
    async fn observe_clock(&mut self, now_ms: i64) -> Result<i64> {
        let previous = self.draft.last_observed;
        self.draft.last_observed = previous.max(now_ms);
        Ok(previous)
    }
    async fn schedule_ids(&mut self) -> Result<Vec<String>> {
        Ok(self.draft.schedules.keys().cloned().collect())
    }
    async fn schedule(&mut self, id: &str) -> Result<Option<Schedule>> {
        if self.draft.unreadable.as_deref() == Some(id) {
            return Err(failure("INVALID_SCHEDULE_DATA", id, "Unreadable"));
        }
        Ok(self.draft.schedules.get(id).cloned())
    }
    async fn mandate(&mut self, deployment_id: &str) -> Result<Option<Mandate>> {
        Ok(self.draft.mandates.get(deployment_id).cloned())
    }
    async fn occupancy(
        &mut self,
        deployment_id: &str,
        except: Option<&Occurrence>,
    ) -> Result<Occupancy> {
        let state = &self.draft;
        let busy = state
            .active
            .iter()
            .map(|(deployment, run)| (deployment, Some(run.clone())))
            .chain(
                state
                    .reserved
                    .iter()
                    .filter(|o| Some(*o) != except)
                    .map(|o| (&o.scope.deployment_id, None)),
            )
            .collect::<Vec<_>>();
        if let Some((_, run)) = busy.iter().find(|(id, _)| *id == deployment_id) {
            return Ok(Occupancy::Deployment {
                system_id: run.clone(),
            });
        }
        Ok(match busy.first().filter(|_| state.single_run) {
            Some((_, run)) => Occupancy::Space {
                system_id: run.clone(),
            },
            None => Occupancy::Free,
        })
    }
    async fn refuse(&mut self, refused: &RefusedDepartures) -> Result<()> {
        self.handled(&refused.schedule_id, refused.last_due_at_ms);
        self.draft.refused.push(refused.clone());
        Ok(())
    }
    async fn reserve(&mut self, occurrence: &Occurrence) -> Result<()> {
        self.handled(&occurrence.schedule_id, occurrence.due_at_ms);
        self.draft.reserved.push(occurrence.clone());
        Ok(())
    }
    async fn unsettled(&mut self) -> Result<Vec<Occurrence>> {
        Ok(self.draft.reserved.clone())
    }
    async fn linked_run(&mut self, occurrence: &Occurrence) -> Result<Option<String>> {
        let run = self.draft.runs.iter().find(|(o, _)| o == occurrence);
        Ok(run.map(|(_, id)| id.clone()))
    }
    async fn settle(&mut self, occurrence: &Occurrence, outcome: Outcome) -> Result<Outcome> {
        if self.committed.failing_settles > 0 {
            self.committed.failing_settles -= 1;
            return Err(failure("STORAGE", "", "Unavailable"));
        }
        self.draft.reserved.retain(|o| o != occurrence);
        self.draft
            .settled
            .push((occurrence.clone(), outcome.clone()));
        Ok(outcome)
    }
    async fn commit(mut self) -> Result<()> {
        *self.committed = self.draft;
        Ok(())
    }
}

impl Transaction<'_> {
    fn handled(&mut self, id: &str, due: i64) {
        let handled = &mut self.draft.schedules.get_mut(id).unwrap().handled_through_ms;
        assert!(
            handled.is_none_or(|previous| previous < due),
            "repeated deadline"
        );
        *handled = Some(due);
    }
}

type Change = Box<dyn Fn(&mut State, &TestClock) + Send + Sync>;

/// Admits a run like the real launch must: check again, then link, atomically.
#[derive(Clone)]
struct Launcher {
    store: Store,
    clock: TestClock,
    /// Something that happens while the launch is being prepared.
    meanwhile: Arc<Mutex<Option<Change>>>,
    fail_after_commit: bool,
}

impl DepartureLauncher for Launcher {
    async fn launch(&self, occurrence: &Occurrence, clock: &ObservedClock) -> Result<()> {
        if let Some(change) = self.meanwhile.lock().unwrap().take() {
            let mut state = self.store.0.try_lock().unwrap();
            change(&mut state, &self.clock);
        }
        let mut tx = self.store.begin().await?;
        authorize_departure(&mut tx, clock, occurrence).await?;
        let id = format!("run-{}", tx.draft.runs.len() + 1);
        tx.draft.runs.push((occurrence.clone(), id.clone()));
        tx.draft
            .active
            .insert(occurrence.scope.deployment_id.clone(), id);
        tx.commit().await?;
        if self.fail_after_commit {
            return Err(failure("LOST_RESPONSE", "", "Unknown result"));
        }
        Ok(())
    }
}

struct Fixture {
    store: Store,
    clock: TestClock,
    launcher: Launcher,
}

fn scope(deployment: &str) -> MandateScope {
    MandateScope {
        account_id: "account-alice".into(),
        instance_id: "instance-alice-01".into(),
        space_id: "space-alice-01".into(),
        deployment_id: deployment.into(),
        deployment_revision: 1,
        plan_sha256: "a".repeat(64),
    }
}

impl Fixture {
    fn new(now: i64) -> Self {
        let clock = TestClock(Arc::new(AtomicI64::new(now)));
        let store = Store::default();
        let launcher = Launcher {
            store: store.clone(),
            clock: clock.clone(),
            meanwhile: Arc::default(),
            fail_after_commit: false,
        };
        Self {
            store,
            clock,
            launcher,
        }
    }

    /// Start, or restart, the planner on the same durable state.
    fn planner(&self) -> Planner<Store, Launcher> {
        Planner::new(
            self.store.clone(),
            self.clock.clone(),
            self.launcher.clone(),
        )
    }

    fn state<T>(&self, use_state: impl FnOnce(&mut State) -> T) -> T {
        use_state(&mut self.store.0.try_lock().unwrap())
    }

    /// Add a daily schedule to its own deployment, validated by Connect now.
    fn daily(&self, id: &str, deployment: &str, first: i64, zone: &str) {
        let now = self.clock.now_ms();
        let input = TimingInput {
            first_at_ms: first,
            time_zone: zone.into(),
            repeat: Repeat::Daily,
        };
        let schedule = Schedule {
            id: id.into(),
            scope: scope(deployment),
            timing: input.validate(now).unwrap(),
            handled_through_ms: None,
            suspended: false,
        };
        self.state(|state| state.schedules.insert(id.into(), schedule));
        self.validate(deployment, now);
    }

    fn validate(&self, deployment: &str, now: i64) {
        let scope = scope(deployment);
        let mandate = Mandate {
            mandate_id: format!("mandate-{deployment}"),
            revision: 1,
            account_id: scope.account_id,
            instance_id: scope.instance_id,
            space_id: scope.space_id,
            deployment_id: scope.deployment_id,
            deployment_revision: scope.deployment_revision,
            plan_sha256: scope.plan_sha256,
            state: MandateState::Active,
            validated_at: date(now),
            expires_at: date(now + DAY),
            revoked_at: None,
            applied_through_sequence: 0,
        };
        self.state(|state| state.mandates.insert(deployment.into(), mandate));
    }

    fn finish_runs(&self) {
        self.state(|state| state.active.clear());
    }

    fn run_dates(&self) -> Vec<i64> {
        self.state(|state| state.runs.iter().map(|(o, _)| o.due_at_ms).collect())
    }

    /// Refusals as code, first deadline and last deadline.
    fn refusals(&self) -> Vec<(&'static str, i64, i64)> {
        self.state(|state| {
            let refused = state.refused.iter();
            refused
                .map(|r| (r.refusal.code(), r.first_due_at_ms, r.last_due_at_ms))
                .collect()
        })
    }
}

#[tokio::test]
async fn eight_in_paris_starts_once_a_day_across_the_clock_change() {
    let first = at("2027-03-27T07:00:00Z");
    let test = Fixture::new(first - HOUR);
    test.daily("daily", "report", first, "Europe/Paris");
    let mut planner = test.planner();
    // Pass every ten seconds for three days, renewing the mandate each day.
    for now in (first - HOUR..first + 2 * DAY + HOUR).step_by(10_000) {
        test.clock.set(now);
        if (now - first) % DAY == 0 {
            test.validate("report", now);
        }
        assert!(planner.tick().await.failures.is_empty());
        test.finish_runs();
    }
    assert_eq!(
        test.run_dates(),
        [
            first,
            at("2027-03-28T06:00:00Z"),
            at("2027-03-29T06:00:00Z")
        ]
    );
    assert!(test.refusals().is_empty());
}

#[tokio::test]
async fn departures_stop_exactly_24_hours_after_the_last_validation() {
    let validated = at("2027-01-10T08:00:00Z");
    for (first, allowed) in [
        (validated + DAY - 1, true),
        (validated + DAY, false),
        (validated + DAY + 1, false),
    ] {
        let test = Fixture::new(validated);
        test.daily("daily", "report", first, "UTC");
        // Connect stays unreachable, and restarting gives no extra time.
        test.planner().tick().await;
        test.clock.set(first - SECOND);
        let mut planner = test.planner();
        planner.tick().await;
        test.clock.set(first);
        planner.tick().await;
        if allowed {
            assert_eq!(test.run_dates(), [first]);
            assert!(test.refusals().is_empty());
        } else {
            assert!(test.run_dates().is_empty());
            assert_eq!(test.refusals(), [("mandate_expired", first, first)]);
            assert!(test.state(|state| state.reserved.is_empty() && state.settled.is_empty()));
        }
    }
}

#[tokio::test]
async fn a_revocation_blocks_the_next_departure_until_a_new_mandate() {
    let first = at("2027-01-10T07:00:00Z");
    let test = Fixture::new(first - HOUR);
    test.daily("daily", "report", first, "Europe/Paris");
    let mut planner = test.planner();
    test.state(|state| {
        let mandate = state.mandates.get_mut("report").unwrap();
        mandate.revoke(date(first - SECOND));
    });
    test.clock.set(first);
    planner.tick().await;
    assert_eq!(test.refusals(), [("mandate_revoked", first, first)]);
    test.state(|state| state.mandates.clear());
    test.clock.set(first + DAY);
    planner.tick().await;
    assert_eq!(test.refusals()[1].0, "mandate_missing");
    // A new agreement creates a new mandate.
    test.validate("report", first + DAY + SECOND);
    test.clock.set(first + 2 * DAY);
    planner.tick().await;
    assert_eq!(test.run_dates(), [first + 2 * DAY]);
}

#[tokio::test]
async fn changes_during_preparation_cancel_the_reserved_departure() {
    let first = at("2027-01-10T07:00:00Z");
    let changes: [(&str, Change); 5] = [
        (
            "mandate_revoked",
            Box::new(|state, clock| {
                let mandate = state.mandates.get_mut("report").unwrap();
                mandate.revoke(date(clock.now_ms()));
            }),
        ),
        (
            "mandate_expired",
            Box::new(|_, clock| clock.set(clock.now_ms() + DAY)),
        ),
        (
            "clock_untrusted",
            Box::new(|_, clock| clock.set(clock.now_ms() - 1)),
        ),
        (
            "deployment_suspended",
            Box::new(|state, _| state.schedules.get_mut("daily").unwrap().suspended = true),
        ),
        (
            "SCHEDULE_CHANGED",
            Box::new(|state, _| {
                let schedule = state.schedules.get_mut("daily").unwrap();
                schedule.scope.deployment_revision = 2;
            }),
        ),
    ];
    for (code, change) in changes {
        let test = Fixture::new(first - HOUR);
        test.daily("daily", "report", first, "UTC");
        let mut planner = test.planner();
        *test.launcher.meanwhile.lock().unwrap() = Some(change);
        test.clock.set(first);
        let report = planner.tick().await;
        let expected = Outcome::Failed { code: code.into() };
        assert_eq!(report.settled[0].1, expected);
        assert!(test.run_dates().is_empty());
        assert!(planner.tick().await.settled.is_empty(), "never retried");
    }
}

#[tokio::test]
async fn a_refused_launch_keeps_the_latest_observed_instant() {
    let first = at("2027-01-10T07:00:00Z");
    // The second case also loses the first attempt to record the result.
    for failing_settles in [0, 1] {
        let test = Fixture::new(first - HOUR);
        test.daily("daily", "report", first, "UTC");
        test.state(|state| state.failing_settles = failing_settles);
        let mut planner = test.planner();
        planner.tick().await;
        let expire: Change = Box::new(|_, clock| clock.set(clock.now_ms() + DAY));
        *test.launcher.meanwhile.lock().unwrap() = Some(expire);
        test.clock.set(first);
        let report = planner.tick().await;
        // The clock goes back right after the refusal.
        test.clock.set(first + SECOND);
        if failing_settles == 0 {
            let code = "mandate_expired".into();
            assert_eq!(report.settled[0].1, Outcome::Failed { code });
        } else {
            assert_eq!(report.failures[0].code, "STORAGE");
            assert!(planner.tick().await.clock_untrusted);
        }
        assert_eq!(test.state(|state| state.last_observed), first + DAY);
        // The instant survives the process, so a restart regains no time.
        assert!(test.planner().tick().await.clock_untrusted);
        assert!(test.run_dates().is_empty());
    }
}

#[tokio::test]
async fn a_reservation_already_linked_to_a_run_cannot_start_another() {
    let first = at("2027-01-10T07:00:00Z");
    let test = Fixture::new(first - HOUR);
    test.daily("daily", "report", first, "UTC");
    let occurrence = Occurrence {
        schedule_id: "daily".into(),
        due_at_ms: first,
        scope: scope("report"),
    };
    test.state(|state| state.reserved.push(occurrence.clone()));
    let clock = ObservedClock::new(test.clock.clone());
    test.launcher.launch(&occurrence, &clock).await.unwrap();
    let error = test.launcher.launch(&occurrence, &clock).await.unwrap_err();
    assert_eq!(error.code, "SCHEDULE_ALREADY_STARTED");
    assert_eq!(test.run_dates(), [first]);
}

#[tokio::test]
async fn deadlines_missed_while_stopped_are_recorded_without_catching_up() {
    let first = at("2027-01-10T07:00:00Z");
    let test = Fixture::new(first - HOUR);
    test.daily("daily", "report", first, "UTC");
    test.planner().tick().await;
    // Back 30 seconds after the third deadline: late, even within the tolerance.
    let back = first + 2 * DAY + 30 * SECOND;
    test.clock.set(back);
    test.validate("report", back);
    let mut planner = test.planner();
    planner.tick().await;
    planner.tick().await;
    let missed = ("schedule_missed", first, first + 2 * DAY);
    assert_eq!(test.refusals(), [missed]);
    assert!(test.run_dates().is_empty());
    // The next one is on time. A server ready at that very instant takes it.
    test.clock.set(first + 3 * DAY);
    test.validate("report", first + 3 * DAY);
    test.planner().tick().await;
    assert_eq!(test.run_dates(), [first + 3 * DAY]);
}

#[tokio::test]
async fn a_machine_waking_up_late_does_not_start_late_work() {
    let first = at("2027-01-10T07:00:00Z");
    for (late, expected) in [(60_000, 1), (60_001, 0)] {
        let test = Fixture::new(first - HOUR);
        test.daily("daily", "report", first, "UTC");
        let mut planner = test.planner();
        planner.tick().await;
        test.clock.set(first + late);
        planner.tick().await;
        assert_eq!(test.run_dates().len(), expected);
        let missed = [("schedule_missed", first, first)];
        assert_eq!(test.refusals(), missed[expected..]);
    }
    // Asleep for two days, awake for the third deadline.
    let test = Fixture::new(first - HOUR);
    test.daily("daily", "report", first, "UTC");
    let mut planner = test.planner();
    test.clock.set(first + 2 * DAY);
    test.validate("report", first + 2 * DAY);
    planner.tick().await;
    assert_eq!(test.refusals(), [("schedule_missed", first, first + DAY)]);
    assert_eq!(test.run_dates(), [first + 2 * DAY]);
}

#[tokio::test]
async fn an_active_run_skips_the_deadline_without_queueing_it() {
    let first = at("2027-01-10T07:00:00Z");
    let test = Fixture::new(first - HOUR);
    test.daily("daily", "report", first, "UTC");
    let mut planner = test.planner();
    test.clock.set(first);
    planner.tick().await;
    test.clock.set(first + DAY);
    test.validate("report", first + DAY);
    let report = planner.tick().await;
    assert_eq!(
        report.refused[0].refusal,
        Refusal::DeploymentBusy {
            system_id: Some("run-1".into())
        }
    );
    test.finish_runs();
    planner.tick().await;
    assert_eq!(test.run_dates(), [first]);
}

#[tokio::test]
async fn simultaneous_deadlines_respect_the_deployment_and_the_invited_space() {
    let first = at("2027-01-10T07:00:00Z");
    for (single_run, second, code) in [
        (false, "report", Some("deployment_busy")),
        (false, "digest", None),
        (true, "digest", Some("space_busy")),
    ] {
        let test = Fixture::new(first - HOUR);
        test.state(|state| state.single_run = single_run);
        test.daily("a", "report", first, "UTC");
        test.daily("b", second, first, "UTC");
        let mut planner = test.planner();
        test.clock.set(first);
        planner.tick().await;
        let refused: Vec<_> = test.refusals().iter().map(|refusal| refusal.0).collect();
        assert_eq!(refused, code.into_iter().collect::<Vec<_>>());
        assert_eq!(test.run_dates().len(), 2 - refused.len());
    }
}

#[tokio::test]
async fn moving_the_clock_back_neither_repeats_nor_extends_departures() {
    let first = at("2027-01-10T07:00:00Z");
    let test = Fixture::new(first - HOUR);
    test.daily("daily", "report", first, "UTC");
    let mut planner = test.planner();
    test.clock.set(first);
    planner.tick().await;
    test.finish_runs();
    test.clock.set(first + 23 * HOUR);
    planner.tick().await;

    // Restart with an earlier clock, then schedule something for that "morning".
    test.clock.set(first - SECOND);
    test.daily("late", "digest", first, "UTC");
    let mut planner = test.planner();
    assert!(planner.tick().await.clock_untrusted);
    test.clock.set(first);
    assert!(planner.tick().await.clock_untrusted);
    assert_eq!(test.run_dates(), [first]);
    assert_eq!(test.refusals(), [("clock_untrusted", first, first)]);

    // The clock catches up, but the 24 hours of the first mandate have passed.
    test.clock.set(first + DAY);
    assert!(!planner.tick().await.clock_untrusted);
    assert_eq!(test.run_dates(), [first]);
    assert_eq!(test.refusals()[1].0, "mandate_expired");
}

#[tokio::test]
async fn a_suspended_deployment_resumes_with_its_next_deadline() {
    let first = at("2027-01-10T07:00:00Z");
    let test = Fixture::new(first - HOUR);
    test.daily("daily", "report", first, "UTC");
    let suspend = |suspended| {
        test.state(|state| state.schedules.get_mut("daily").unwrap().suspended = suspended);
    };
    let mut planner = test.planner();
    suspend(true);
    test.clock.set(first);
    planner.tick().await;
    suspend(false);
    planner.tick().await;
    assert_eq!(test.refusals(), [("deployment_suspended", first, first)]);
    assert!(test.run_dates().is_empty());
}

#[tokio::test]
async fn restart_reconciles_reservations_without_launching_them_again() {
    let first = at("2027-01-10T07:00:00Z");
    let test = Fixture::new(first);
    let occurrence = |id: &str| Occurrence {
        schedule_id: id.into(),
        due_at_ms: first,
        scope: scope(id),
    };
    test.state(|state| {
        state.reserved = vec![occurrence("linked"), occurrence("lost")];
        state.runs = vec![(occurrence("linked"), "run-1".into())];
    });
    let report = test.planner().tick().await;
    let started = Outcome::Started {
        system_id: "run-1".into(),
    };
    assert_eq!(
        report.settled,
        [
            (occurrence("linked"), started),
            (occurrence("lost"), Outcome::Interrupted)
        ]
    );
    assert_eq!(test.run_dates(), [first]);
    assert!(test.state(|state| state.reserved.is_empty()));
}

#[tokio::test]
async fn a_lost_answer_or_a_storage_failure_keeps_the_created_run() {
    let first = at("2027-01-10T07:00:00Z");
    let mut test = Fixture::new(first - HOUR);
    test.launcher.fail_after_commit = true;
    test.daily("daily", "report", first, "UTC");
    test.state(|state| state.failing_settles = 1);
    let mut planner = test.planner();
    planner.tick().await;
    test.clock.set(first);
    let report = planner.tick().await;
    assert_eq!(report.failures[0].code, "STORAGE");
    assert!(report.settled.is_empty());
    // The next pass reconciles from the link instead of launching again.
    let report = planner.tick().await;
    assert!(matches!(report.settled[0].1, Outcome::Started { .. }));
    assert_eq!(test.run_dates(), [first]);
}

#[tokio::test]
async fn an_unreadable_schedule_does_not_block_the_others() {
    let first = at("2027-01-10T07:00:00Z");
    let test = Fixture::new(first - HOUR);
    test.daily("a", "broken", first, "UTC");
    test.daily("b", "report", first, "UTC");
    test.state(|state| state.unreadable = Some("a".into()));
    let mut planner = test.planner();
    test.clock.set(first);
    let report = planner.tick().await;
    assert_eq!(report.failures[0].code, "INVALID_SCHEDULE_DATA");
    assert_eq!(report.settled[0].0.schedule_id, "b");
}

#[tokio::test(start_paused = true)]
async fn the_loop_runs_without_tauri_until_it_is_stopped() {
    let first = at("2027-01-10T07:00:00Z");
    let test = Fixture::new(first - HOUR);
    test.daily("daily", "report", first, "UTC");
    let clock = test.clock.clone();
    let mut passes = 0;
    let stop = tokio::time::sleep(Duration::from_secs(12));
    let every = Duration::from_secs(5);
    let run = test.planner().run(every, stop, move |_| {
        passes += 1;
        clock.set(first);
        assert!(passes <= 3);
    });
    // Hosts run the loop as a background task.
    tokio::spawn(run).await.unwrap();
    assert_eq!(test.run_dates(), [first]);
}
