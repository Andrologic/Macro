//! Policy that the host leaves for a space, as specified in
//! `docs/macro-server/spaces.md`, and the admission of a departure under it.
//!
//! Two questions are kept apart. [`PolicyGate::storage`] tells whether the space
//! may open its storage, for instance to associate itself while its admission
//! is closed. [`PolicyGate::admit`] tells whether one departure may start now.
//!
//! Nothing is cached: the host may close the admission at any time, so every
//! call reads the file again. Any doubt closes the admission.
use crate::{
    connect::session::RelayOrigin,
    error::SpaceError,
    host::{Account, Kind},
    identity::{check_private_directory, ServerSpaceId, SpaceContext},
    lock::LockedSpace,
};
use serde::{Deserialize, Deserializer};
use sqlx::{Connection, SqliteConnection};
use std::{
    fmt,
    fs::{File, Metadata, OpenOptions},
    io::{ErrorKind, Read},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    time::Duration,
};

/// User of the host service.
const HOST_UID: u32 = 0;
/// Far above the longest policy, which only holds bounded identifiers.
const MAX_POLICY: u64 = 4096;
/// Openings of a file that the host is replacing, before a refusal.
const MAX_ATTEMPTS: u32 = 20;
const RETRY_DELAY: Duration = Duration::from_millis(1);

/// Why the host closed the admission.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClosedReason {
    AssociationRequired,
    Suspended,
    Retired,
    MachineAuthorizationWithdrawn,
}

/// Why the storage or a departure is refused. Messages never contain a path, an
/// account or an identifier.
#[derive(Debug)]
pub enum AdmissionError {
    /// The policy is missing, unreadable or was set aside by the host.
    PolicyUnavailable,
    /// The policy is not a file that only the host can write, or its content is
    /// not exactly what the contract allows.
    PolicyInvalid,
    /// The policy is addressed to another space.
    PolicyMismatch,
    /// The host closed the admission.
    Closed(ClosedReason),
    /// The space waits for its association, or for a decision after a restore.
    Held,
    /// The space is bound to another account than the one the host knows.
    AccountMismatch,
    /// The root or the database was refused, or SQLite failed.
    Space(SpaceError),
}

impl AdmissionError {
    /// Stable code from the space contract.
    pub fn code(&self) -> &'static str {
        match self {
            Self::PolicyUnavailable | Self::PolicyInvalid | Self::Closed(_) | Self::Held => {
                "SPACE_ADMISSION_CLOSED"
            }
            Self::PolicyMismatch | Self::AccountMismatch => "SPACE_IDENTITY_MISMATCH",
            Self::Space(error) => error.code(),
        }
    }
}

impl fmt::Display for AdmissionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::PolicyUnavailable => "the host gives this space no policy",
            Self::PolicyInvalid => "the policy of this space is invalid",
            Self::PolicyMismatch => "the policy belongs to another space",
            Self::Closed(ClosedReason::AssociationRequired) => "the space is not associated yet",
            Self::Closed(ClosedReason::Suspended) => "the space is suspended",
            Self::Closed(ClosedReason::Retired) => "the space was withdrawn",
            Self::Closed(ClosedReason::MachineAuthorizationWithdrawn) => {
                "this machine may no longer receive guests"
            }
            Self::Held => "the space is held until it is associated again",
            Self::AccountMismatch => "the space is bound to another account",
            Self::Space(error) => return error.fmt(f),
        })
    }
}

impl std::error::Error for AdmissionError {}

impl<E: Into<SpaceError>> From<E> for AdmissionError {
    fn from(error: E) -> Self {
        Self::Space(error.into())
    }
}

/// Valid policy, addressed to this space when it was read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Policy {
    revision: i64,
    kind: Kind,
    account: Option<Account>,
    closed: Option<ClosedReason>,
}

