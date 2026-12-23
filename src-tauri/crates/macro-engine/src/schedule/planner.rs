use super::{
    Clock, MandateRefusal, Occupancy, Occurrence, Outcome, Refusal, RefusedDepartures, Schedule,
    ScheduleStore, ScheduleTransaction,
};
use argentic_runtime::persistence::{dto::EngineFailure, failure, Result};
use std::{future::Future, pin::pin, time::Duration};
use tokio::time::MissedTickBehavior;

/// Longest delay between a deadline and its reservation. Beyond it, the machine
/// was asleep or stalled and the deadline counts as missed.
pub const LATE_TOLERANCE_MS: i64 = 60_000;

/// Starts the runs decided by the planner.
pub trait DepartureLauncher: Send + Sync {
    /// Admit one run, then return without waiting for it to finish.
    ///
    /// The transaction that creates the run must call [`authorize_departure`]
    /// and link the run to the occurrence.
    fn launch(&self, occurrence: &Occurrence) -> impl Future<Output = Result<()>> + Send;
}

/// What one pass of the planner did. Durable results are already in the store.
#[derive(Debug, Default)]
pub struct TickReport {
    /// The clock is behind an instant already recorded. No departure is
    /// possible until it catches up.
    pub clock_untrusted: bool,
    /// Deadlines refused during this pass.
    pub refused: Vec<RefusedDepartures>,
    /// Reservations settled during this pass, including interrupted ones.
    pub settled: Vec<(Occurrence, Outcome)>,
    /// Storage failures. The other schedules were still processed if possible.
    pub failures: Vec<EngineFailure>,
}

/// Scheduler of a single space.
///
/// Every deadline is reserved or refused once. It is never retried, so a crash
/// can lose a departure but cannot repeat one.
pub struct Planner<S, C, L> {
    store: S,
    clock: C,
    launcher: L,
    available_since_ms: i64,
    recovered: bool,
}

impl<S: ScheduleStore, C: Clock, L: DepartureLauncher> Planner<S, C, L> {
    /// Create the scheduler once the space can start work. Deadlines before
    /// this instant count as missed.
    pub fn new(store: S, clock: C, launcher: L) -> Self {
        Self {
            available_since_ms: clock.now_ms(),
            store,
            clock,
            launcher,
            recovered: false,
        }
    }

    /// Process the schedules every `interval` until `stop` completes. A pass in
    /// progress always finishes, so a launch is never abandoned halfway.
    /// Keep `interval` well below [`LATE_TOLERANCE_MS`].
    pub async fn run(
        mut self,
        interval: Duration,
        stop: impl Future<Output = ()>,
        mut report: impl FnMut(TickReport),
    ) {
        let mut stop = pin!(stop);
        let mut interval = tokio::time::interval(interval);
        interval.set_missed_tick_behavior(MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                biased;
                () = &mut stop => return,
                _ = interval.tick() => {}
            }
            report(self.tick().await);
        }
    }

    /// Settle interrupted reservations, then process every deadline now due.
    pub async fn tick(&mut self) -> TickReport {
        let mut report = TickReport::default();
        if !self.recovered {
            match self.recover().await {
                Ok(settled) => report.settled = settled,
                Err(error) => {
                    report.failures.push(error);
                    return report;
                }
            }
            self.recovered = true;
        }
        let reserved = match self.plan().await {
            Ok((planned, reserved)) => {
                report.clock_untrusted = planned.clock_untrusted;
                report.refused = planned.refused;
                report.failures = planned.failures;
                reserved
            }
            Err(error) => {
                report.failures.push(error);
                // The commit may have succeeded before its error was reported.
                self.recovered = false;
                return report;
            }
        };
        for occurrence in reserved {
            let launched = self.launcher.launch(&occurrence).await;
            match self.settle(&occurrence, launched).await {
                Ok(outcome) => report.settled.push((occurrence, outcome)),
                Err(error) => {
                    report.failures.push(error);
                    self.recovered = false;
                }
            }
        }
        report
    }

    /// Reservations left by a previous process are never launched again.
    async fn recover(&self) -> Result<Vec<(Occurrence, Outcome)>> {
        let mut tx = self.store.begin().await?;
        let mut settled = Vec::new();
        for occurrence in tx.unsettled().await? {
            let outcome = match tx.linked_run(&occurrence).await? {
                Some(system_id) => Outcome::Started { system_id },
                None => Outcome::Interrupted,
            };
            tx.settle(&occurrence, &outcome).await?;
            settled.push((occurrence, outcome));
        }
        tx.commit().await?;
        Ok(settled)
    }

    /// Decide every due deadline in one transaction, so that a revocation is
    /// either visible here or applied after the reservation.
    async fn plan(&self) -> Result<(TickReport, Vec<Occurrence>)> {
        let mut report = TickReport::default();
        let mut reserved = Vec::new();
        let mut tx = self.store.begin().await?;
        // Read the clock after waiting for the lock.
        let now = self.clock.now_ms();
        let last_observed = tx.observe_clock(now).await?;
        report.clock_untrusted = now < last_observed;
        for id in tx.schedule_ids().await? {
            let schedule = match tx.schedule(&id).await {
                Ok(Some(schedule)) => schedule,
                Ok(None) => continue,
                Err(error) => {
                    report.failures.push(error);
                    continue;
                }
            };
            let Some(first) = schedule
                .timing
                .next_after(schedule.handled_through_ms)
                .filter(|first| *first <= now)
            else {
                continue;
            };
            let last = schedule
                .timing
                .latest_through(now)
                .map_or(first, |last| last.max(first));
            let refused = |first_due_at_ms, last_due_at_ms, refusal| RefusedDepartures {
                schedule_id: schedule.id.clone(),
                first_due_at_ms,
                last_due_at_ms,
                refusal,
            };
            let mut refusals = Vec::new();
            if schedule.suspended {
                refusals.push(refused(first, last, Refusal::Suspended));
            } else if last < self.available_since_ms || now - last > LATE_TOLERANCE_MS {
                refusals.push(refused(first, last, Refusal::Missed));
            } else {
                // Only the latest deadline is still on time.
                if let Some(previous) = schedule
                    .timing
                    .latest_through(last - 1)
                    .filter(|previous| *previous >= first)
                {
                    refusals.push(refused(first, previous, Refusal::Missed));
                }
                match check(&mut tx, &schedule, now, last_observed).await? {
                    Some(refusal) => refusals.push(refused(last, last, refusal)),
                    None => reserved.push(Occurrence {
                        schedule_id: schedule.id.clone(),
                        due_at_ms: last,
                        scope: schedule.scope.clone(),
                    }),
                }
            }
            for refusal in refusals {
                tx.refuse(&refusal).await?;
                report.refused.push(refusal);
            }
            // Reserve now, so the next schedule sees the space as busy.
            if let Some(occurrence) = reserved.last().filter(|last| last.schedule_id == id) {
                tx.reserve(occurrence).await?;
            }
        }
        tx.commit().await?;
        Ok((report, reserved))
    }

    /// The link written with the run decides, not the answer of the launcher.
    async fn settle(&self, occurrence: &Occurrence, launched: Result<()>) -> Result<Outcome> {
        let mut tx = self.store.begin().await?;
        let outcome = match (tx.linked_run(occurrence).await?, launched) {
            (Some(system_id), _) => Outcome::Started { system_id },
            (None, Err(error)) => Outcome::Failed { code: error.code },
            (None, Ok(())) => Outcome::Failed {
                code: "SCHEDULE_RUN_UNLINKED".into(),
            },
        };
        tx.settle(occurrence, &outcome).await?;
        tx.commit().await?;
        Ok(outcome)
    }
}

