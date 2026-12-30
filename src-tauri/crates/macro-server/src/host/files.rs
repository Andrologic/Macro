//! Files of the host, outside and around the roots of the spaces.
use super::{Account, HostError, HostedSpace, Kind, State, System};
use crate::{
    identity::{check_private_directory, effective_uid, ServerSpaceId},
    lock::is_private_file,
};
use serde::Serialize;
use std::{
    fs::{self, File, OpenOptions, Permissions, TryLockError},
    io::{self, ErrorKind, Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};

const OWNER_RECORD: &str = "owner-space";
const OWNER_RECEIPT: &str = "owner-imported";
const DATABASE: &str = "host.db";
const MACHINE_KEY: &str = "machine.key";
/// Same directories as `macro-server-setup`.
const ROOT_DIRECTORIES: [&str; 7] = [
    "data", "config", "vault", "connect", "staging", "logs", "home",
];

/// Policy read by a space before each admission.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Policy<'a> {
    v: u8,
    space_id: &'a str,
    revision: i64,
    kind: Kind,
    account: Option<&'a Account>,
    admission: &'static str,
    reason: Option<&'static str>,
}

impl<'a> Policy<'a> {
    /// Open only for an active space, and for a guest of an authorized machine.
    fn of(space: &'a HostedSpace, guests_allowed: bool) -> Self {
        let reason = match space.state {
            State::Provisioning | State::Associating => Some("associationRequired"),
            State::Suspended => Some("suspended"),
            State::Retiring | State::Retired | State::Purged => Some("retired"),
            State::Active if space.kind == Kind::Guest && !guests_allowed => {
                Some("machineAuthorizationWithdrawn")
            }
            State::Active => None,
        };
        Self {
            v: 1,
            space_id: space.space_id.as_str(),
            revision: space.revision,
            kind: space.kind,
            account: space.account.as_ref(),
            admission: if reason.is_some() { "closed" } else { "open" },
            reason,
        }
    }
}

/// Locked state directory, `/var/lib/macro-server` once installed.
pub(super) struct Files {
    base: PathBuf,
    /// `root` in production, where only the host can write here.
    uid: u32,
    /// The lock that `macro-server-setup` also takes, released with the process.
    _lock: File,
}

impl Files {
    pub(super) fn open(base: PathBuf) -> Result<Self, HostError> {
        let uid = effective_uid();
        let host = base.join("host");
        for (path, mode) in [
            (base.clone(), 0o711),
            (base.join("keys"), 0o700),
            (base.join("policy"), 0o711),
            (base.join("spaces"), 0o711),
        ] {
            let metadata = path
                .symlink_metadata()
                .map_err(|_| HostError::InvalidState)?;
            if !is_directory(&metadata, mode) || metadata.uid() != uid {
                return Err(HostError::InvalidState);
            }
        }
        // Also refuses a relative path and a link in any component.
        check_private_directory(&host, uid).map_err(|_| HostError::InvalidState)?;
        let lock = File::open(&host)?;
        lock.try_lock().map_err(|error| match error {
            TryLockError::WouldBlock => HostError::Locked,
            TryLockError::Error(error) => HostError::System(error),
        })?;
        Ok(Self {
            base,
            uid,
            _lock: lock,
        })
    }

    fn host(&self, name: &str) -> PathBuf {
        self.base.join("host").join(name)
    }

    fn root(&self, id: &ServerSpaceId) -> PathBuf {
        self.base.join("spaces").join(id.as_str())
    }

    fn key(&self, id: &ServerSpaceId) -> PathBuf {
        self.base.join("keys").join(format!("{}.cred", id.as_str()))
    }

    fn policy(&self, id: &ServerSpaceId) -> PathBuf {
        let name = format!("{}.json", id.as_str());
        self.base.join("policy").join(name)
    }

    /// Require a trace of the owner's space. Without one, a new `host.db` would
    /// make `macro-server-setup` refuse to finish an interrupted installation.
    pub(super) fn require_installation(&self) -> Result<(), HostError> {
        for name in [OWNER_RECORD, OWNER_RECEIPT, DATABASE] {
            if exists(&self.host(name))? {
                return Ok(());
            }
        }
        Err(HostError::OwnerNotPrepared)
    }

