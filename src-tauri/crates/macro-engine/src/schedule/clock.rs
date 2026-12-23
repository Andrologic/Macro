use std::time::{SystemTime, UNIX_EPOCH};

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
