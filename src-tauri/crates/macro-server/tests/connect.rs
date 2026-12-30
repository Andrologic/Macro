//! Contract tests of the Connect module, on the synthetic F3 examples only.
//! They validate no relay, account, machine or key.
use macro_server::connect;

#[cfg(target_os = "linux")]
#[path = "connect/desktop.rs"]
mod desktop;

#[path = "connect/examples.rs"]
mod examples;

#[path = "connect/producer.rs"]
mod producer;

#[path = "connect/session.rs"]
mod session;

#[cfg(target_os = "linux")]
mod support;