async fn check(
    tx: &mut impl ScheduleTransaction,
    schedule: &Schedule,
    now: i64,
    last_observed: i64,
) -> Result<Option<Refusal>> {
    if let Err(refusal) = check_mandate(tx, schedule, now, last_observed).await? {
        return Ok(Some(Refusal::Mandate(refusal)));
    }
    Ok(match tx.occupancy(&schedule.scope.deployment_id).await? {
        Occupancy::Free => None,
        Occupancy::Deployment { system_id } => Some(Refusal::DeploymentBusy { system_id }),
        Occupancy::Space { system_id } => Some(Refusal::SpaceBusy { system_id }),
    })
}

async fn check_mandate(
    tx: &mut impl ScheduleTransaction,
    schedule: &Schedule,
    now: i64,
    last_observed: i64,
) -> Result<std::result::Result<(), MandateRefusal>> {
    let mandate = tx.mandate(&schedule.scope.deployment_id).await?;
    Ok(mandate
        .ok_or(MandateRefusal::Missing)
        .and_then(|mandate| mandate.check_departure(&schedule.scope, now, last_observed)))
}

/// Check a reserved departure again, in the transaction that creates its run.
///
/// Preparing a launch takes time. This refuses a departure whose mandate was
/// revoked or expired meanwhile, or whose deployment was suspended or updated.
/// The caller must drop the transaction on error.
pub async fn authorize_departure(
    tx: &mut impl ScheduleTransaction,
    clock: &impl Clock,
    occurrence: &Occurrence,
) -> Result<()> {
    let refused = |code: &str| failure(code, "schedule", "The scheduled departure is not allowed");
    let now = clock.now_ms();
    let last_observed = tx.observe_clock(now).await?;
    if !tx.unsettled().await?.contains(occurrence) {
        return Err(refused("SCHEDULE_CANCELLED"));
    }
    let Some(schedule) = tx.schedule(&occurrence.schedule_id).await? else {
        return Err(refused("SCHEDULE_CANCELLED"));
    };
    if schedule.suspended {
        return Err(refused(Refusal::Suspended.code()));
    }
    if schedule.scope != occurrence.scope {
        return Err(refused("SCHEDULE_CHANGED"));
    }
    check_mandate(tx, &schedule, now, last_observed)
        .await?
        .map_err(|refusal| refused(refusal.code()))
}
