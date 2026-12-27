//! Connect side of a space, following the `macro-server-1` contract
//! (`contracts/macro-pilot/v2/macro-server/contract.md`).
//!
//! `service` serves an associated personal space with `hpke` and `https`. Only the
//! HTTPS transport opens a connection. Setup handles association. The
//! rules are those of the contract's `rules.mjs`, checked against the same
//! examples. A valid message proves neither its author, nor a right, nor its
//! freshness: contexts always come from verified state, never from the message.
pub mod association;
#[cfg(target_os = "linux")]
pub mod association_store;
pub mod canonical;
pub mod capabilities;
#[cfg(target_os = "linux")]
pub mod connections;
pub mod control;
#[cfg(target_os = "linux")]
pub mod controls;
#[cfg(target_os = "linux")]
pub mod host_client;
#[cfg(target_os = "linux")]
pub mod hpke;
pub mod https;
pub mod identity;
#[cfg(target_os = "linux")]
pub mod inventory;
#[cfg(target_os = "linux")]
pub mod keys;
#[cfg(target_os = "linux")]
pub mod launches;
#[cfg(target_os = "linux")]
pub mod local_access;
pub mod mandate;
pub mod message;
pub mod operation;
#[cfg(target_os = "linux")]
pub mod personal;
mod plan;
pub mod producer;
#[cfg(target_os = "linux")]
pub mod providers;
pub mod publication;
#[cfg(target_os = "linux")]
pub mod publications;
pub mod receipt;
#[cfg(target_os = "linux")]
mod revocation;
pub mod rights;
#[cfg(target_os = "linux")]
pub mod schedules;
pub mod sealed;
#[cfg(target_os = "linux")]
pub mod service;
pub mod session;
#[cfg(target_os = "linux")]
pub mod store;
#[cfg(all(test, target_os = "linux"))]
#[path = "https/tests/hpke.rs"]
pub(crate) mod test_hpke;
pub mod transport;

use std::fmt;

/// Contract identifier carried by every message.
pub const CONTRACT: &str = "macro-server-1";

/// Largest clear message, in canonical bytes.
pub const MESSAGE_BYTES: usize = 184_320;
/// Largest sealed envelope, in canonical bytes.
pub const SEALED_BYTES: usize = 262_144;
/// Longest validity of an association offer.
pub const OFFER_MS: i64 = 15 * 60_000;
/// Longest validity of a capability announcement.
pub const CAPABILITIES_MS: i64 = 5 * 60_000;
/// Longest validity of a mandate after its last validation by Connect.
pub const MANDATE_MS: i64 = 24 * 60 * 60_000;
/// Last instant a schedule can compute, at the end of the year 262142.
const SCHEDULE_END_MS: i64 = 8_210_266_876_799_999;

/// Stable refusal code of the contract. It never carries private data.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Code(pub &'static str);

/// Result of a contract check.
pub type Check<T = ()> = Result<T, Code>;

/// Another run occupies the deployment. Only an `error` for `run.launch` carries
/// it, so it is not in [`WIRE`].
pub(crate) const DEPLOYMENT_BUSY: Code = Code("deployment_busy");

/// Connect confirmed the withdrawal of this instance and the space is closed for
/// good. It never leaves this process, so it is not in [`WIRE`].
pub(crate) const INSTANCE_REVOKED: Code = Code("instance_revoked");

/// Same end as [`INSTANCE_REVOKED`], when Connect also states that the account was
/// deleted. Only this one lets the host schedule the removal of the data.
pub(crate) const ACCOUNT_DELETED: Code = Code("account_deleted");

/// Codes that the `error` message of any operation and a receipt accept.
const WIRE: [&str; 22] = [
    "unsupported_version",
    "unauthorized",
    "session_revoked",
    "forbidden",
    "not_found",
    "already_associated",
    "association_expired",
    "association_used",
    "stale_rights",
    "stale_revision",
    "operation_conflict",
    "capability_unavailable",
    "plan_changed",
    "plan_expired",
    "mandate_revoked",
    "revocations_pending",
    "transfer_expired",
    "integrity_failed",
    "validation_failed",
    "resource_limit",
    "instance_offline",
    "unavailable",
];

impl Code {
    /// Code of the contract with this name, or `None` for an internal reason.
    pub(crate) fn known(name: &str) -> Option<Self> {
        WIRE.into_iter().find(|code| *code == name).map(Self)
    }

    pub fn as_str(self) -> &'static str {
        self.0
    }

    /// Code sent to a client. Internal reasons are not detailed.
    pub fn wire(self) -> &'static str {
        if WIRE.contains(&self.0) {
            self.0
        } else {
            "validation_failed"
        }
    }

    /// Whether the same request may succeed later.
    pub fn retryable(self) -> bool {
        matches!(self.0, "instance_offline" | "unavailable")
    }
}

impl fmt::Display for Code {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for Code {}

/// Return `Err(code)` unless the condition holds.
fn ensure(condition: bool, code: &'static str) -> Check {
    condition.then_some(()).ok_or(Code(code))
}

/// Argentic registers its file helper once per test process, across runtimes.
#[cfg(all(test, target_os = "linux"))]
fn initialize_test_file_helper() {
    static INIT: std::sync::Once = std::sync::Once::new();
    INIT.call_once(|| {
        assert_eq!(
            argentic_runtime::content_io::file_helper::initialize().unwrap(),
            None
        );
    });
}
