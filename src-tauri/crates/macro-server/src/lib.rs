//! Private side of a Macro Server space: its identity, its root and what the
//! root stores. `host` administers the spaces of a machine from outside their
//! roots. The contract is `docs/macro-server/spaces.md`.
pub mod connect;
#[path = "connections/destination.rs"]
mod destination;

#[cfg(target_os = "linux")]
pub mod connections;
#[cfg(target_os = "linux")]
mod database;
#[cfg(target_os = "linux")]
pub mod deployment;
#[cfg(target_os = "linux")]
pub mod error;
#[cfg(target_os = "linux")]
pub mod host;
#[cfg(target_os = "linux")]
pub mod identity;
#[cfg(target_os = "linux")]
pub mod lock;
#[cfg(target_os = "linux")]
pub mod macro_ai;
#[cfg(target_os = "linux")]
mod migrations;
#[cfg(target_os = "linux")]
pub mod policy;
#[cfg(target_os = "linux")]
pub mod recovery;
#[cfg(target_os = "linux")]
pub mod schedule;
#[cfg(target_os = "linux")]
pub mod store;
#[cfg(target_os = "linux")]
pub mod vault;

#[cfg(all(test, target_os = "linux"))]
extern crate self as macro_server;

#[cfg(all(test, target_os = "linux"))]
#[path = "../tests/support/mod.rs"]
mod support;
