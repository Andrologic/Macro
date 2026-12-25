//! Encrypted files of a space. Each value is sealed with AES-256-GCM and bound
//! to its space, class, identifier and generation. SQLite decides which
//! generation is in use, see `connections`.
use crate::{
    error::SpaceError,
    identity::{check_private_directory, ServerSpaceId, SpaceContext},
    lock::{is_private_file, LockedSpace},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ring::{
    aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN},
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{DirBuilder, File, OpenOptions},
    io::{ErrorKind, Read, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};
use zeroize::Zeroizing;

const FORMAT: &str = "macro-space-vault/1";
const KEY_FILE: &str = "space-kek";
const KEY_LEN: usize = 32;
const DIRECTORIES: [&str; 2] = ["vault", "connect"];
const TEMPORARY_PREFIX: &str = ".macro-vault-";
/// Largest value, well above a provider token or a private key.
pub(crate) const MAX_VALUE: usize = 64 * 1024;
const MAX_FILE: u64 = 16 * 1024 * 1024;

/// Key of one space, created by the host and delivered by systemd.
pub struct SpaceKey(LessSafeKey);

impl SpaceKey {
    /// Read `space-kek` from the credentials directory of the unit.
    pub fn from_credentials(directory: &Path) -> Result<Self, SpaceError> {
        let read = || {
            let file = OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .open(directory.join(KEY_FILE))
                .ok()?;
            let metadata = file.metadata().ok()?;
            if !metadata.is_file() || metadata.len() != KEY_LEN as u64 {
                return None;
            }
            // One spare byte, so that a longer file is noticed.
            let mut bytes = Zeroizing::new(Vec::with_capacity(KEY_LEN + 1));
            file.take(KEY_LEN as u64 + 1).read_to_end(&mut bytes).ok()?;
            Self::from_bytes(&bytes)
        };
        read().ok_or(SpaceError::VaultUnavailable)
    }

    fn from_bytes(bytes: &[u8]) -> Option<Self> {
        let key = UnboundKey::new(&AES_256_GCM, bytes).ok()?;
        Some(Self(LessSafeKey::new(key)))
    }
}

/// Decrypted value, erased when dropped. It has neither `Debug` nor
/// serialization, so it cannot reach a log or a message by accident.
pub struct SecretValue(Zeroizing<Vec<u8>>);

impl SecretValue {
    /// Part of a stored value that an adapter presents alone.
    pub(crate) fn from_adapter(value: &[u8]) -> Self {
        Self(Zeroizing::new(value.to_vec()))
    }

    /// Give the value to the adapter that is allowed to use it.
    pub fn expose(&self) -> &[u8] {
        &self.0
    }
}

/// Each class has its own file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Class {
    Model,
    Mcp,
    Connect,
}

