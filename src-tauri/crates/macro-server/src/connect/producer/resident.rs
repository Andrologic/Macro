//! Keep a single producer active. Only the pauses are interruptible. A delivery
//! already handed to the space must reach its receipt even during shutdown.
use super::*;
use crate::connect::transport::{POLL_MS, REVOCATION_POLL_MS};
use std::time::Duration;
use tokio::{sync::watch, time::Instant};

const IDLE: Duration = Duration::from_millis(250);
const RETRY: Duration = Duration::from_secs(1);
const PERIOD: Duration = Duration::from_millis(REVOCATION_POLL_MS as u64);
const LONG_POLL: Duration = Duration::from_millis(POLL_MS as u64);

impl<T, S, H, C, P> Producer<T, S, H, C, P>
where
    T: RelayTransport + Sync,
    S: InstanceStore,
    H: SealedSuite,
    C: Clock,
    P: PublicationService,
{
    /// Stop on true or when the sender disappears. Neither a session nor a
    /// successful sync extends a mandate. Report only public outcome codes.
    pub async fn run(
        &mut self,
        mut stop: watch::Receiver<bool>,
        mut report: impl FnMut(Check<Step>),
    ) {
        let mut sync_by = Instant::now();
        let mut retry = RETRY;
        while !*stop.borrow() && stop.has_changed().is_ok() {
            let result = self.resident_step(&mut sync_by, &stop).await;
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
        stop: &watch::Receiver<bool>,
    ) -> Check<Step> {
        // Leave room for a full long poll. Do not start a delivery on a
        // replacement session until the new session has synchronized.
        if !self.session_synced || self.needs_session() || Instant::now() + LONG_POLL >= *sync_by {
            self.sync_revocations().await?;
            self.session_synced = true;
            *sync_by = Instant::now() + PERIOD;
        }
        self.publish_rights().await?;
        if !self.session_synced
            || self.needs_session()
            || Instant::now() >= *sync_by
            || *stop.borrow()
            || stop.has_changed().is_err()
        {
            return Ok(Step::Idle);
        }
        let result = self.poll().await;
        self.forget_refused_session(&result);
        result
    }
}
