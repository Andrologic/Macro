//! Format of a backup: a directory with `manifest.json`, its SHA-256 and one
//! numbered file per saved file.
use super::{files, RecoveryError, Result, DATABASE, SIDECARS};
use crate::identity::ServerSpaceId;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeSet,
    ffi::OsString,
    io::{Read, Write},
    os::unix::ffi::{OsStrExt, OsStringExt},
    path::{Component, Path, PathBuf},
};

const FORMAT: &str = "macro-space-backup/1";
const MANIFEST: &str = "manifest.json";
const CHECKSUM: &str = "manifest.sha256";
pub(super) const FILES: &str = "files";
const MAX_MANIFEST: u64 = 256 * 1024 * 1024;

/// Directories of the space that a backup covers. Everything else is excluded,
/// including the vault, the Connect identity, the lock and the logs.
pub(super) const ROOTS: [&str; 2] = ["data", "config"];
/// Binds local agreements to one configuration. A restored space gets another.
const MACHINE_ID: &str = "config/.agsdl-machine-id";
/// Folders written by tools, whose content the server does not control.
const WORKING_FOLDERS: &str = "data/agsdl-working-folders";

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Manifest {
    format: String,
    space_id: String,
    /// Root of the space, to move the absolute paths found below it.
    root: Encoded,
    pub created_at_ms: i64,
    /// Sorted, so that a directory comes before its content.
    pub entries: Vec<Entry>,
    /// Paths of working folders that could not be saved.
    pub omitted: Vec<Encoded>,
}

#[derive(Debug, Serialize, Deserialize)]
pub(super) struct Entry {
    pub path: Encoded,
    #[serde(flatten)]
    pub kind: Kind,
}

/// Modes only keep the bits of the owner, the sole user of a private root.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(super) enum Kind {
    Directory {
        mode: u32,
    },
    File {
        mode: u32,
        size: u64,
        sha256: String,
    },
    Link {
        target: Encoded,
    },
}

/// Path as URL-safe base64, since Linux names are not always text.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub(super) struct Encoded(pub PathBuf);

impl From<Encoded> for String {
    fn from(path: Encoded) -> Self {
        URL_SAFE_NO_PAD.encode(path.0.as_os_str().as_bytes())
    }
}

impl TryFrom<String> for Encoded {
    type Error = base64::DecodeError;

    fn try_from(text: String) -> std::result::Result<Self, Self::Error> {
        let bytes = URL_SAFE_NO_PAD.decode(text)?;
        Ok(Self(OsString::from_vec(bytes).into()))
    }
}

/// Paths that a backup leaves out. The database is saved without its journals.
pub(super) fn is_excluded(path: &Path) -> bool {
    path == Path::new(MACHINE_ID) || SIDECARS.iter().any(|sidecar| path == Path::new(sidecar))
}

pub(super) fn is_working_folder(path: &Path) -> bool {
    path.starts_with(WORKING_FOLDERS) && path != Path::new(WORKING_FOLDERS)
}

/// Name of the content of the entry at this position.
pub(super) fn blob(index: usize) -> String {
    format!("{index:08}")
}

impl Manifest {
    pub(super) fn new(space_id: &ServerSpaceId, root: &Path, created_at_ms: i64) -> Self {
        Self {
            format: FORMAT.into(),
            space_id: space_id.as_str().into(),
            root: Encoded(root.to_owned()),
            created_at_ms,
            entries: Vec::new(),
            omitted: Vec::new(),
        }
    }

    pub(super) fn space_id(&self) -> &str {
        &self.space_id
    }

    pub(super) fn root(&self) -> &Path {
        &self.root.0
    }

    /// Write the manifest last, once every file it lists is durable.
    pub(super) fn write(&self, backup: &Path) -> Result<()> {
        let bytes = serde_json::to_vec(self).map_err(std::io::Error::from)?;
        if bytes.len() as u64 > MAX_MANIFEST {
            return Err(RecoveryError::Io(std::io::ErrorKind::FileTooLarge.into()));
        }
        for (name, content) in [
            (CHECKSUM, files::sha256(&bytes).as_bytes()),
            (MANIFEST, &bytes),
        ] {
            let mut file = files::create_private(&backup.join(name))?;
            file.write_all(content)?;
            file.sync_all()?;
        }
        Ok(())
    }

    /// Read a manifest and check everything that does not need the files.
    /// Returns its SHA-256 too, which identifies the backup.
    pub(super) fn read(backup: &Path) -> Result<(Self, String)> {
        let read = |name, limit: u64| {
            let mut bytes = Vec::new();
            files::open_regular(&backup.join(name))
                .and_then(|file| file.take(limit + 1).read_to_end(&mut bytes))
                .ok()
                .filter(|read| *read as u64 <= limit)
                .map(|_| bytes)
                .ok_or(RecoveryError::InvalidBackup)
        };
        let bytes = read(MANIFEST, MAX_MANIFEST)?;
        let sha256 = files::sha256(&bytes);
        if read(CHECKSUM, 64)? != sha256.as_bytes() {
            return Err(RecoveryError::InvalidBackup);
        }
        #[derive(Deserialize)]
        struct Header {
            format: String,
        }
        let header: Header =
            serde_json::from_slice(&bytes).map_err(|_| RecoveryError::InvalidBackup)?;
        if header.format != FORMAT {
            return Err(RecoveryError::IncompatibleBackup);
        }
        let manifest: Self =
            serde_json::from_slice(&bytes).map_err(|_| RecoveryError::InvalidBackup)?;
        manifest.check().ok_or(RecoveryError::InvalidBackup)?;
        Ok((manifest, sha256))
    }

    /// Every path stays below `data` or `config`, and its parent is a directory
    /// of this list. A link can therefore never redirect a later write.
    fn check(&self) -> Option<()> {
        ServerSpaceId::parse(&self.space_id).ok()?;
        let valid = |condition: bool| condition.then_some(());
        valid(self.root().is_absolute() && self.created_at_ms >= 0)?;
        let mut directories: BTreeSet<&Path> = ROOTS.iter().map(Path::new).collect();
        let mut previous: Option<&Path> = None;
        let mut database = false;
        for entry in &self.entries {
            let path = entry.path.0.as_path();
            let normal: PathBuf = path
                .components()
                .filter(|part| matches!(part, Component::Normal(_)))
                .collect();
            // Compared as text: `Path` equality ignores `.` and extra slashes.
            valid(normal.as_os_str() == path.as_os_str())?;
            valid(previous.is_none_or(|previous| previous < path))?;
            valid(directories.contains(path.parent()?) && !is_excluded(path))?;
            let mode = match &entry.kind {
                Kind::Directory { mode } => {
                    directories.insert(path);
                    *mode
                }
                Kind::File { mode, .. } => {
                    database |= path == Path::new(DATABASE);
                    *mode
                }
                Kind::Link { .. } => 0,
            };
            valid(mode & !0o700 == 0)?;
            previous = Some(path);
        }
        valid(database)
    }
}
