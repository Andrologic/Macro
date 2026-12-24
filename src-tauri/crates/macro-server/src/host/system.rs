//! What the host asks of the machine and of the relay.
//!
//! [`super::UbuntuSystem`] implements [`System`] for the package. The relay has
//! not agreed on any invitation proof yet. Only replacement is supported.
use super::{Account, HostError, Kind};
use crate::identity::ServerSpaceId;
use std::{io, path::Path};

/// Privileged operations on Linux accounts, file owners, keys and units.
///
/// Every call is synchronous and may be repeated after a stop at any point,
/// including after its effect: it must then succeed without changing anything.
/// Each one only touches the given space.
pub trait System {
    /// Highest UID **or** GID in use within [`super::UIDS`].
    fn highest_id(&mut self) -> io::Result<Option<u32>>;

    /// UID of `ms-<SpaceId>`, or `None` if the account is missing or incomplete.
    /// Fail if it exists but was not created by Macro Server, or if its group
    /// does not have the same number.
    fn account(&mut self, space: &ServerSpaceId) -> io::Result<Option<u32>>;

    /// Create the group, then the account, both numbered `uid`. Complete a
    /// partial creation, and fail if the number belongs to someone else.
    fn create_account(&mut self, space: &ServerSpaceId, uid: u32) -> io::Result<()>;

    /// Remove the account and its group.
    fn remove_account(&mut self, space: &ServerSpaceId) -> io::Result<()>;

    /// UID and GID of a path, without following a link.
    fn owner(&mut self, path: &Path) -> io::Result<(u32, u32)>;

    /// Change the UID and GID of this path only, without following a link.
    fn set_owner(&mut self, path: &Path, uid: u32, gid: u32) -> io::Result<()>;

    /// Write to `path`, which does not exist, a new random vault key encrypted
    /// under the name `space-kek`. The clear key never reaches a file.
    fn seal_new_key(&mut self, path: &Path) -> io::Result<()>;

    /// Start a space. Enable boot through systemd only for the owner.
    /// A guest must restart through the host. First deny the
    /// loopback, private, shared and link-local networks, and fail without
    /// starting anything if that is not possible.
    fn start_unit(&mut self, space: &ServerSpaceId, kind: Kind) -> io::Result<()>;

    /// Disable the unit, ask its process to stop, then kill what remains of its
    /// control group. Return only once no process is left. A unit that never
    /// started is already stopped.
    fn stop_unit(&mut self, space: &ServerSpaceId) -> io::Result<()>;
}

/// What an acceptance proof must attest. The host builds it from its own state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcceptanceClaim {
    pub machine_id: String,
    pub invitation_id: String,
    /// Account that the relay authenticated when it accepted the invitation.
    pub account: Account,
}

/// What must be attested before a space changes its Connect instance. The host
/// builds it from its own state, so a proof only serves for the instance that is
/// recorded now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplacementClaim {
    pub machine_id: String,
    pub space_id: ServerSpaceId,
    pub account: Account,
    /// Instance recorded by the host. It must be revoked for good.
    pub revoked_instance_id: String,
    /// Instance of the same account and space. It must be active.
    pub instance_id: String,
}

/// Right of the machine to receive guests, granted by the operator of the relay.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GuestAuthorization {
    Active,
    Withdrawn,
}

/// Verifies what the relay attests. The space that carries a proof is not
/// trusted, so an implementation must check its origin and its freshness.
pub trait RelayVerifier {
    fn supports_replacement(&self) -> bool {
        false
    }
    fn replacement_challenge(&self) -> Result<String, HostError> {
        Err(HostError::ProofRefused)
    }

    /// Accept only a proof of exactly this claim.
    fn acceptance(&self, claim: &AcceptanceClaim, proof: &[u8]) -> Result<(), HostError>;

    /// Accept only a proof of exactly this claim. An older statement about the new
    /// instance must be refused: it may have been revoked since.
    fn replacement(&self, claim: &ReplacementClaim, proof: &[u8]) -> Result<(), HostError>;

    /// Read the current authorization of this machine. An older statement must
    /// be refused: it could cancel a withdrawal.
    fn guest_authorization(
        &self,
        machine_id: &str,
        relay_origin: &str,
        proof: &[u8],
    ) -> Result<GuestAuthorization, HostError>;
}

/// Refuses every proof when no relay verifier is available.
#[derive(Debug, Clone, Copy, Default)]
pub struct NoRelayProof;

impl RelayVerifier for NoRelayProof {
    fn acceptance(&self, _: &AcceptanceClaim, _: &[u8]) -> Result<(), HostError> {
        Err(HostError::ProofRefused)
    }

    fn replacement(&self, _: &ReplacementClaim, _: &[u8]) -> Result<(), HostError> {
        Err(HostError::ProofRefused)
    }

    fn guest_authorization(
        &self,
        _: &str,
        _: &str,
        _: &[u8],
    ) -> Result<GuestAuthorization, HostError> {
        Err(HostError::ProofRefused)
    }
}