impl Class {
    pub(crate) const ALL: [Self; 3] = [Self::Model, Self::Mcp, Self::Connect];

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Model => "model",
            Self::Mcp => "mcp",
            Self::Connect => "connect",
        }
    }

    fn file(self) -> (&'static str, &'static str) {
        match self {
            Self::Model => ("vault", "model.json"),
            Self::Mcp => ("vault", "mcp.json"),
            Self::Connect => ("connect", "identity.json"),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Document {
    format: String,
    space_id: String,
    class: String,
    entries: BTreeMap<String, Sealed>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Sealed {
    nonce: String,
    ciphertext: String,
}

/// Identifier and generation of an entry.
type EntryId = (String, i64);
type Entries = BTreeMap<EntryId, Sealed>;

fn check_directories(root: &Path, uid: u32) -> Result<(), SpaceError> {
    for name in DIRECTORIES {
        let path = root.join(name);
        // A restored space has neither directory yet.
        let missing = path
            .symlink_metadata()
            .is_err_and(|error| error.kind() == ErrorKind::NotFound);
        if !missing {
            check_private_directory(&path, uid)?;
        }
    }
    Ok(())
}

fn additional_data(
    space_id: &ServerSpaceId,
    class: Class,
    (id, generation): &EntryId,
) -> Aad<Vec<u8>> {
    let fields = (FORMAT, space_id.as_str(), class.as_str(), id, generation);
    Aad::from(serde_json::to_vec(&fields).expect("strings and numbers always serialize"))
}

fn unseal_entry(
    key: &SpaceKey,
    space_id: &ServerSpaceId,
    class: Class,
    id: &EntryId,
    sealed: &Sealed,
) -> Result<SecretValue, SpaceError> {
    let unseal = || {
        let nonce = URL_SAFE_NO_PAD.decode(&sealed.nonce).ok()?;
        let nonce = Nonce::try_assume_unique_for_key(&nonce).ok()?;
        let mut buffer = Zeroizing::new(URL_SAFE_NO_PAD.decode(&sealed.ciphertext).ok()?);
        let length = key
            .0
            .open_in_place(nonce, additional_data(space_id, class, id), &mut buffer)
            .ok()?
            .len();
        buffer.truncate(length);
        Some(SecretValue(buffer))
    };
    unseal().ok_or(SpaceError::VaultUnavailable)
}

fn load_entries(
    root: &Path,
    uid: u32,
    space_id: &ServerSpaceId,
    class: Class,
) -> Result<Entries, SpaceError> {
    let (directory, name) = class.file();
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(root.join(directory).join(name));
    let file = match file {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Entries::new()),
        Err(_) => return Err(SpaceError::VaultUnavailable),
    };
    let read = || {
        let metadata = file.metadata().ok()?;
        if !is_private_file(&metadata, uid) || metadata.len() > MAX_FILE {
            return None;
        }
        let mut bytes = Vec::new();
        file.take(MAX_FILE).read_to_end(&mut bytes).ok()?;
        let document: Document = serde_json::from_slice(&bytes).ok()?;
        if document.format != FORMAT
            || document.space_id != space_id.as_str()
            || document.class != class.as_str()
        {
            return None;
        }
        document
            .entries
            .into_iter()
            .map(|(id, sealed)| Some((parse_entry_id(&id)?, sealed)))
            .collect()
    };
    read().ok_or(SpaceError::VaultUnavailable)
}

/// A diagnostic can check presence and authentication, never extract values
/// or change the vault. The files are read once, without the service lock.
pub struct VaultInventory {
    space_id: ServerSpaceId,
    entries: Vec<(Class, EntryId, Sealed)>,
}

impl VaultInventory {
    pub fn read(context: &SpaceContext) -> Result<Self, SpaceError> {
        check_directories(context.root(), context.uid())?;
        let mut entries = Vec::new();
        for class in Class::ALL {
            let found = load_entries(context.root(), context.uid(), context.space_id(), class)?;
            entries.extend(found.into_iter().map(|(id, sealed)| (class, id, sealed)));
        }
        Ok(Self {
            space_id: context.space_id().clone(),
            entries,
        })
    }

    pub fn count(&self) -> usize {
        self.entries.len()
    }

    pub fn has_instance_key(&self) -> bool {
        self.entries
            .iter()
            .any(|(class, (id, _), _)| *class == Class::Connect && id == "instance-key")
    }

    pub fn has_model(&self, connection: &str, generation: i64) -> bool {
        self.entries.iter().any(|(class, (id, current), _)| {
            *class == Class::Model && id == connection && *current == generation
        })
    }

    pub fn verify(&self, key: &SpaceKey) -> Result<(), SpaceError> {
        for (class, id, sealed) in &self.entries {
            unseal_entry(key, &self.space_id, *class, id, sealed)?;
        }
        Ok(())
    }
}

pub(crate) struct Vault {
    key: SpaceKey,
    random: SystemRandom,
    space_id: ServerSpaceId,
    root: PathBuf,
    uid: u32,
    /// Classes whose visible file may not be on the disk, by position in
    /// `Class::ALL`. A previous process may have stopped before the sync.
    unsynced: [AtomicBool; 3],
}

impl Vault {
    /// Check the directories and decrypt every entry once, without writing. A
    /// wrong key or a damaged file is reported here.
    pub(crate) fn open(space: &LockedSpace, key: SpaceKey) -> Result<Self, SpaceError> {
        let context = space.context();
        let vault = Self {
            key,
            random: SystemRandom::new(),
            space_id: context.space_id().clone(),
            root: context.root().to_owned(),
            uid: context.uid(),
            unsynced: [true, true, true].map(AtomicBool::new),
        };
        check_directories(&vault.root, vault.uid)?;
        for class in Class::ALL {
            for (id, sealed) in vault.load(class)? {
                vault.unseal(class, &id, &sealed)?;
            }
        }
        Ok(vault)
    }

    /// Create the missing directories and remove what a stopped replacement left.
    /// Call it once the database is known to belong to this space.
    pub(crate) fn prepare(&self) -> Result<(), SpaceError> {
        DIRECTORIES
            .into_iter()
            .try_for_each(|name| self.prepare_directory(name))?;
        // A directory may be visible since a start that stopped before this step.
        File::open(&self.root)
            .and_then(|root| root.sync_all())
            .map_err(|_| SpaceError::VaultUnavailable)
    }

    pub(crate) fn is_empty(&self) -> Result<bool, SpaceError> {
        for class in Class::ALL {
            if !self.load(class)?.is_empty() {
                return Ok(false);
            }
        }
        Ok(true)
    }

    pub(crate) fn ids(&self, class: Class) -> Result<Vec<EntryId>, SpaceError> {
        Ok(self.load(class)?.into_keys().collect())
    }

    pub(crate) fn get(
        &self,
        class: Class,
        id: &str,
        generation: i64,
    ) -> Result<Option<SecretValue>, SpaceError> {
        let id = (id.to_owned(), generation);
        self.load(class)?
            .get(&id)
            .map(|sealed| self.unseal(class, &id, sealed))
            .transpose()
    }

    /// Make sure that a power loss cannot undo what `get` returns.
    ///
    /// After a failed sync, another sync may report success without having
    /// written anything. The visible content is therefore written again.
    pub(crate) fn make_durable(&self, class: Class) -> Result<(), SpaceError> {
        if !self.unsynced[class as usize].load(Ordering::Relaxed) {
            return Ok(());
        }
        let entries = self.load(class)?;
        self.save(class, entries)
    }

    /// Add one entry and remove those that `keep` refuses, in one replacement.
    pub(crate) fn put(
        &self,
        class: Class,
        id: &str,
        generation: i64,
        value: &[u8],
        keep: impl Fn(&str, i64) -> bool,
    ) -> Result<(), SpaceError> {
        let id = (id.to_owned(), generation);
        let sealed = self.seal(class, &id, value)?;
        let mut entries = self.load(class)?;
        entries.retain(|(id, generation), _| keep(id, *generation));
        entries.insert(id, sealed);
        self.save(class, entries)
    }

    /// Remove the entries that `keep` refuses. The file is left alone if there
    /// is none.
    pub(crate) fn retain(
        &self,
        class: Class,
        keep: impl Fn(&str, i64) -> bool,
    ) -> Result<(), SpaceError> {
        let mut entries = self.load(class)?;
        let before = entries.len();
        entries.retain(|(id, generation), _| keep(id, *generation));
        if entries.len() == before {
            return Ok(());
        }
        self.save(class, entries)
    }

    fn seal(&self, class: Class, id: &EntryId, value: &[u8]) -> Result<Sealed, SpaceError> {
        let mut nonce = [0; NONCE_LEN];
        self.random
            .fill(&mut nonce)
            .map_err(|_| SpaceError::VaultUnavailable)?;
        // Encrypted in place: the buffer never keeps a copy of the value.
        let mut buffer = Zeroizing::new(Vec::with_capacity(value.len() + AES_256_GCM.tag_len()));
        buffer.extend_from_slice(value);
        self.key
            .0
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce),
                additional_data(&self.space_id, class, id),
                &mut *buffer,
            )
            .map_err(|_| SpaceError::VaultUnavailable)?;
        Ok(Sealed {
            nonce: URL_SAFE_NO_PAD.encode(nonce),
            ciphertext: URL_SAFE_NO_PAD.encode(&*buffer),
        })
    }

    fn unseal(
        &self,
        class: Class,
        id: &EntryId,
        sealed: &Sealed,
    ) -> Result<SecretValue, SpaceError> {
        unseal_entry(&self.key, &self.space_id, class, id, sealed)
    }

    /// A missing file is an empty vault: a restored space has none.
    fn load(&self, class: Class) -> Result<Entries, SpaceError> {
        load_entries(&self.root, self.uid, &self.space_id, class)
    }

    /// Replace the file atomically and wait until the disk has it.
    fn save(&self, class: Class, entries: Entries) -> Result<(), SpaceError> {
        let unsynced = &self.unsynced[class as usize];
        let (directory, name) = class.file();
        let directory = self.root.join(directory);
        let document = Document {
            format: FORMAT.into(),
            space_id: self.space_id.as_str().into(),
            class: class.as_str().into(),
            entries: entries
                .into_iter()
                .map(|((id, generation), sealed)| (format!("{id}@{generation}"), sealed))
                .collect(),
        };
        let save = || -> std::io::Result<()> {
            let bytes = serde_json::to_vec(&document)?;
            if bytes.len() as u64 > MAX_FILE {
                return Err(ErrorKind::FileTooLarge.into());
            }
            // Created with mode 0600.
            let mut file = tempfile::Builder::new()
                .prefix(TEMPORARY_PREFIX)
                .tempfile_in(&directory)?;
            file.write_all(&bytes)?;
            file.as_file().sync_all()?;
            // Until the directory is synchronized, the new name is only visible.
            unsynced.store(true, Ordering::Relaxed);
            file.persist(directory.join(name))?;
            File::open(&directory)?.sync_all()?;
            unsynced.store(false, Ordering::Relaxed);
            Ok(())
        };
        save().map_err(|_| SpaceError::VaultUnavailable)
    }

    /// Restoring a space leaves these directories out, so they are created here
    /// if needed. A stopped replacement may have left a temporary file.
    fn prepare_directory(&self, name: &str) -> Result<(), SpaceError> {
        let path = self.root.join(name);
        match DirBuilder::new().mode(0o700).create(&path) {
            Err(error) if error.kind() != ErrorKind::AlreadyExists => {
                return Err(SpaceError::VaultUnavailable)
            }
            _ => {}
        }
        check_private_directory(&path, self.uid)?;
        let clean = || -> std::io::Result<()> {
            for entry in path.read_dir()? {
                let entry = entry?;
                if entry
                    .file_name()
                    .as_encoded_bytes()
                    .starts_with(TEMPORARY_PREFIX.as_bytes())
                {
                    std::fs::remove_file(entry.path())?;
                }
            }
            Ok(())
        };
        clean().map_err(|_| SpaceError::VaultUnavailable)
    }
}

