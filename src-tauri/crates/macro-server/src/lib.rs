//! Private side of a Macro Server space: its identity, its root and what the
//! root stores. The contract is `docs/macro-server/spaces.md`.
#![cfg(target_os = "linux")]

pub mod identity;
pub mod lock;

#[cfg(test)]
#[path = "../tests/support/mod.rs"]
mod support;
