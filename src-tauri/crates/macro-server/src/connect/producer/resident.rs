//! Keep a single producer active. Only the pauses are interruptible. A delivery
//! already handed to the space must reach its receipt even during shutdown.
use super::*;
use crate::connect::transport::{POLL_MS, REVOCATION_POLL_MS};
use std::{collections::BTreeMap, time::Duration};
use tokio::{sync::watch, time::Instant};

const IDLE: Duration = Duration::from_millis(250);
const RETRY: Duration = Duration::from_secs(1);
const PERIOD: Duration = Duration::from_millis(REVOCATION_POLL_MS as u64);
const LONG_POLL: Duration = Duration::from_millis(POLL_MS as u64);
/// Age at which a validated mandate is validated again. It is reached within a
/// service session and leaves more than 23 hours of departures if Connect stops.
const RENEWAL_MS: i64 = 30 * 60_000;
/// Pause after a mandate was not renewed.
const RENEWAL_RETRY_MS: i64 = 5 * 60_000;

/// When the mandates are due, in the time of the injected clock. Only kept in
/// memory: a new process validates every mandate again.
#[derive(Default)]
struct Renewals {
    /// Next attempt for each mandate already tried in this session.
    next: BTreeMap<String, i64>,
    /// No attempt at all before this time. A new session does not shorten it, so
    /// a relay that refuses the session here cannot keep the loop from polling.
    paused_until: i64,
}

/// A time set further away than any delay comes from a clock since set back.
fn waits(now: i64, next: i64) -> bool {
    now < next && next - now <= RENEWAL_MS
}

/// Whether the cause concerns every mandate, and not only the one just tried.
fn concerns_all(code: Code) -> bool {
    matches!(
        code.as_str(),
        "unavailable"
            | "unauthorized"
            | "session_revoked"
            | "revocations_pending"
            | "clock_untrusted"
    )
}

impl<T, S, H, C, P, G, W, I, D> Producer<T, S, H, C, P, G, W, I, D>
where
    T: RelayTransport + Sync,
    S: InstanceStore,
    H: SealedSuite,
    C: Clock,
    P: PublicationService,
    G: ScheduleService,
    W: LaunchService,
    I: InventoryService,
    D: ControlService,
{
    /// Stop on true or when the sender disappears. Neither a session nor a
    /// successful sync extends a mandate: only the answer of Connect to
    /// `mandate.validate` does. The active mandates are validated after the first
    /// complete sync of each session, then every 30 minutes. A failure is reported
    /// as [`Step::NotRenewed`] and stops nothing else. Report only public outcome
    /// codes.
    pub async fn run(
        &mut self,
        mut stop: watch::Receiver<bool>,
        mut report: impl FnMut(Check<Step>),
    ) {
        let mut sync_by = Instant::now();
        let mut retry = RETRY;
        let mut renewals = Renewals::default();
        while !*stop.borrow() && stop.has_changed().is_ok() {
            let result = self
                .resident_step(&mut sync_by, &mut renewals, &stop, &mut report)
                .await;
            report(result);
            let delay = match result {
                Ok(step) => {
                    retry = RETRY;
                    if step == Step::Idle {
                        IDLE
                    } else {
                        Duration::ZERO
                    }
                }
                Err(_) => {
                    sync_by = Instant::now();
                    let delay = retry;
                    retry = (retry * 2).min(PERIOD);
                    delay
                }
            };
            if delay.is_zero() {
                tokio::task::yield_now().await;
            } else if tokio::time::timeout(delay, stop.wait_for(|done| *done))
                .await
                .is_ok()
            {
                return;
            }
        }
    }

    async fn resident_step(
        &mut self,
        sync_by: &mut Instant,
        renewals: &mut Renewals,
        stop: &watch::Receiver<bool>,
        report: &mut impl FnMut(Check<Step>),
    ) -> Check<Step> {
        let mut synced = false;
        // Leave room for a full long poll. Do not start a delivery on a
        // replacement session until the new session has synchronized.
        if !self.session_synced || self.needs_session() || Instant::now() + LONG_POLL >= *sync_by {
            self.sync_revocations().await?;
            if !self.session_synced {
                renewals.next.clear();
            }
            self.session_synced = true;
            *sync_by = Instant::now() + PERIOD;
            synced = true;
        }
        self.publish_rights().await?;
        // Connect decides on the latest rights, so they are published first.
        if synced {
            self.renew_mandates(renewals, stop, report).await;
        }
        if !self.session_synced
            || self.needs_session()
            || Instant::now() >= *sync_by
            || stopping(stop)
        {
            return Ok(Step::Idle);
        }
        let result = self.poll().await;
        self.forget_refused_session(&result);
        result
    }

    /// Validate the mandates that are due. Nothing here fails the step: a refusal
    /// only delays its own mandate, and a cause common to all ends the pass.
    async fn renew_mandates(
        &mut self,
        renewals: &mut Renewals,
        stop: &watch::Receiver<bool>,
        report: &mut impl FnMut(Check<Step>),
    ) {
        if waits(self.clock.now(), renewals.paused_until) {
            return;
        }
        let mandates = match self.store.active_mandates().await {
            Ok(mandates) => mandates,
            Err(error) => {
                renewals.paused_until = self.clock.now() + RENEWAL_RETRY_MS;
                report(Ok(Step::NotRenewed(error.into())));
                return;
            }
        };
        renewals
            .next
            .retain(|id, _| mandates.iter().any(|mandate| mandate.mandate_id == *id));
        for mandate in mandates {
            // A session opened meanwhile must synchronize first.
            if !self.session_synced || self.needs_session() || stopping(stop) {
                return;
            }
            // Count from the request, as the mandate does: a slow answer must
            // not postpone the next one.
            let started = self.clock.now();
            let next = renewals.next.get(&mandate.mandate_id);
            if next.is_some_and(|next| waits(started, *next)) {
                continue;
            }
            let result = self.renew_mandate(&mandate).await;
            let delay = match result {
                Ok(_) => RENEWAL_MS,
                Err(_) => RENEWAL_RETRY_MS,
            };
            renewals.next.insert(mandate.mandate_id, started + delay);
            if let Err(code) = result {
                report(Ok(Step::NotRenewed(code)));
                if concerns_all(code) {
                    renewals.paused_until = started + RENEWAL_RETRY_MS;
                    return;
                }
            }
        }
    }
}

