//! A diagnostic never receives a gate that could admit a departure.
use macro_server::{
    host::{Account, Kind},
    identity::SpaceContext,
    policy::{AdmissionError, ClosedReason, PolicyGate},
};

pub(super) struct Policy {
    pub guest: bool,
    pub account: Option<Account>,
    pub closed: Option<ClosedReason>,
}

pub(super) fn read(space: &SpaceContext) -> Result<Policy, AdmissionError> {
    let policy = PolicyGate::inspect(space)?;
    Ok(Policy {
        guest: policy.kind() == Kind::Guest,
        account: policy.account().cloned(),
        closed: policy.closed(),
    })
}
