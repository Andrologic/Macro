use crate::error::SpaceError;
use std::{fmt, io};

/// Why the host refused or could not finish an operation. Messages never contain
/// a path, an account or an identifier.
#[derive(Debug)]
pub enum HostError {
    /// Another host service or an installation is running.
    Locked,
    /// `host.db`, the machine key, the owner's record or a directory cannot be
    /// trusted, or `host.db` was lost while spaces exist.
    InvalidState,
    /// The installation of the owner's space did not finish.
    OwnerNotPrepared,
    /// The caller has no such right.
    Forbidden,
    /// Absent, or outside what the caller may know.
    NotFound,
    InvalidRequest,
    /// The identifier was already used for another invitation.
    Conflict,
    /// The invitation expired, was cancelled or was already accepted.
    InvitationClosed,
    /// The account already has a space on this machine.
    AccountHasSpace,
    /// The operator does not allow this machine to receive guests.
    MachineNotAuthorized,
    /// The relay's proof is invalid, or no format is supported.
    ProofRefused,
    /// The account or the instance does not match, or is already in use.
    IdentityMismatch,
    /// A resource of an existing space is missing or changed. It is never
    /// created again without a decision.
    ResourceLost,
    /// No UID is left for a new space.
    UidsExhausted,
    /// A step on the machine failed. The recorded transition will be resumed.
    System(io::Error),
    Database(sqlx::Error),
}

impl HostError {
    /// Stable code. The space contract defines those it has a name for.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Locked => "HOST_LOCKED",
            Self::InvalidState => "HOST_STATE_INVALID",
            Self::OwnerNotPrepared => "OWNER_NOT_PREPARED",
            Self::Forbidden => "FORBIDDEN",
            Self::NotFound => "RESOURCE_NOT_FOUND",
            Self::InvalidRequest => "INVALID_REQUEST",
            Self::Conflict => "OPERATION_CONFLICT",
            Self::InvitationClosed => "INVITATION_CLOSED",
            Self::AccountHasSpace => "ACCOUNT_SPACE_EXISTS",
            Self::MachineNotAuthorized => "MACHINE_NOT_AUTHORIZED",
            Self::ProofRefused => "PROOF_REFUSED",
            Self::IdentityMismatch => "SPACE_IDENTITY_MISMATCH",
            Self::ResourceLost => "SPACE_RESOURCE_LOST",
            Self::UidsExhausted => "UIDS_EXHAUSTED",
            Self::System(_) => "HOST_SYSTEM_FAILED",
            Self::Database(_) => "HOST_STORAGE_FAILED",
        }
    }
}

impl fmt::Display for HostError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Locked => "another host service or an installation is running",
            Self::InvalidState => "the state of the host is damaged, incomplete or not private",
            Self::OwnerNotPrepared => "the installation of the owner's space is not finished",
            Self::Forbidden => "this operation is not allowed",
            Self::NotFound => "the resource does not exist",
            Self::InvalidRequest => "the request is invalid",
            Self::Conflict => "the identifier was already used for another request",
            Self::InvitationClosed => "the invitation can no longer be used",
            Self::AccountHasSpace => "the account already has a space on this machine",
            Self::MachineNotAuthorized => "this machine is not authorized to receive guests",
            Self::ProofRefused => "the proof of the relay was refused",
            Self::IdentityMismatch => "the account or the instance does not match this space",
            Self::ResourceLost => "a resource of the space is missing or was changed",
            Self::UidsExhausted => "no UID is left for a new space",
            Self::System(_) => "an operation on the machine failed",
            Self::Database(_) => "the host database could not be read or written",
        })
    }
}

impl std::error::Error for HostError {}

impl From<io::Error> for HostError {
    fn from(error: io::Error) -> Self {
        Self::System(error)
    }
}

impl From<sqlx::Error> for HostError {
    fn from(error: sqlx::Error) -> Self {
        // Shares the detection of a damaged file with the database of a space.
        match SpaceError::from(error) {
            SpaceError::Database(error) => Self::Database(error),
            _ => Self::InvalidState,
        }
    }
}
