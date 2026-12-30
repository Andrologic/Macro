//! Keep a single producer active. Only the pauses are interruptible. A delivery
//! already handed to the space must reach its receipt even during shutdown.
use super::*;
use crate::connect::{
    revocation::{is_session_refusal, Inquiry},
    transport::{POLL_MS, REVOCATION_POLL_MS},
    INSTANCE_REVOKED,
};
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
    /// Next attempt for the space alone, used while it has no mandate.
    space: Option<i64>,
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
    ///
    /// `Ok` is a requested stop. [`INSTANCE_REVOKED`] means that Connect confirmed
    /// the revocation of this instance **and** that the store closed the space:
    /// the caller ends the work, then confirms with [`Self::inquiry`]. A refused
    /// session or an outage alone never ends the loop.
    pub async fn run(
        &mut self,
        mut stop: watch::Receiver<bool>,
        mut report: impl FnMut(Check<Step>),
    ) -> Check {
        let mut sync_by = Instant::now();
        let mut retry = RETRY;
        let mut renewals = Renewals::default();
        while !*stop.borrow() && stop.has_changed().is_ok() {
            let result = self
                .resident_step(&mut sync_by, &mut renewals, &stop, &mut report)
                .await;
            if self.withdraw_if_revoked(&result, &mut stop).await {
                report(Ok(Step::Withdrawn));
                return Err(INSTANCE_REVOKED);
            }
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
                break;
            }
        }
        Ok(())
    }

    /// Questions about the revocation of this instance, with its own key.
    pub(in crate::connect) fn inquiry(&self) -> Inquiry<'_, T, C> {
        Inquiry {
            transport: &self.transport,
            origin: &self.instance.origin,
            key: &self.instance.signing_key,
            binding: &self.instance.binding,
            clock: &self.clock,
        }
    }

    /// After a refused session only, ask Connect whether this instance is revoked,
    /// then close the space for good. False when Connect denies it or does not
    /// answer, when the stop comes first, and when the closure could not be
    /// written: the loop then goes on and asks again.
    async fn withdraw_if_revoked<R>(
        &self,
        result: &Check<R>,
        stop: &mut watch::Receiver<bool>,
    ) -> bool {
        if !matches!(result, Err(code) if is_session_refusal(*code)) {
            return false;
        }
        let revoked = tokio::select! {
            biased;
            _ = stop.wait_for(|done| *done) => return false,
            revoked = async { self.inquiry().is_revoked().await } => revoked,
        };
        revoked == Ok(true) && self.store.withdraw().await.is_ok()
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
                renewals.space = None;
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
        if mandates.is_empty() {
            return self.renew_idle_space(renewals, stop, report).await;
        }
        // The proof that comes with a mandate dates the space too.
        renewals.space = None;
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

    /// Without a mandate, nothing else would date the rights of the space: a day
    /// later, its owner could no longer configure it.
    async fn renew_idle_space(
        &mut self,
        renewals: &mut Renewals,
        stop: &watch::Receiver<bool>,
        report: &mut impl FnMut(Check<Step>),
    ) {
        let started = self.clock.now();
        if !self.session_synced
            || self.needs_session()
            || stopping(stop)
            || !self.can_renew_space()
            || renewals.space.is_some_and(|next| waits(started, next))
        {
            return;
        }
        let result = self.renew_space().await;
        let delay = match result {
            Ok(()) => RENEWAL_MS,
            Err(_) => RENEWAL_RETRY_MS,
        };
        renewals.space = Some(started + delay);
        if let Err(code) = result {
            report(Ok(Step::NotRenewed(code)));
            if concerns_all(code) {
                renewals.paused_until = started + RENEWAL_RETRY_MS;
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
    /// A refusal or an incomplete first sync must never count as offline: a refused
    /// session is tried again without starting the planner, until Connect accepts
    /// it or confirms the revocation, as in [`Self::run`].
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
        let mut retry = RETRY;
        // An outage after a refusal cannot turn the refused session into
        // permission to start offline. Wait for a successful initial sync.
        let mut refused = false;
        loop {
            let first = match self.connect().await {
                Err(code @ Code("unavailable")) if !refused => {
                    report(Err(code));
                    break;
                }
                Err(code) => Err(code),
                Ok(()) => self.sync_revocations().await.map(drop),
            };
            if self.withdraw_if_revoked(&first, &mut stop).await {
                report(Ok(Step::Withdrawn));
                return Err(INSTANCE_REVOKED);
            }
            match first {
                Ok(()) => break,
                Err(code) if is_session_refusal(code) => {
                    refused = true;
                    report(Err(code));
                }
                Err(code @ Code("unavailable")) if refused => report(Err(code)),
                Err(code) => return Err(code),
            }
            let stopped = tokio::time::timeout(retry, stop.wait_for(|done| *done));
            if stopped.await.is_ok() {
                return Ok(());
            }
            retry = (retry * 2).min(PERIOD);
        }
        let planner = launches.planner().map_err(|_| Code("unavailable"))?;
        // The planner ends with the stop, or once the producer closed the space.
        let (ended, mut producer_ended) = watch::channel(false);
        let mut stop_planner = stop.clone();
        let producer = async {
            let result = self.run(stop, report).await;
            ended.send_replace(true);
            result
        };
        let shutdown = async {
            tokio::select! {
                _ = stop_planner.wait_for(|done| *done) => {}
                _ = producer_ended.wait_for(|done| *done) => {}
            }
        };
        let (result, ()) = tokio::join!(
            producer,
            planner.run(Duration::from_secs(5), shutdown, scheduled)
        );
        result
    }
}
