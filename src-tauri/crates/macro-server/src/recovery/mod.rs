//! Offline backup and restore of a space, and the rules that apply before it
//! may start work again. The contract is `docs/macro-server/spaces.md`.
//!
//! - [`back_up`] and [`restore`] consume the lock of the space, so neither the
//!   engine nor Connect runs meanwhile. They need no vault key, and a backup
//!   contains neither the vault nor the Connect identity.
//! - A restored space is on hold. Its connections must be authorized again, its
//!   mandates are revoked and the work it had in progress is never resumed.
//! - [`release_hold`] requires a new Connect instance and the proof that the
//!   former server can no longer start the same work.
//! - [`withdraw`] closes the former server for good. The resident
//!   service and `macro-server withdraw` call it once Connect confirmed the revocation.
//! - [`reconcile`] applies to every start, before the scheduler.
//!
//! At startup, call [`resume_and_open`]. The admission
//! of a departure calls [`check_hold`] in its own transaction.
mod archive;
mod backup;
mod delete;
mod files;
mod hold;
mod manifest;
mod restore;
mod startup;

#[cfg(test)]
pub(crate) mod tests;

pub use archive::archive_run;
pub use backup::{back_up, BackupReport};
pub use delete::delete_run;
pub use hold::{
    check_hold, release_hold, withdraw, FormerInstance, FormerStop, Reassociation, StopProof,
};
pub(crate) use hold::{held_instances, is_withdrawn, release_in, withdraw_in};
pub use restore::{restore, resume_and_open, resume_restore, RestoreReport};
pub use startup::{reconcile, StartedOperation, StartupReport};

use crate::{
    error::SpaceError,
    identity::ContextError,
    lock::{is_private_file, LockedSpace},
};
use serde_json::Value;
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions, Connection, SqliteConnection};
use std::{
    fmt, io,
    path::Path,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const DATABASE: &str = "data/macro.db";
/// Files that SQLite keeps beside the database.
const SIDECARS: [&str; 3] = [
    "data/macro.db-wal",
    "data/macro.db-shm",
    "data/macro.db-journal",
];
/// Kind of the operation that records a restoration.
const RESTORE: &str = "space.restore";

/// Remove a directory tree, even sealed. A link is removed, never its target.
pub(crate) fn remove_tree(path: &Path) -> io::Result<()> {
    files::remove_path(path)
}

/// Why a backup, a restoration or a release was refused. Messages never contain
/// a path, an identifier or a value.
#[derive(Debug)]
pub enum RecoveryError {
    /// The space or its database is not available.
    Space(SpaceError),
    /// A file could not be read or written.
    Io(io::Error),
    /// The destination exists, is inside the space or has no usable parent.
    InvalidDestination,
    /// The backup is damaged, incomplete or not a backup.
    InvalidBackup,
    /// The backup was created by a newer version.
    IncompatibleBackup,
    /// A backup only enters its own space, or a new one that is still empty.
    TargetNotEmpty,
    /// A restoration stopped halfway. Call `resume_restore`, or restore again if
    /// this error comes from it.
    UnfinishedRestore,
    /// The space is on hold.
    AdmissionClosed,
    /// The space is not held by a restoration.
    NotHeld,
    /// Nothing proves that the former server can no longer start work.
    FormerServerActive,
    /// The space belongs to another account.
    AccountMismatch,
    /// The space has no such run. It may already be deleted.
    RunNotFound,
    /// The run, one of its operations or its deadline is not settled yet.
    RunNotFinished,
    /// The request is malformed.
    InvalidRequest,
}

impl RecoveryError {
    /// Stable code. Codes of the space contract keep their meaning.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Space(error) => error.code(),
            Self::Io(_) => "RECOVERY_IO_FAILED",
            Self::InvalidDestination => "BACKUP_DESTINATION_INVALID",
            Self::InvalidBackup => "BACKUP_INVALID",
            Self::IncompatibleBackup => "BACKUP_INCOMPATIBLE",
            Self::TargetNotEmpty => "RESTORE_TARGET_NOT_EMPTY",
            Self::UnfinishedRestore => "RESTORE_UNFINISHED",
            Self::AdmissionClosed => "SPACE_ADMISSION_CLOSED",
            Self::NotHeld => "RESTORE_HOLD_ABSENT",
            Self::FormerServerActive => "FORMER_SERVER_ACTIVE",
            Self::AccountMismatch => "SPACE_IDENTITY_MISMATCH",
            Self::RunNotFound => "RUN_NOT_FOUND",
            Self::RunNotFinished => "RUN_NOT_FINISHED",
            Self::InvalidRequest => "INVALID_REQUEST",
        }
    }
}