/// Accept only the form written by `save`, so that no two keys are equivalent.
fn parse_entry_id(text: &str) -> Option<EntryId> {
    let (id, generation) = text.rsplit_once('@')?;
    let number: i64 = generation.parse().ok()?;
    (number > 0 && number.to_string() == generation).then(|| (id.to_owned(), number))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{identity::*, support::*};
    use std::fs;

    const VALUE: &[u8] = b"synthetic-secret";

    fn key(byte: u8) -> SpaceKey {
        SpaceKey::from_bytes(&[byte; KEY_LEN]).unwrap()
    }

    fn locked(id: &str, root: &Path) -> LockedSpace {
        SpaceContext::open(
            ServerSpaceId::parse(id).unwrap(),
            root.to_owned(),
            effective_uid(),
        )
        .unwrap()
        .lock()
        .unwrap()
    }

    fn open(id: &str, root: &Path, byte: u8) -> Result<Vault, SpaceError> {
        let vault = Vault::open(&locked(id, root), key(byte))?;
        vault.prepare()?;
        Ok(vault)
    }

    fn is_unavailable<T>(result: Result<T, SpaceError>) -> bool {
        matches!(result, Err(SpaceError::VaultUnavailable))
    }

    fn all(_: &str, _: i64) -> bool {
        true
    }

    #[test]
    fn values_survive_reopening_and_are_not_stored_in_clear() {
        let spaces = Spaces::new();
        let a = spaces.create(A);
        let vault = open(A, &a, 1).unwrap();
        assert!(vault.is_empty().unwrap());
        vault.put(Class::Mcp, "conn", 1, VALUE, all).unwrap();
        vault.put(Class::Mcp, "conn", 2, VALUE, all).unwrap();

        let vault = open(A, &a, 1).unwrap();
        for generation in [1, 2] {
            let value = vault.get(Class::Mcp, "conn", generation).unwrap().unwrap();
            assert_eq!(value.expose(), VALUE);
        }
        assert!(vault.get(Class::Mcp, "conn", 3).unwrap().is_none());
        assert!(vault.get(Class::Model, "conn", 1).unwrap().is_none());

        let path = a.join("vault/mcp.json");
        assert!(is_private_file(
            &fs::metadata(&path).unwrap(),
            effective_uid()
        ));
        let text = fs::read_to_string(path).unwrap();
        assert!(!text.contains("synthetic-secret"));
        assert!(!text.contains(&URL_SAFE_NO_PAD.encode(VALUE)));
        // The same value never gives the same bytes twice.
        let document: Document = serde_json::from_str(&text).unwrap();
        let (first, second) = (&document.entries["conn@1"], &document.entries["conn@2"]);
        assert!(first.nonce != second.nonce && first.ciphertext != second.ciphertext);
    }

    #[test]
    fn an_entry_moved_elsewhere_cannot_be_read() {
        let spaces = Spaces::new();
        let (a, b) = (spaces.create(A), spaces.create(B));
        // The same key everywhere: only the bound identity protects the entry.
        let vault = open(A, &a, 1).unwrap();
        vault.put(Class::Mcp, "conn", 1, VALUE, all).unwrap();
        let text = fs::read_to_string(a.join("vault/mcp.json")).unwrap();
        for (id, root, file, from, to) in [
            (B, &b, "mcp.json", A, B),
            (B, &b, "mcp.json", "", ""),
            (A, &a, "model.json", "\"mcp\"", "\"model\""),
            (A, &a, "model.json", "", ""),
            (A, &a, "mcp.json", "conn@1", "conn@2"),
            (A, &a, "mcp.json", "conn@1", "other@1"),
        ] {
            drop(open(id, root, 1).unwrap());
            let path = root.join("vault").join(file);
            let original = fs::read(&path).ok();
            fs::write(&path, text.replace(from, to)).unwrap();
            set_mode(&path, 0o600);
            assert!(is_unavailable(open(id, root, 1)), "{file} {from} {to}");
            match original {
                Some(original) => fs::write(&path, original).unwrap(),
                None => fs::remove_file(&path).unwrap(),
            }
        }
        assert!(open(A, &a, 1).is_ok());
    }

    #[test]
    fn a_wrong_key_or_a_damaged_file_never_replaces_the_vault() {
        let spaces = Spaces::new();
        let a = spaces.create(A);
        let vault = open(A, &a, 1).unwrap();
        vault.put(Class::Model, "conn", 1, VALUE, all).unwrap();
        let path = a.join("vault/model.json");
        let original = fs::read(&path).unwrap();
        assert!(is_unavailable(open(A, &a, 2)));
        assert_eq!(fs::read(&path).unwrap(), original);

        let text = String::from_utf8(original.clone()).unwrap();
        for damaged in [
            String::new(),
            text[..text.len() / 2].to_owned(),
            text.replace("conn@1", "conn@01"),
            text.replace("conn@1", "conn"),
            text.replace("vault/1", "vault/2"),
            text.replacen('{', "{\"extra\":1,", 1),
        ] {
            fs::write(&path, &damaged).unwrap();
            assert!(is_unavailable(open(A, &a, 1)), "{damaged}");
            assert!(is_unavailable(vault.put(
                Class::Model,
                "conn",
                2,
                VALUE,
                all
            )));
            assert_eq!(fs::read_to_string(&path).unwrap(), damaged);
        }
        fs::write(&path, &original).unwrap();
        set_mode(&path, 0o640);
        assert!(is_unavailable(open(A, &a, 1)));
        set_mode(&path, 0o600);
        assert!(open(A, &a, 1).is_ok());
    }

    #[test]
    fn an_interrupted_replacement_leaves_no_file_behind() {
        let spaces = Spaces::new();
        let a = spaces.create(A);
        open(A, &a, 1).unwrap();
        let leftover = a.join("vault").join(format!("{TEMPORARY_PREFIX}x"));
        fs::write(&leftover, "partial").unwrap();
        open(A, &a, 1).unwrap();
        assert!(!leftover.exists());
    }

    #[test]
    fn the_key_must_be_exactly_256_bits() {
        let spaces = Spaces::new();
        let directory = spaces.path();
        let path = directory.join(KEY_FILE);
        assert!(is_unavailable(SpaceKey::from_credentials(directory)));
        for length in [0, 31, 33, 64] {
            fs::write(&path, vec![1; length]).unwrap();
            assert!(is_unavailable(SpaceKey::from_credentials(directory)));
        }
        fs::write(&path, [1; KEY_LEN]).unwrap();
        assert!(SpaceKey::from_credentials(directory).is_ok());
    }
}
