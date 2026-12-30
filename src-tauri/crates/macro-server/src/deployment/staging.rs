//! Private files of the publications being received, below `staging/`, and the
//! copy of a version kept by the library of the space.
//!
//! `transfer.json` is replaced in one step after the bytes it describes are
//! durable. It is therefore the commit of a chunk: bytes past its cursor are
//! ignored and written again.
use super::{check, inspector::read_file, unavailable};
use crate::{
    connect::{canonical::sha256_hex, Check, Code},
    identity::check_private_directory,
    lock::is_private_file,
    store::SpaceStore,
};
use macro_engine::{inspection::MAX_ARCHIVE_BYTES, settings::MAX_SETTINGS_BYTES};
use ring::{
    digest::{Context, SHA256},
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs::{self, DirBuilder, File, OpenOptions, Permissions, TryLockError},
    io::{self, ErrorKind, Read, Seek, SeekFrom, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};

pub(super) const ARCHIVE: &str = "archive";
pub(super) const SETTINGS: &str = "settings";
const RECORD: &str = "transfer.json";
const TEMPORARY: &str = ".tmp-";
const PUBLICATION: &str = "publication-";
/// Archive then settings, named as in the Desktop library.
const VERSION_FILES: [&str; 2] = ["version.agsdl", "macro-settings.json"];

/// Everything known about a publication until it is purged.
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Record {
    pub created_at_ms: i64,
    pub source: Value,
    pub deployment_id: String,
    pub base_revision: Option<i64>,
    /// `transfer` of the contract.
    pub transfer: Value,
    pub prepared: Option<Prepared>,
    /// Copy that a confirmation started. Written here first, so that a purge
    /// always finds a copy that no version uses.
    pub artifact: Option<Artifact>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Prepared {
    pub configuration: Value,
    pub plan: Value,
    /// Name of the default that the plan resolved, when an agent uses it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Artifact {
    pub blueprint_id: String,
    pub artifact_id: String,
}

impl Record {
    pub fn id(&self) -> &str {
        self.transfer["publication_id"].as_str().unwrap_or_default()
    }

    pub fn state(&self) -> &str {
        self.transfer["state"].as_str().unwrap_or_default()
    }
}

pub(super) struct Staging {
    publications: PathBuf,
    library: PathBuf,
    uid: u32,
    /// A second service on the same space would not see the operations of this one.
    _lock: File,
}

impl Staging {
    pub fn open(store: &SpaceStore) -> Check<Self> {
        let context = store.space().context();
        let uid = context.uid();
        let publications = ensure_directory(context.root(), &["staging", "publications"], uid)?;
        let lock = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(publications.join(".lock"))
            .map_err(failed)?;
        check(
            is_private_file(&lock.metadata().map_err(failed)?, uid),
            "unavailable",
        )?;
        lock.try_lock().map_err(|error| match error {
            TryLockError::WouldBlock => unavailable(),
            TryLockError::Error(error) => failed(error),
        })?;
        Ok(Self {
            publications,
            library: context.root().join("data"),
            uid,
            _lock: lock,
        })
    }

    /// Only an identifier of the form created here names a directory.
    fn directory(&self, id: &str) -> Option<PathBuf> {
        let suffix = id.strip_prefix(PUBLICATION)?;
        let valid = suffix.len() == 32
            && suffix
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        valid.then(|| self.publications.join(id))
    }

    fn existing(&self, id: &str) -> Check<PathBuf> {
        let path = self.directory(id).ok_or(Code("not_found"))?;
        check_private_directory(&path, self.uid).map_err(|_| unavailable())?;
        Ok(path)
    }

    /// Path of a received file, to read only.
    pub fn file(&self, id: &str, part: &str) -> Check<PathBuf> {
        let path = self.existing(id)?.join(part);
        self.private(&path)?;
        Ok(path)
    }

    fn private(&self, path: &Path) -> Check {
        let metadata = path.symlink_metadata().map_err(failed)?;
        check(is_private_file(&metadata, self.uid), "unavailable")
    }

    /// Create a reception in one step, with two empty files.
    pub fn create(&self, record: &Record) -> Check {
        let destination = self.directory(record.id()).ok_or_else(unavailable)?;
        let stage = tempfile::Builder::new()
            .prefix(TEMPORARY)
            .permissions(Permissions::from_mode(0o700))
            .tempdir_in(&self.publications)
            .map_err(failed)?;
        for part in [ARCHIVE, SETTINGS] {
            create_file(&stage.path().join(part))
                .and_then(|file| file.sync_all())
                .map_err(failed)?;
        }
        write_record(stage.path(), record)?;
        fs::rename(stage.path(), &destination).map_err(failed)?;
        let _ = stage.keep();
        sync_directory(&self.publications).map_err(failed)
    }

    /// `None` when nothing is stored under this identifier.
    pub fn read(&self, id: &str) -> Check<Option<Record>> {
        let Some(directory) = self.directory(id) else {
            return Ok(None);
        };
        let path = directory.join(RECORD);
        match path.symlink_metadata() {
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            _ => self.existing(id)?,
        };
        self.private(&path)?;
        let bytes = fs::read(&path).map_err(failed)?;
        let record: Record = serde_json::from_slice(&bytes).map_err(|_| unavailable())?;
        check(record.id() == id, "unavailable")?;
        Ok(Some(record))
    }

    pub fn write(&self, record: &Record) -> Check {
        write_record(&self.existing(record.id())?, record)
    }

    /// Write bytes at the cursor. They do not count until the record is written.
    pub fn append(&self, id: &str, part: &str, offset: u64, bytes: &[u8]) -> Check {
        let path = self.file(id, part)?;
        let write = || {
            let mut file = OpenOptions::new()
                .write(true)
                .custom_flags(libc::O_NOFOLLOW)
                .open(&path)?;
            if file.metadata()?.len() < offset {
                return Err(ErrorKind::InvalidData.into());
            }
            // Drop what an interrupted attempt left past the cursor.
            file.set_len(offset)?;
            file.seek(SeekFrom::Start(offset))?;
            file.write_all(bytes)?;
            file.sync_all()
        };
        write().map_err(failed)
    }

    /// Digest of a whole received file.
    pub async fn digest(&self, id: &str, part: &str) -> Check<String> {
        let path = self.file(id, part)?;
        blocking(move || copy(&path, &mut io::sink())).await
    }

    /// Free everything but the record of a finished publication.
    pub fn drop_files(&self, id: &str) -> Check {
        for entry in fs::read_dir(self.existing(id)?).map_err(failed)? {
            let entry = entry.map_err(failed)?;
            if entry.file_type().map_err(failed)?.is_dir() {
                remove(fs::remove_dir_all(entry.path()))?;
            } else if entry.file_name() != RECORD {
                remove(fs::remove_file(entry.path()))?;
            }
        }
        Ok(())
    }

    /// Remove what an interrupted copy or write left in a reception.
    pub fn drop_temporary(&self, id: &str) -> Check {
        for entry in fs::read_dir(self.existing(id)?).map_err(failed)? {
            let entry = entry.map_err(failed)?;
            let name = entry.file_name();
            if !name.as_encoded_bytes().starts_with(TEMPORARY.as_bytes()) {
                continue;
            }
            if entry.file_type().map_err(failed)?.is_dir() {
                remove(fs::remove_dir_all(entry.path()))?;
            } else {
                remove(fs::remove_file(entry.path()))?;
            }
        }
        Ok(())
    }

    pub fn remove(&self, id: &str) -> Check {
        let path = self.directory(id).ok_or(Code("not_found"))?;
        remove(fs::remove_dir_all(path))?;
        sync_directory(&self.publications).map_err(failed)
    }

    /// Known publications. Creations that never finished are removed.
    pub fn list(&self) -> Check<Vec<String>> {
        let mut found = Vec::new();
        for entry in fs::read_dir(&self.publications).map_err(failed)? {
            let entry = entry.map_err(failed)?;
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if name.starts_with(TEMPORARY) {
                remove(fs::remove_dir_all(entry.path()))?;
            } else if self.directory(&name).is_some() {
                found.push(name);
            }
        }
        found.sort();
        Ok(found)
    }

    /// Copy the received pair to the library, after checking both digests again.
    /// The caller knows that no version uses this artifact yet.
    pub async fn publish(&self, id: &str, artifact: &Artifact, digests: [&str; 2]) -> Check {
        self.drop_temporary(id)?;
        let result = self.copy_version(id, artifact, digests).await;
        if result.is_err() {
            // The next attempt or purge tries again.
            let _ = self.drop_temporary(id);
        }
        result
    }

    async fn copy_version(&self, id: &str, artifact: &Artifact, digests: [&str; 2]) -> Check {
        // On the same filesystem as the library, and purged with the reception.
        // The name is new: an abandoned call may still be copying.
        let version = self.existing(id)?.join(random_id(TEMPORARY)?);
        let sources = [self.file(id, ARCHIVE)?, self.file(id, SETTINGS)?];
        let digests = digests.map(str::to_owned);
        let copied = version.clone();
        blocking(move || {
            DirBuilder::new().mode(0o700).create(&copied)?;
            for ((source, name), digest) in sources.iter().zip(VERSION_FILES).zip(&digests) {
                let mut file = create_file(&copied.join(name))?;
                if copy(source, &mut file)? != *digest {
                    return Err(ErrorKind::InvalidData.into());
                }
                file.sync_all()?;
            }
            sync_directory(&copied)
        })
        .await?;
        let bucket = ensure_directory(
            &self.library,
            &[
                "architect-library",
                "blueprints",
                &artifact.blueprint_id,
                "versions",
            ],
            self.uid,
        )?;
        self.discard(artifact)?;
        fs::rename(&version, bucket.join(&artifact.artifact_id)).map_err(failed)?;
        sync_directory(&bucket).map_err(failed)
    }

    fn version(&self, artifact: &Artifact) -> PathBuf {
        version_directory(&self.library, artifact)
    }

    /// Check that the kept copy of a version is present, private and intact.
    pub async fn verify(&self, artifact: &Artifact, digests: [&str; 2]) -> Check {
        for (path, digest) in kept_files(&self.version(artifact), self.uid)?
            .into_iter()
            .zip(digests)
        {
            let found = blocking(move || copy(&path, &mut io::sink())).await?;
            check(found == digest, "integrity_failed")?;
        }
        Ok(())
    }

    /// Remove a copy that no version uses.
    pub fn discard(&self, artifact: &Artifact) -> Check {
        remove(fs::remove_dir_all(self.version(artifact)))
    }
}

fn version_directory(library: &Path, artifact: &Artifact) -> PathBuf {
    library
        .join("architect-library/blueprints")
        .join(&artifact.blueprint_id)
        .join("versions")
        .join(&artifact.artifact_id)
}

/// Archive and settings of a kept version, both present and private.
fn kept_files(directory: &Path, uid: u32) -> Check<[PathBuf; 2]> {
    check_private_directory(directory, uid).map_err(|_| Code("integrity_failed"))?;
    let files = VERSION_FILES.map(|name| directory.join(name));
    for path in &files {
        match path.symlink_metadata() {
            Ok(metadata) => check(is_private_file(&metadata, uid), "integrity_failed")?,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return Err(Code("integrity_failed"))
            }
            Err(error) => return Err(failed(error)),
        }
    }
    Ok(files)
}

/// Archive and settings of a version kept by the library.
pub(super) struct KeptVersion {
    pub paths: [PathBuf; 2],
    /// Exactly the bytes whose digests were checked.
    pub contents: [Vec<u8>; 2],
}

/// Read a kept version without the lock of the receptions, which only protects
/// `staging/`. A version never changes once a revision refers to it.
pub(super) async fn read_kept(
    store: &SpaceStore,
    artifact: &Artifact,
    digests: [&str; 2],
) -> Check<KeptVersion> {
    let context = store.space().context();
    let directory = version_directory(&context.root().join("data"), artifact);
    let paths = kept_files(&directory, context.uid())?;
    let sources = paths.clone();
    let digests = digests.map(str::to_owned);
    let contents = tokio::task::spawn_blocking(move || {
        let limits = [MAX_ARCHIVE_BYTES, MAX_SETTINGS_BYTES];
        let mut contents = [Vec::new(), Vec::new()];
        for (i, source) in sources.iter().enumerate() {
            contents[i] = read_file(source, limits[i])?;
            check(sha256_hex(&contents[i]) == digests[i], "integrity_failed")?;
        }
        Ok::<_, Code>(contents)
    })
    .await
    .map_err(|_| unavailable())??;
    Ok(KeptVersion { paths, contents })
}

/// Opaque identifier with 128 random bits.
pub(super) fn random_id(prefix: &str) -> Check<String> {
    let bytes = random()?;
    Ok(bytes
        .iter()
        .fold(prefix.to_owned(), |id, byte| id + &format!("{byte:02x}")))
}

pub(super) fn publication_id() -> Check<String> {
    random_id(PUBLICATION)
}

/// UUID v4, as the library expects for its rows and directories.
pub(super) fn uuid() -> Check<String> {
    let mut bytes = random()?;
    bytes[6] = bytes[6] & 0x0f | 0x40;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    ))
}

