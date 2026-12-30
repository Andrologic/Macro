//! Scheduled departures of one space, independent of Tauri and of storage.
//!
//! [`Planner`] decides when a deployment starts. The host supplies a
//! transactional [`ScheduleStore`], a [`Clock`] and a [`DepartureLauncher`].
//! See `docs/macro-server.md` for the product rules and the `macro-server-1`
//! contract for mandates.

mod clock;
mod mandate;
mod planner;
mod store;
mod timing;

pub use clock::{Clock, ObservedClock, SystemClock};
pub use mandate::{
    Mandate, MandateRefusal, MandateScope, MandateState, MandateValidation,
    MandateValidationRequest,
};
pub use planner::{authorize_departure, DepartureLauncher, Planner, TickReport, LATE_TOLERANCE_MS};
pub use store::{
    Occupancy, Occurrence, Outcome, Refusal, RefusedDepartures, Schedule, ScheduleStore,
    ScheduleTransaction,
};
pub use timing::{Repeat, Timing, TimingError, TimingInput};

#[cfg(test)]
mod tests;
