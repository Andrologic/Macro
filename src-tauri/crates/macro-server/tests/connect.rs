//! Contract tests of the Connect module, on the synthetic F3 examples only.
//! They validate no relay, account, machine or key.
//!
//! The package has no library yet, so the module is compiled here directly.
//! C3 can replace this with `use macro_server::connect`.
#[path = "../src/connect/mod.rs"]
#[allow(dead_code)]
mod connect;

#[path = "connect/examples.rs"]
mod examples;

#[path = "connect/producer.rs"]
mod producer;

#[path = "connect/session.rs"]
mod session;