    /// Path of `host.db`, created empty if it is missing.
    pub(super) fn database(&self) -> Result<PathBuf, HostError> {
        let path = self.host(DATABASE);
        match path.symlink_metadata() {
            Err(error) if error.kind() == ErrorKind::NotFound => {
                if self.read_private(OWNER_RECEIPT, 64)?.is_some() {
                    return Err(HostError::InvalidState);
                }
                create_file(&path)?;
                sync_parent(&path)?;
            }
            Ok(metadata) if is_private_file(&metadata, self.uid) => {}
            _ => return Err(HostError::InvalidState),
        }
        Ok(path)
    }

    /// Whether a new `host.db` would forget a space. Only the space that the
    /// installation recorded may exist before it.
    pub(super) fn has_unrecorded_space(
        &self,
        recorded: Option<&ServerSpaceId>,
    ) -> Result<bool, HostError> {
        for directory in ["keys", "policy", "spaces"] {
            for entry in fs::read_dir(self.base.join(directory))? {
                let name = entry?.file_name();
                let known = name.to_str().zip(recorded).is_some_and(|(name, id)| {
                    let name = name.strip_prefix(".new-").unwrap_or(name);
                    name.starts_with(id.as_str())
                });
                if !known {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    /// Space recorded by `macro-server-setup`, until [`Self::mark_imported`].
    pub(super) fn recorded_owner(&self) -> Result<Option<ServerSpaceId>, HostError> {
        let Some(record) = self.read_private(OWNER_RECORD, 64)? else {
            return Ok(None);
        };
        let record = String::from_utf8(record).map_err(|_| HostError::InvalidState)?;
        let (phase, id) = record
            .strip_suffix('\n')
            .and_then(|line| line.split_once(' '))
            .ok_or(HostError::InvalidState)?;
        let id = ServerSpaceId::parse(id).map_err(|_| HostError::InvalidState)?;
        match phase {
            "prepared" => Ok(Some(id)),
            "provisioning" => Err(HostError::OwnerNotPrepared),
            _ => Err(HostError::InvalidState),
        }
    }

    pub(super) fn mark_imported(&self) -> Result<(), HostError> {
        // Keep a receipt for setup, never a source for reconstructing host.db.
        let receipt = self.host(OWNER_RECEIPT);
        fs::rename(self.host(OWNER_RECORD), &receipt)?;
        sync_parent(&receipt)?;
        Ok(())
    }

    pub(super) fn machine_key(&self) -> Result<Option<Vec<u8>>, HostError> {
        self.read_private(MACHINE_KEY, 1024)
    }

    pub(super) fn write_machine_key(&self, key: &[u8]) -> Result<(), HostError> {
        let new = self.host(".new-machine.key");
        remove_file(&new)?;
        create_file(&new)?.write_all(key)?;
        replace(&new, &self.host(MACHINE_KEY))
    }

    fn read_private(&self, name: &str, limit: u64) -> Result<Option<Vec<u8>>, HostError> {
        let file = OpenOptions::new()
            .read(true)
            // `O_NONBLOCK` only matters if the path is a pipe.
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(self.host(name));
        let file = match file {
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            other => other.map_err(|_| HostError::InvalidState)?,
        };
        let metadata = file.metadata()?;
        if !is_private_file(&metadata, self.uid) || metadata.len() > limit {
            return Err(HostError::InvalidState);
        }
        let mut contents = Vec::new();
        file.take(limit).read_to_end(&mut contents)?;
        Ok(Some(contents))
    }

    /// Create what a new space still lacks, in the order of the contract. Its
    /// admission is closed.
    pub(super) fn provision(
        &self,
        system: &mut impl System,
        space: &HostedSpace,
    ) -> Result<(), HostError> {
        let (id, uid) = (&space.space_id, space.uid);
        if system.account(id)?.is_none() {
            system.create_account(id, uid)?;
        }
        if system.account(id)? != Some(uid) {
            return Err(HostError::ResourceLost);
        }
        if !exists(&self.root(id))? {
            self.create_root(system, id, uid)?;
        }
        if !exists(&self.key(id))? {
            let new = temporary(&self.key(id), id);
            remove_file(&new)?;
            system.seal_new_key(&new)?;
            fs::set_permissions(&new, Permissions::from_mode(0o600))?;
            self.check_key(&new)?;
            replace(&new, &self.key(id))?;
        }
        self.write_policy(system, space, false)?;
        self.check(system, space)
    }

    /// Build the root under a name that no space can have. Once renamed, the
    /// host never creates or changes anything below it.
    fn create_root(
        &self,
        system: &mut impl System,
        id: &ServerSpaceId,
        uid: u32,
    ) -> Result<(), HostError> {
        let root = self.root(id);
        let new = temporary(&root, id);
        remove_directory(&new)?;
        fs::create_dir(&new)?;
        let directories = ROOT_DIRECTORIES.map(|name| new.join(name));
        for directory in &directories {
            fs::create_dir(directory)?;
        }
        for path in directories.iter().chain([&new]) {
            fs::set_permissions(path, Permissions::from_mode(0o700))?;
            system.set_owner(path, uid, uid)?;
        }
        replace(&new, &root)
    }

    fn check_key(&self, path: &Path) -> Result<(), HostError> {
        path.symlink_metadata()
            .is_ok_and(|metadata| is_private_file(&metadata, self.uid) && metadata.len() > 0)
            .then_some(())
            .ok_or(HostError::ResourceLost)
    }

    /// Require every resource of a space that must still exist.
    pub(super) fn check(
        &self,
        system: &mut impl System,
        space: &HostedSpace,
    ) -> Result<(), HostError> {
        let policy = self.policy(&space.space_id);
        let present = policy
            .symlink_metadata()
            .is_ok_and(|metadata| metadata.is_file());
        if !present || system.owner(&policy)? != (self.uid, space.uid) {
            return Err(HostError::ResourceLost);
        }
        self.check_resources(system, space)
    }

    /// Require everything but the policy.
    fn check_resources(
        &self,
        system: &mut impl System,
        space: &HostedSpace,
    ) -> Result<(), HostError> {
        let (id, uid) = (&space.space_id, space.uid);
        let root = self.root(id);
        let present = root
            .symlink_metadata()
            .is_ok_and(|metadata| is_directory(&metadata, 0o700));
        if !present || system.account(id)? != Some(uid) || system.owner(&root)? != (uid, uid) {
            return Err(HostError::ResourceLost);
        }
        self.check_key(&self.key(id))
    }

    /// Require the directories that the installation gives to the owner's space.
    /// Only for the import: later, their content belongs to the space.
    pub(super) fn check_installed_root(
        &self,
        system: &mut impl System,
        space: &HostedSpace,
    ) -> Result<(), HostError> {
        for name in ["data", "config", "home"] {
            let path = self.root(&space.space_id).join(name);
            let private = path
                .symlink_metadata()
                .is_ok_and(|metadata| is_directory(&metadata, 0o700));
            if !private || system.owner(&path)? != (space.uid, space.uid) {
                return Err(HostError::ResourceLost);
            }
        }
        Ok(())
    }

    /// Update the policy of a live space, and require its other resources. A
    /// closure does not wait for them. A missing policy only comes back if
    /// [`Self::close_without_replacement`] set it aside.
    pub(super) fn update_policy(
        &self,
        system: &mut impl System,
        space: &HostedSpace,
        guests_allowed: bool,
    ) -> Result<(), HostError> {
        let policy = self.policy(&space.space_id);
        let aside = set_aside(&policy, &space.space_id);
        let known = exists(&policy).unwrap_or(true) || exists(&aside).unwrap_or(true);
        let closed = Policy::of(space, guests_allowed).reason.is_some();
        if closed && known {
            if let Err(error) = self.write_policy(system, space, guests_allowed) {
                self.close_without_replacement(system, space);
                return Err(error);
            }
        } else {
            if !known {
                return Err(HostError::ResourceLost);
            }
            self.check_resources(system, space)?;
            self.write_policy(system, space, guests_allowed)?;
        }
        remove_file(&aside)?;
        self.check(system, space)
    }

    /// Close the admission when the closed policy cannot be written, for
    /// instance on a full disk: the space must not keep reading the open one.
    ///
    /// Setting it aside needs no space, and records that the host did it, so a
    /// later update may write the policy again. If even the directory cannot be
    /// changed, stop the unit. The caller reports the original error.
    fn close_without_replacement(&self, system: &mut impl System, space: &HostedSpace) {
        let policy = self.policy(&space.space_id);
        let _ = fs::rename(&policy, set_aside(&policy, &space.space_id));
        if exists(&policy).unwrap_or(true) {
            let _ = remove_file(&policy);
        }
        let _ = sync_parent(&policy);
        if exists(&policy).unwrap_or(true) {
            let _ = system.stop_unit(&space.space_id);
        }
    }

    /// Replace the policy. Only the group of the space can read it.
    fn write_policy(
        &self,
        system: &mut impl System,
        space: &HostedSpace,
        guests_allowed: bool,
    ) -> Result<(), HostError> {
        let path = self.policy(&space.space_id);
        let new = temporary(&path, &space.space_id);
        let mut policy = serde_json::to_vec(&Policy::of(space, guests_allowed))
            .map_err(|_| HostError::InvalidState)?;
        policy.push(b'\n');
        remove_file(&new)?;
        create_file(&new)?.write_all(&policy)?;
        system.set_owner(&new, self.uid, space.uid)?;
        fs::set_permissions(&new, Permissions::from_mode(0o640))?;
        replace(&new, &path)
    }

    /// Close the admission of a space, then make it impossible to start and its
    /// data unreachable. Nothing that is already gone comes back.
    pub(super) fn withdraw(
        &self,
        system: &mut impl System,
        space: &HostedSpace,
    ) -> Result<(), HostError> {
        let id = &space.space_id;
        let policy = self.policy(id);
        if exists(&policy).unwrap_or(true) && self.write_policy(system, space, false).is_err() {
            // The stop below must be attempted in any case.
            let _ = remove_file(&policy);
        }
        system.stop_unit(id)?;
        remove_file(&set_aside(&policy, id))?;
        for path in [policy, self.key(id)] {
            remove_file(&temporary(&path, id))?;
            remove_file(&path)?;
        }
        let root = self.root(id);
        remove_directory(&temporary(&root, id))?;
        if exists(&root)? {
            system.set_owner(&root, self.uid, self.uid)?;
            File::open(&root)?.sync_all()?;
        }
        Ok(())
    }

    /// Delete the data of a withdrawn space.
    pub(super) fn purge(&self, id: &ServerSpaceId) -> Result<(), HostError> {
        remove_directory(&self.root(id))
    }
}

fn is_directory(metadata: &fs::Metadata, mode: u32) -> bool {
    metadata.is_dir() && metadata.mode() & 0o7777 == mode
}

fn temporary(path: &Path, id: &ServerSpaceId) -> PathBuf {
    path.with_file_name(format!(".new-{}", id.as_str()))
}

/// Name of an open policy that the host had to close without replacing it.
fn set_aside(policy: &Path, id: &ServerSpaceId) -> PathBuf {
    policy.with_file_name(format!(".closed-{}", id.as_str()))
}

/// Whether anything has this name, including a dangling link.
pub(super) fn exists(path: &Path) -> io::Result<bool> {
    match path.symlink_metadata() {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

pub(super) fn create_file(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
}

/// Never leave a partial file under the final name.
fn replace(new: &Path, path: &Path) -> Result<(), HostError> {
    File::open(new)?.sync_all()?;
    fs::rename(new, path)?;
    Ok(sync_parent(path)?)
}

pub(super) fn sync_parent(path: &Path) -> io::Result<()> {
    let parent = path.parent().ok_or(ErrorKind::InvalidInput)?;
    File::open(parent)?.sync_all()
}

fn remove_file(path: &Path) -> Result<(), HostError> {
    removed(path, fs::remove_file(path))
}

fn remove_directory(path: &Path) -> Result<(), HostError> {
    removed(path, fs::remove_dir_all(path))
}

/// Synchronize even when nothing was left: a previous stop may have come first.
fn removed(path: &Path, result: io::Result<()>) -> Result<(), HostError> {
    match result {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(error.into()),
        _ => Ok(sync_parent(path)?),
    }
}