/// Exact content of the file. Every field is required, even when it is null.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WirePolicy {
    v: u8,
    space_id: String,
    revision: i64,
    kind: WireKind,
    #[serde(deserialize_with = "required")]
    account: Option<WireAccount>,
    admission: WireAdmission,
    #[serde(deserialize_with = "required")]
    reason: Option<ClosedReason>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum WireKind {
    Owner,
    Guest,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum WireAdmission {
    Open,
    Closed,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WireAccount {
    relay_origin: String,
    account_id: String,
}

/// Without this, serde reads a missing optional field as null.
fn required<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    Option::deserialize(deserializer)
}

impl Policy {
    fn parse(contents: &[u8], space_id: &ServerSpaceId) -> Result<Self, AdmissionError> {
        let wire: WirePolicy =
            serde_json::from_slice(contents).map_err(|_| AdmissionError::PolicyInvalid)?;
        if wire.v != 1 || ServerSpaceId::parse(&wire.space_id).is_err() {
            return Err(AdmissionError::PolicyInvalid);
        }
        if wire.space_id != space_id.as_str() {
            return Err(AdmissionError::PolicyMismatch);
        }
        let policy = Self {
            revision: wire.revision,
            kind: match wire.kind {
                WireKind::Owner => Kind::Owner,
                WireKind::Guest => Kind::Guest,
            },
            account: wire.account.map(|account| Account {
                relay_origin: account.relay_origin,
                account_id: account.account_id,
            }),
            closed: wire.reason,
        };
        let announced_open = matches!(wire.admission, WireAdmission::Open);
        let valid = policy.revision > 0
            && announced_open == policy.closed.is_none()
            && match &policy.account {
                Some(account) => {
                    RelayOrigin::parse(&account.relay_origin).is_ok()
                        && !account.account_id.is_empty()
                }
                // Only an owner that is not associated has no account.
                None => policy.kind == Kind::Owner && !announced_open,
            };
        valid.then_some(policy).ok_or(AdmissionError::PolicyInvalid)
    }

    /// Revision of the space in `host.db` when the host wrote this policy.
    pub fn revision(&self) -> i64 {
        self.revision
    }

    /// Whose space it is.
    pub fn kind(&self) -> Kind {
        self.kind
    }

    /// Account that the host bound to the space.
    pub fn account(&self) -> Option<&Account> {
        self.account.as_ref()
    }

    /// Why no departure is admitted, or `None` if the host allows them.
    pub fn closed(&self) -> Option<ClosedReason> {
        self.closed
    }
}

/// Reads the policy of one locked space.
#[derive(Debug, Clone)]
pub struct PolicyGate {
    context: SpaceContext,
    /// State directory of the host, which contains `spaces/<SpaceId>`.
    state: PathBuf,
    host_uid: u32,
    /// Group of the space, the only one that can read its policy.
    gid: u32,
}

impl PolicyGate {
    /// Locate the policy from the root given to the process. The root must be in
    /// the `spaces` directory of the installation.
    pub fn new(space: &LockedSpace) -> Result<Self, AdmissionError> {
        // The host gives the account and its group the same number.
        Self::with_owner(space, HOST_UID, space.context().uid())
    }

    /// Tests run without privileges, so they cannot create a file of `root`.
    fn with_owner(space: &LockedSpace, host_uid: u32, gid: u32) -> Result<Self, AdmissionError> {
        Self::from_context(space.context().clone(), host_uid, gid)
    }

    /// Inspect storage admission without taking the service lock. No gate
    /// escapes this call, so the diagnostic cannot authorize a departure.
    pub fn inspect(context: &SpaceContext) -> Result<Policy, AdmissionError> {
        Self::from_context(context.clone(), HOST_UID, context.uid())?.storage()
    }

    fn from_context(
        context: SpaceContext,
        host_uid: u32,
        gid: u32,
    ) -> Result<Self, AdmissionError> {
        let state = context
            .root()
            .parent()
            .filter(|spaces| spaces.file_name() == Some("spaces".as_ref()))
            .and_then(|spaces| spaces.parent())
            .ok_or(AdmissionError::PolicyUnavailable)?
            .to_owned();
        Ok(Self {
            context,
            state,
            host_uid,
            gid,
        })
    }

    /// Policy of a space that may open its storage, for its association, its
    /// revocations or the end of its current work. **It admits no departure**,
    /// even if [`Policy::closed`] is `None`.
    ///
    /// Call it at startup, between the lock and the database.
    pub fn storage(&self) -> Result<Policy, AdmissionError> {
        let policy = self.read()?;
        match policy.closed {
            Some(ClosedReason::Retired) => Err(AdmissionError::Closed(ClosedReason::Retired)),
            _ => Ok(policy),
        }
    }

    /// Admit one departure in the transaction that records it.
    ///
    /// Checks the identity of the database, its hold, the policy, and that both
    /// name the same account. The caller still checks, in the same transaction,
    /// what the host does not know: the validity of the rights, the mandate, the
    /// revision, the connections and the absence of active work.
    ///
    /// Takes the write lock of SQLite before it reads the policy, even if the
    /// transaction was not started with `BEGIN IMMEDIATE`. After a refusal, roll
    /// back. After the commit, call [`Admission::confirm`].
    pub async fn admit(&self, tx: &mut SqliteConnection) -> Result<Admission<'_>, AdmissionError> {
        // The engine gives Admission::bind the connection of its transaction.
        // Reject an autocommit connection before reading the policy.
        if !tx.is_in_transaction() {
            return Err(AdmissionError::PolicyUnavailable);
        }
        // Changes nothing, but no other writer can now change the row before the
        // end of the transaction.
        let row: Option<(String, String, Option<String>, Option<String>)> = sqlx::query_as(
            "UPDATE server_space SET hold = hold WHERE singleton = 1
             RETURNING space_id, hold, relay_origin, account_id",
        )
        .fetch_optional(tx)
        .await?;
        let (space_id, hold, relay_origin, account_id) = row.ok_or(SpaceError::ForeignDatabase)?;
        if space_id != self.context.space_id().as_str() {
            return Err(SpaceError::ForeignDatabase.into());
        }
        let policy = self.read()?;
        if let Some(reason) = policy.closed {
            return Err(AdmissionError::Closed(reason));
        }
        if hold != "none" {
            return Err(AdmissionError::Held);
        }
        let bound = relay_origin
            .zip(account_id)
            .map(|(relay_origin, account_id)| Account {
                relay_origin,
                account_id,
            });
        if bound.is_none() || bound != policy.account {
            return Err(AdmissionError::AccountMismatch);
        }
        Ok(Admission { gate: self, policy })
    }

    fn read(&self) -> Result<Policy, AdmissionError> {
        self.read_with(Self::open_file)
    }

    fn open_file(path: &Path) -> std::io::Result<File> {
        OpenOptions::new()
            .read(true)
            // Do not block if the path is a pipe.
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
    }

    fn read_with(
        &self,
        mut open: impl FnMut(&Path) -> std::io::Result<File>,
    ) -> Result<Policy, AdmissionError> {
        // A withdrawal gives the root back to the host. A policy restored later
        // must not open the space again.
        check_private_directory(self.context.root(), self.context.uid())?;
        let directory = self.state.join("policy");
        // Whoever can write here could replace the policy.
        for path in [&self.state, &directory] {
            let metadata = path
                .symlink_metadata()
                .map_err(|_| AdmissionError::PolicyUnavailable)?;
            let trusted = metadata.is_dir()
                && metadata.uid() == self.host_uid
                && metadata.mode() & 0o7777 == 0o711;
            if !trusted {
                return Err(AdmissionError::PolicyInvalid);
            }
        }
        let id = self.context.space_id();
        let path = directory.join(format!("{}.json", id.as_str()));
        let mut attempts = 0;
        let (file, metadata) = loop {
            let opened = open(&path)
                .and_then(|file| file.metadata().map(|metadata| (file, metadata)))
                .map_err(|_| AdmissionError::PolicyUnavailable)?;
            attempts += 1;
            // Without a name, the file was just replaced: read the new one. The
            // path may lead to the old one until the kernel ends the rename.
            if opened.1.nlink() > 0 || attempts == MAX_ATTEMPTS {
                break opened;
            }
            std::thread::sleep(RETRY_DELAY);
        };
        if !self.is_policy_file(&metadata) {
            return Err(AdmissionError::PolicyInvalid);
        }
        let mut contents = Vec::new();
        file.take(MAX_POLICY)
            .read_to_end(&mut contents)
            .map_err(|_| AdmissionError::PolicyUnavailable)?;
        // The host moves an open policy here when it cannot write the closed
        // one. Until it removes this mark, its last update is not finished.
        let aside = directory.join(format!(".closed-{}", id.as_str()));
        match aside.symlink_metadata() {
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            _ => return Err(AdmissionError::PolicyUnavailable),
        }
        Policy::parse(&contents, id)
    }

    fn is_policy_file(&self, metadata: &Metadata) -> bool {
        metadata.is_file()
            && metadata.uid() == self.host_uid
            && metadata.gid() == self.gid
            && metadata.mode() & 0o7777 == 0o640
            && metadata.nlink() == 1
            && metadata.len() <= MAX_POLICY
    }
}

/// Admission of one departure. Never keep it for another one.
#[derive(Debug)]
#[must_use = "confirm the admission just before the launch"]
pub struct Admission<'a> {
    gate: &'a PolicyGate,
    policy: Policy,
}

impl Admission<'_> {
    /// Policy under which the departure was admitted.
    pub fn policy(&self) -> &Policy {
        &self.policy
    }

    /// Read the policy again after the commit, just before the launch. Any change
    /// refuses the departure: record it as not started.
    pub fn confirm(self) -> Result<(), AdmissionError> {
        let current = self.gate.read()?;
        if let Some(reason) = current.closed {
            return Err(AdmissionError::Closed(reason));
        }
        // Closed and opened again in the meantime, for instance.
        (current == self.policy)
            .then_some(())
            .ok_or(AdmissionError::PolicyUnavailable)
    }
}

#[cfg(test)]
mod tests;
