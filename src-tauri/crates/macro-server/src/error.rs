//! Refusals shared by the storage and the vault of a space.
use crate::identity::ContextError;
use std::fmt;

/// Why a space or one of its secrets is not available. Messages never contain a
/// path, an identifier from a caller or a value.
#[derive(Debug)]
pub enum SpaceError {
    /// The identity, the root or its lock was refused.
    Context(ContextError),
    /// The database belongs to another space, or to none.
    ForeignDatabase,
    /// A database file is not private, is damaged or has an unknown history.
    InvalidStorage,
    /// SQLite failed for a reason that may be temporary.
    Database(sqlx::Error),
    /// The key is missing or wrong, or a file of the vault cannot be trusted.
    VaultUnavailable,
    /// The connection is absent, revoked, different or without its secret.
    ReauthRequired,
    /// The connection changed since the caller read it.
    GenerationConflict,
    /// The resource does not exist in this space.
    NotFound,
    /// The operation identifier was already used for another request.
    OperationConflict,
    /// A request is malformed or too large.
    InvalidRequest,
}

impl SpaceError {
    /// Stable code from the space contract.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Context(error) => error.code(),
            Self::ForeignDatabase => "SPACE_IDENTITY_MISMATCH",
            Self::InvalidStorage => "SPACE_STORAGE_INVALID",
            Self::Database(_) => "SPACE_STORAGE_FAILED",
            Self::VaultUnavailable => "VAULT_UNAVAILABLE",
            Self::ReauthRequired => "CONNECTION_REAUTH_REQUIRED",
            Self::GenerationConflict => "GENERATION_CONFLICT",
            Self::NotFound => "RESOURCE_NOT_FOUND",
            Self::OperationConflict => "OPERATION_CONFLICT",
            Self::InvalidRequest => "INVALID_REQUEST",
        }
    }
}

impl fmt::Display for SpaceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Context(error) => return error.fmt(f),
            Self::ForeignDatabase => "the database does not belong to this space",
            Self::InvalidStorage => {
                "the database is damaged, is not private or was created by an unknown version"
            }
            Self::Database(_) => "the database could not be read or written",
            Self::VaultUnavailable => "the vault or its key is unavailable",
            Self::ReauthRequired => "the connection must be authorized again",
            Self::GenerationConflict => "the connection changed in the meantime",
            Self::NotFound => "the resource does not exist",
            Self::OperationConflict => "the operation was already used for another request",
            Self::InvalidRequest => "the request is invalid",
        })
    }
}

impl std::error::Error for SpaceError {}

impl From<ContextError> for SpaceError {
    fn from(error: ContextError) -> Self {
        Self::Context(error)
    }
}

impl From<sqlx::Error> for SpaceError {
    fn from(error: sqlx::Error) -> Self {
        const SQLITE_CORRUPT: u32 = 11;
        const SQLITE_NOTADB: u32 = 26;
        // The low byte of an extended SQLite code is its primary code.
        let code = error
            .as_database_error()
            .and_then(|error| error.code()?.parse::<u32>().ok())
            .map(|code| code & 0xff);
        match code {
            Some(SQLITE_CORRUPT | SQLITE_NOTADB) => Self::InvalidStorage,
            _ => Self::Database(error),
        }
    }
}