fn stopping(stop: &watch::Receiver<bool>) -> bool {
    *stop.borrow() || stop.has_changed().is_err()
}

use crate::{
    connect::store::SpaceInstanceStore,
    deployment::{Launches, ModelAccess},
};
use macro_engine::schedule::TickReport;
use std::sync::Arc;

impl<T, H, C, P, G, W, I, D> Producer<T, SpaceInstanceStore, H, C, P, G, W, I, D>
where
    T: RelayTransport + Sync,
    H: SealedSuite,
    C: Clock,
    P: PublicationService,
    G: ScheduleService,
    W: LaunchService,
    I: InventoryService,
    D: ControlService,
{
    /// Start after the engine has reconciled its previous runs. When the relay
    /// is unreachable at startup, the planner can use unexpired local grants.
    /// A refusal or an incomplete first sync must never count as offline.
    pub async fn run_with_launches<M, L>(
        &mut self,
        launches: &Arc<Launches<M, L>>,
        mut stop: watch::Receiver<bool>,
        mut report: impl FnMut(Check<Step>),
        scheduled: impl FnMut(TickReport),
    ) -> Check
    where
        M: ModelAccess + 'static,
        L: Clock + Send + Sync + 'static,
    {
        ensure(
            self.store
                .serves(&self.instance.origin, &self.instance.binding)
                && launches.space_id() == self.instance.binding.space_id,
            "identity_mismatch",
        )?;
        if *stop.borrow() || stop.has_changed().is_err() {
            return Ok(());
        }
        match self.connect().await {
            Ok(()) => {
                self.sync_revocations().await?;
            }
            Err(code @ Code("unavailable")) => report(Err(code)),
            Err(code) => return Err(code),
        }
        let planner = launches.planner().map_err(|_| Code("unavailable"))?;
        let producer = self.run(stop.clone(), report);
        let shutdown = async {
            let _ = stop.wait_for(|done| *done).await;
        };
        tokio::join!(
            producer,
            planner.run(Duration::from_secs(5), shutdown, scheduled)
        );
        Ok(())
    }
}