impl fmt::Display for RecoveryError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Space(error) => return error.fmt(f),
            Self::Io(_) => "a file could not be read or written",
            Self::InvalidDestination => {
                "the backup destination must be a new path outside the space, in an existing \
                 directory"
            }
            Self::InvalidBackup => "the backup is damaged or incomplete",
            Self::IncompatibleBackup => "the backup was created by a newer version",
            Self::TargetNotEmpty => "the target space already contains data",
            Self::UnfinishedRestore => "a restoration of this space is not finished",
            Self::AdmissionClosed => "the space is on hold",
            Self::NotHeld => "the space is not held by a restoration",
            Self::FormerServerActive => "the former server may still start the same work",
            Self::AccountMismatch => "the space belongs to another account",
            Self::RunNotFound => "the space has no such run",
            Self::RunNotFinished => "the run is not finished, or its outcome is not settled",
            Self::InvalidRequest => "the request is invalid",
        })
    }
}

impl std::error::Error for RecoveryError {}

impl From<SpaceError> for RecoveryError {
    fn from(error: SpaceError) -> Self {
        Self::Space(error)
    }
}

impl From<ContextError> for RecoveryError {
    fn from(error: ContextError) -> Self {
        Self::Space(error.into())
    }
}

impl From<sqlx::Error> for RecoveryError {
    fn from(error: sqlx::Error) -> Self {
        Self::Space(error.into())
    }
}

impl From<io::Error> for RecoveryError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

type Result<T, E = RecoveryError> = std::result::Result<T, E>;

/// Use one connection to a database, and close it before returning. The space
/// stays locked until SQLite has really closed it.
async fn with_database<T>(
    space: &Arc<LockedSpace>,
    path: &Path,
    read_only: bool,
    use_it: impl AsyncFnOnce(&mut SqliteConnection) -> Result<T>,
) -> Result<T> {
    let held = Arc::clone(space);
    // As in `database::inspect`: without a journal, the file is complete, and a
    // reader must not create one.
    let journal = |suffix: &str| {
        let mut name = path.as_os_str().to_owned();
        name.push(suffix);
        std::fs::symlink_metadata(name).is_ok_and(|metadata| metadata.len() > 0)
    };
    let immutable = read_only && !journal("-wal") && !journal("-journal");
    let mut connection = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(false)
        .read_only(read_only)
        .immutable(immutable)
        .foreign_keys(true)
        .pragma("recursive_triggers", "ON")
        .pragma("synchronous", "FULL")
        .busy_timeout(Duration::from_secs(30))
        // Never used to compare text, see `database::options`.
        .collation("macro_space_lock", move |left, right| {
            let _held = &held;
            left.cmp(right)
        })
        .connect()
        .await?;
    let result = use_it(&mut connection).await;
    let closed = connection.close().await;
    let value = result?;
    closed?;
    Ok(value)
}

/// A restored space needs a new identity before it can prove reassociation.
/// This checks only preparation of an offer. It never opens admission.
pub(crate) async fn can_prepare_association(
    store: &crate::store::SpaceStore,
) -> Result<bool, SpaceError> {
    let mut tx = store.pool().begin().await?;
    let (unbound, restoring): (bool, bool) = sqlx::query_as(
        "SELECT instance_id IS NULL, hold = 'restore' FROM server_space WHERE singleton = 1",
    )
    .fetch_one(&mut *tx)
    .await?;
    let ready = unbound
        && (!restoring
            || last_restore(&mut tx)
                .await
                .map_err(|error| match error {
                    RecoveryError::Space(space) => space,
                    _ => SpaceError::InvalidStorage,
                })?
                .is_some_and(|last| last.finished));
    tx.commit().await?;
    Ok(ready)
}

/// Latest restoration recorded in a database.
struct LastRestore {
    operation_id: String,
    finished: bool,
    receipt: Value,
}

async fn last_restore(connection: &mut SqliteConnection) -> Result<Option<LastRestore>> {
    let row: Option<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT operation_id, state, receipt_json FROM server_operations
         WHERE kind = ? ORDER BY rowid DESC LIMIT 1",
    )
    .bind(RESTORE)
    .fetch_optional(connection)
    .await?;
    row.map(|(operation_id, state, receipt)| {
        Ok(LastRestore {
            operation_id,
            finished: state == "succeeded",
            receipt: receipt
                .and_then(|receipt| serde_json::from_str(&receipt).ok())
                .ok_or(SpaceError::InvalidStorage)?,
        })
    })
    .transpose()
}

/// Whether the database file is a private regular file.
fn has_private_database(space: &LockedSpace) -> bool {
    let context = space.context();
    context
        .root()
        .join(DATABASE)
        .symlink_metadata()
        .is_ok_and(|metadata| is_private_file(&metadata, context.uid()))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}
