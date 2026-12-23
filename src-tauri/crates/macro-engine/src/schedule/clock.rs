use super::ScheduleTransaction;
use argentic_runtime::persistence::Result;
use std::{
    fmt,
    sync::{
        atomic::{AtomicI64, Ordering},
        Arc,
    },
    time::{SystemTime, UNIX_EPOCH},
};

/// Source of the current instant. Tests supply their own.
pub trait Clock: Send + Sync {
    /// Milliseconds since the Unix epoch, in UTC.
    fn now_ms(&self) -> i64;
}

/// Clock of the machine. It may move backwards, which the planner checks.
#[derive(Debug, Clone, Copy, Default)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_ms(&self) -> i64 {
        let millis =
            |duration: std::time::Duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX);
        match SystemTime::now().duration_since(UNIX_EPOCH) {
            Ok(elapsed) => millis(elapsed),
            Err(before) => -millis(before.duration()),
        }
    }
}

/// Clock that remembers its latest reading outside any transaction.
///
/// A refused launch rolls back everything it wrote, including the instant it
/// observed. The next transaction of the planner records it from here.
#[derive(Clone)]
pub struct ObservedClock {
    clock: Arc<dyn Clock>,
    latest_ms: Arc<AtomicI64>,
}

impl fmt::Debug for ObservedClock {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ObservedClock")
            .field("latest_ms", &self.latest_ms)
            .finish_non_exhaustive()
    }
}

impl ObservedClock {
    pub(super) fn new(clock: impl Clock + 'static) -> Self {
        Self {
            clock: Arc::new(clock),
            latest_ms: Arc::new(AtomicI64::new(i64::MIN)),
        }
    }

    /// Read the clock and record the latest instant seen in the transaction.
    /// Return the current instant and the latest one seen before it.
    pub(super) async fn observe(&self, tx: &mut impl ScheduleTransaction) -> Result<(i64, i64)> {
        let now = self.clock.now_ms();
        let remembered = self.latest_ms.fetch_max(now, Ordering::SeqCst);
        let recorded = tx.observe_clock(now.max(remembered)).await?;
        Ok((now, recorded.max(remembered)))
    }
}
