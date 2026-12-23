//! Scheduled departures of one space, independent of Tauri and of storage.
//!
//! See `docs/macro-server.md` for the product rules and the
//! `macro-server-1` contract for mandates.

mod mandate;

pub use mandate::{Mandate, MandateRefusal, MandateScope, MandateState, MandateValidation};