fn random() -> Check<[u8; 16]> {
    let mut bytes = [0; 16];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| unavailable())?;
    Ok(bytes)
}

fn failed(error: io::Error) -> Code {
    match error.kind() {
        ErrorKind::StorageFull | ErrorKind::QuotaExceeded => Code("resource_limit"),
        ErrorKind::InvalidData => Code("integrity_failed"),
        _ => unavailable(),
    }
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> Check<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|_| unavailable())?
        .map_err(failed)
}

/// Copy a file and return the digest of what was read.
fn copy(source: &Path, target: &mut impl Write) -> io::Result<String> {
    let mut source = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(source)?;
    let mut context = Context::new(&SHA256);
    let mut buffer = vec![0; 128 * 1024];
    loop {
        let read = source.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        context.update(&buffer[..read]);
        target.write_all(&buffer[..read])?;
    }
    Ok(context
        .finish()
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

fn create_file(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
}

fn write_record(directory: &Path, record: &Record) -> Check {
    let bytes = serde_json::to_vec(record).map_err(|_| unavailable())?;
    let write = || {
        // Created with mode 0600.
        let mut file = tempfile::Builder::new()
            .prefix(TEMPORARY)
            .tempfile_in(directory)?;
        file.write_all(&bytes)?;
        file.as_file().sync_all()?;
        file.persist(directory.join(RECORD))
            .map_err(|error| error.error)?;
        sync_directory(directory)
    };
    write().map_err(failed)
}

/// Create the missing private directories below an existing one.
pub(super) fn ensure_directory(base: &Path, names: &[&str], uid: u32) -> Check<PathBuf> {
    let mut path = base.to_owned();
    for name in names {
        let parent = path.clone();
        path.push(name);
        match DirBuilder::new().mode(0o700).create(&path) {
            Ok(()) => sync_directory(&parent).map_err(failed)?,
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(error) => return Err(failed(error)),
        }
        check_private_directory(&path, uid).map_err(|_| unavailable())?;
    }
    Ok(path)
}

fn sync_directory(path: &Path) -> io::Result<()> {
    File::open(path)?.sync_all()
}

fn remove_io(result: io::Result<()>) -> io::Result<()> {
    match result {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn remove(result: io::Result<()>) -> Check {
    remove_io(result).map_err(failed)
}
