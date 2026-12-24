//! Host service: which accounts may have a space on this machine, and the life
//! of each space from its invitation to its purge.
//!
//! The contract is `docs/macro-server/spaces.md`. The host records a transition
//! in `host.db` before its effect, and every effect can be repeated. After a
//! stop, [`Host::resume`] finishes what was recorded. A space is always handled
//! alone: a failure in one never stops or changes another.
//!
//! `macro-server host` runs it, see [`Host::serve_requests`]. It opens no socket
//! itself: systemd gives it the listener. The UID of a caller is the one that the
//! kernel reports for its peer.
mod association;
mod database;
mod error;
mod files;
mod invitations;
mod lifecycle;
mod local;
mod replacement;
mod service;
mod system;
mod ubuntu;

pub use error::HostError;
pub use invitations::{Acceptance, Invitation, InvitationState};
pub use replacement::ReplacementVerifier;
pub use system::{
    AcceptanceClaim, GuestAuthorization, NoRelayProof, RelayVerifier, ReplacementClaim, System,
};
pub use ubuntu::UbuntuSystem;

use crate::identity::ServerSpaceId;
use files::Files;
use serde::Serialize;
use sqlx::{Connection, SqliteConnection};
use std::{fmt, ops::RangeInclusive, path::PathBuf};

/// UIDs and GIDs of the spaces, the same range as `macro-server-setup`.
pub const UIDS: RangeInclusive<u32> = 70_000..=79_999;

/// Account of a relay. A displayed name never identifies anyone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub relay_origin: String,
    pub account_id: String,
}

macro_rules! names {
    ($(#[$meta:meta])* $type:ident { $($variant:ident = $name:literal),+ $(,)? }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
        #[serde(rename_all = "lowercase")]
        pub enum $type { $($variant),+ }

        impl $type {
            /// Name in `host.db`.
            pub fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $name),+ }
            }

            fn parse(name: &str) -> Option<Self> {
                match name { $($name => Some(Self::$variant),)+ _ => None }
            }
        }
    };
}
use names;

names! {
    /// Whose space it is.
    Kind { Owner = "owner", Guest = "guest" }
}

names! {
    /// Step in the life of a space.
    State {
        Provisioning = "provisioning",
        Associating = "associating",
        Active = "active",
        Suspended = "suspended",
        Retiring = "retiring",
        Retired = "retired",
        Purged = "purged",
    }
}

/// Administrative state of a space. It never describes its content.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostedSpace {
    pub space_id: ServerSpaceId,
    pub kind: Kind,
    pub state: State,
    pub revision: i64,
    pub uid: u32,
    pub account: Option<Account>,
    pub instance_id: Option<String>,
    pub purge_after_ms: Option<i64>,
}

/// UID of a local caller, from `SO_PEERCRED` and never from its request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Peer(pub u32);

/// What a caller may administer.
enum Authority {
    Root,
    Owner(HostedSpace),
    Guest(HostedSpace),
}

/// The state directory, locked for this process, and `host.db`.
pub struct Host<S, V> {
    db: SqliteConnection,
    system: S,
    relay: V,
    machine_id: String,
    /// How long the data of a withdrawn space is kept.
    retention_ms: i64,
    /// Dropped last: the lock covers the database.
    files: Files,
}

impl<S, V> fmt::Debug for Host<S, V> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Host").finish_non_exhaustive()
    }
}

impl<S: System, V: RelayVerifier> Host<S, V> {
    /// Open the state directory prepared by the installation, and take over the
    /// owner's space. Call [`Self::resume`] next.
    ///
    /// The retention is a product decision announced to the guests, so it has no
    /// default value.
    pub async fn open(
        directory: PathBuf,
        system: S,
        relay: V,
        retention_ms: i64,
        now: i64,
    ) -> Result<Self, HostError> {
        if retention_ms < 0 {
            return Err(HostError::InvalidRequest);
        }
        let files = Files::open(directory)?;
        files.require_installation()?;
        let (db, machine_id) = database::open(&files).await?;
        let mut host = Self {
            db,
            system,
            relay,
            machine_id,
            retention_ms,
            files,
        };
        host.import_owner(now).await?;
        Ok(host)
    }

    /// Close the database, then release the lock.
    pub async fn close(self) -> Result<(), HostError> {
        Ok(self.db.close().await?)
    }

    /// Identity of this machine. It gives access to no space.
    pub fn machine_id(&self) -> &str {
        &self.machine_id
    }

    /// Replace the record of `macro-server-setup` by a row, once. A stop between
    /// the two leaves both, and the next start only marks the record as imported.
    async fn import_owner(&mut self, now: i64) -> Result<(), HostError> {
        let Some(id) = self.files.recorded_owner()? else {
            return Ok(());
        };
        match database::find_space(&mut self.db, &id).await? {
            Some(space) if space.kind == Kind::Owner => {}
            Some(_) => return Err(HostError::InvalidState),
            None => {
                let uid = self
                    .system
                    .account(&id)?
                    .filter(|uid| UIDS.contains(uid))
                    .ok_or(HostError::ResourceLost)?;
                let mut tx = self.db.begin_with("BEGIN IMMEDIATE").await?;
                database::insert_space(&mut tx, &id, Kind::Owner, uid, None, now)
                    .await
                    .map_err(|error| on_duplicate(error, HostError::InvalidState))?;
                // Already prepared: a missing part is a loss, not a next step.
                database::set_state(&mut tx, &id, State::Associating).await?;
                let space = database::find_space(&mut tx, &id)
                    .await?
                    .ok_or(HostError::InvalidState)?;
                self.files.check(&mut self.system, &space)?;
                self.files.check_installed_root(&mut self.system, &space)?;
                tx.commit().await?;
            }
        }
        self.files.mark_imported()
    }

    async fn authority(&mut self, peer: Peer) -> Result<Authority, HostError> {
        if peer.0 == 0 {
            return Ok(Authority::Root);
        }
        let space = database::space_of_uid(&mut self.db, peer.0)
            .await?
            .ok_or(HostError::Forbidden)?;
        Ok(match space.kind {
            Kind::Owner => Authority::Owner(space),
            Kind::Guest => Authority::Guest(space),
        })
    }

    /// Account of the owner, who alone invites. Its relay is the only one whose
    /// accounts can be invited.
    async fn inviting_owner(&mut self, peer: Peer) -> Result<Account, HostError> {
        match self.authority(peer).await? {
            Authority::Owner(HostedSpace {
                state: State::Active | State::Suspended,
                account: Some(account),
                ..
            }) => Ok(account),
            _ => Err(HostError::Forbidden),
        }
    }
}

/// Give a unique index its meaning.
fn on_duplicate(error: sqlx::Error, meaning: HostError) -> HostError {
    let duplicate = error
        .as_database_error()
        .is_some_and(|error| error.is_unique_violation());
    if duplicate {
        meaning
    } else {
        error.into()
    }
}

/// `opaqueId` of the Connect contract.
fn is_opaque_id(value: &str) -> bool {
    (8..=128).contains(&value.len())
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}
