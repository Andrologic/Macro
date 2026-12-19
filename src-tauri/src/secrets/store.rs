mod policy_file;

use fs2::FileExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tracing::warn;

const SECRET_FILE_NAME: &str = "provider-secrets.json";
const SECRET_FILE_VERSION: u8 = 2;
const SECRET_MIGRATION_FILE_NAME: &str = "provider-secrets.migration-pending.json";
const SECRET_LOCK_FILE_NAME: &str = "provider-secrets.lock";

static SECRET_STORE_PATH: LazyLock<Mutex<Option<PathBuf>>> = LazyLock::new(|| Mutex::new(None));
static STORE_MUTEX: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

#[cfg(test)]
static FAIL_MIGRATION_AFTER_REPLACE: LazyLock<Mutex<Option<PathBuf>>> =
    LazyLock::new(|| Mutex::new(None));

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SecretMigrationJournal {
    from_version: u8,
    source_sha256: String,
    target_sha256: String,
    backup_file: String,
}

#[derive(Debug, thiserror::Error)]
pub enum SecretError {
    #[error("Secret store has not been initialized.")]
    StoreUnavailable,
    #[error("Secret policy is unavailable; explicit recovery is required.")]
    PolicyUnavailable,
    #[error("This secret identifier is reserved.")]
    ReservedIdentifier,
    #[error("Secret storage error: {0}")]
    Io(#[from] std::io::Error),
    #[error("Secret serialization error: {0}")]
    Serde(#[from] serde_json::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ChatGptSecret {
    pub access_token: String,
    pub refresh_token: String,
    pub access_token_expires_at: Option<String>,
    pub account_id: Option<String>,
    pub auth_source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct LegacyChatGptSecret {
    pub(super) access_token: String,
    pub(super) refresh_token: String,
    pub(super) id_token: String,
    pub(super) account_id: Option<String>,
    pub(super) client_id: Option<String>,
    pub(super) last_refresh: Option<String>,
    pub(super) source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct SecretEnvelope<T> {
    pub(super) version: u8,
    pub(super) kind: String,
    pub(super) payload: T,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct ProviderSecretsFile {
    pub(super) version: u8,
    #[serde(
        default,
        rename = "policyEpoch",
        skip_serializing_if = "Option::is_none"
    )]
    pub(super) policy_epoch: Option<uuid::Uuid>,
    #[serde(skip)]
    raw_chatgpt_sessions: BTreeMap<String, serde_json::Value>,
    #[serde(skip)]
    pub(super) api_keys: BTreeMap<String, String>,
    #[serde(default)]
    pub(super) namespaces: SecretNamespaces,
    #[serde(default)]
    pub(super) chatgpt_sessions: BTreeMap<String, ChatGptSecret>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct SecretNamespaces {
    #[serde(
        default,
        rename = "archiveMcp",
        skip_serializing_if = "BTreeMap::is_empty"
    )]
    pub(super) archive_mcp: BTreeMap<String, String>,
    #[serde(default)]
    providers: BTreeMap<String, String>,
    #[serde(default)]
    speech: BTreeMap<String, String>,
    #[serde(default)]
    mcp: BTreeMap<String, String>,
    // Web search was removed; older vaults may still hold its keys, which
    // the unused-secret cleanup lists for deletion.
    #[serde(default, rename = "webSearch")]
    web_search: BTreeMap<String, String>,
    #[serde(default)]
    system: BTreeMap<String, String>,
}

#[derive(Debug, Deserialize)]
struct RawProviderSecretsFile {
    #[serde(default, rename = "version")]
    _version: u8,
    #[serde(default, rename = "policyEpoch")]
    policy_epoch: Option<uuid::Uuid>,
    #[serde(default)]
    api_keys: BTreeMap<String, String>,
    #[serde(default)]
    namespaces: SecretNamespaces,
    #[serde(default)]
    chatgpt_sessions: BTreeMap<String, serde_json::Value>,
}

impl Default for ProviderSecretsFile {
    fn default() -> Self {
        Self {
            version: SECRET_FILE_VERSION,
            policy_epoch: None,
            raw_chatgpt_sessions: BTreeMap::new(),
            api_keys: BTreeMap::new(),
            namespaces: SecretNamespaces::default(),
            chatgpt_sessions: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone)]
pub(super) struct LocalSecretStore {
    path: PathBuf,
    #[cfg(test)]
    test_mutex: Option<std::sync::Arc<Mutex<()>>>,
}

impl LocalSecretStore {
    pub(super) fn new(path: PathBuf) -> Self {
        Self {
            path,
            #[cfg(test)]
            test_mutex: None,
        }
    }

    pub(super) fn read_file(&self) -> Result<ProviderSecretsFile, SecretError> {
        match std::fs::read_to_string(&self.path) {
            Ok(contents) => {
                if contents.trim().is_empty() {
                    return Ok(ProviderSecretsFile::default());
                }
                match parse_provider_secrets_file(&contents) {
                    Ok(data) => Ok(data),
                    Err(error) => {
                        self.quarantine_corrupt_file(&error)?;
                        let data = ProviderSecretsFile::default();
                        self.write_file(&data)?;
                        Ok(data)
                    }
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                Ok(ProviderSecretsFile::default())
            }
            Err(error) => Err(error.into()),
        }
    }

    pub(super) fn write_file(&self, data: &ProviderSecretsFile) -> Result<(), SecretError> {
        let serialized = serialize_provider_secrets(data)?;
        let failure = injected_write_failure(&self.path);
        if failure == Some(WriteFailure::BeforeReplace) {
            return Err(
                std::io::Error::other("injected secret write failure before replacement").into(),
            );
        }
        write_private_file_atomically(&self.path, &serialized, || match failure {
            Some(WriteFailure::AfterReplace) => Err(std::io::Error::other(
                "injected secret write failure after replacement",
            )),
            _ => Ok(()),
        })?;
        Ok(())
    }

    pub(super) fn update_file(
        &self,
        update: impl FnOnce(&mut ProviderSecretsFile),
    ) -> Result<(), SecretError> {
        let mut data = self.read_file()?;
        update(&mut data);
        self.write_file(&data)
    }

    fn quarantine_corrupt_file(&self, error: &serde_json::Error) -> Result<(), SecretError> {
        let quarantined_path = self.path.with_file_name(format!(
            "{}.corrupt-{}-{}",
            SECRET_FILE_NAME,
            unix_timestamp_millis(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::rename(&self.path, &quarantined_path)?;
        #[cfg(test)]
        repair_checkpoint(&self.path, "quarantine-rename")?;
        #[cfg(test)]
        repair_checkpoint(&self.path, "quarantine-sync-error")?;
        sync_parent_directory(&self.path)?;
        #[cfg(test)]
        repair_checkpoint(&self.path, "quarantine-synced")?;
        warn!(
            path = %self.path.display(),
            quarantined_path = %quarantined_path.display(),
            error = %error,
            "quarantined corrupt provider secret store"
        );
        Ok(())
    }

    fn backup_before_version_change(
        &self,
        from_version: u8,
        source: &[u8],
    ) -> Result<PathBuf, SecretError> {
        let backup = self
            .path
            .with_file_name(format!("{SECRET_FILE_NAME}.v{from_version}.bak"));
        if backup.exists() {
            let existing = std::fs::read(&backup)?;
            if secret_digest(&existing) != secret_digest(source) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "existing secret migration backup does not match the migration source",
                )
                .into());
            }
        } else {
            write_private_file_atomically(&backup, source, || Ok(()))?;
        }
        Ok(backup)
    }

    fn migration_journal_path(&self) -> PathBuf {
        self.path.with_file_name(SECRET_MIGRATION_FILE_NAME)
    }

    fn remove_migration_journal(&self) -> Result<(), SecretError> {
        let journal_path = self.migration_journal_path();
        if journal_path.exists() {
            std::fs::remove_file(&journal_path)?;
            sync_parent_directory(&journal_path)?;
        }
        Ok(())
    }

    fn quarantine_migration_journal(&self) -> Result<PathBuf, SecretError> {
        let journal_path = self.migration_journal_path();
        let quarantined_path = journal_path.with_file_name(format!(
            "{SECRET_MIGRATION_FILE_NAME}.conflict-{}-{}",
            unix_timestamp_millis(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::rename(&journal_path, &quarantined_path)?;
        sync_parent_directory(&journal_path)?;
        warn!(
            canonical_path = %self.path.display(),
            journal_path = %journal_path.display(),
            quarantined_path = %quarantined_path.display(),
            "quarantined a secret migration journal after the canonical store diverged"
        );
        Ok(quarantined_path)
    }

    fn recover_pending_migration(&self) -> Result<(), SecretError> {
        let journal_path = self.migration_journal_path();
        if !journal_path.exists() {
            return Ok(());
        }
        let journal =
            serde_json::from_slice::<SecretMigrationJournal>(&std::fs::read(&journal_path)?)?;
        let canonical = std::fs::read(&self.path).unwrap_or_default();
        let canonical_digest = secret_digest(&canonical);

        if canonical_digest == journal.target_sha256 {
            set_private_file_permissions(&self.path)?;
            sync_parent_directory(&self.path)?;
            self.remove_migration_journal()?;
            return Ok(());
        }

        let parent = self.path.parent().ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "secret migration path has no parent directory",
            )
        })?;
        let backup_path = parent.join(&journal.backup_file);
        let backup = std::fs::read(&backup_path)?;
        if secret_digest(&backup) != journal.source_sha256 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "secret migration backup does not match its durable journal",
            )
            .into());
        }
        if canonical_digest == journal.source_sha256 {
            self.remove_migration_journal()?;
        } else {
            self.quarantine_migration_journal()?;
        }
        Ok(())
    }

    fn migrate_versioned_file(&self, data: &ProviderSecretsFile) -> Result<(), SecretError> {
        let source = std::fs::read(&self.path)?;
        let target = serialize_provider_secrets(data)?;
        let backup = self.backup_before_version_change(data.version, &source)?;
        let backup_file = backup
            .file_name()
            .and_then(|value| value.to_str())
            .ok_or_else(|| {
                std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "secret migration backup name is invalid",
                )
            })?
            .to_string();
        let journal = SecretMigrationJournal {
            from_version: data.version,
            source_sha256: secret_digest(&source),
            target_sha256: secret_digest(&target),
            backup_file,
        };
        let journal_bytes = serde_json::to_vec_pretty(&journal)?;
        write_private_file_atomically(&self.migration_journal_path(), &journal_bytes, || Ok(()))?;
        #[cfg(test)]
        repair_checkpoint(&self.path, "migration-journal")?;
        write_private_file_atomically(&self.path, &target, || {
            fail_migration_after_replace(&self.path)
        })?;
        self.remove_migration_journal()?;
        Ok(())
    }
}

fn lock_store_file(store: &LocalSecretStore) -> Result<std::fs::File, SecretError> {
    let parent = store.path.parent().ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "secret store path has no parent directory",
        )
    })?;
    std::fs::create_dir_all(parent)?;
    let lock_path = parent.join(SECRET_LOCK_FILE_NAME);
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .open(&lock_path)?;
    set_private_file_permissions(&lock_path)?;
    file.lock_exclusive()?;
    Ok(file)
}

#[cfg(test)]
pub(super) fn with_test_store_file_lock<T>(
    store: &LocalSecretStore,
    operation: impl FnOnce(&LocalSecretStore) -> Result<T, SecretError>,
) -> Result<T, SecretError> {
    let file = lock_store_file(store)?;
    let result = operation(store);
    let unlock_result = FileExt::unlock(&file);
    result.and_then(|value| unlock_result.map(|()| value).map_err(SecretError::from))
}

fn serialize_provider_secrets(data: &ProviderSecretsFile) -> Result<Vec<u8>, SecretError> {
    let mut persisted = data.clone();
    persisted.version = SECRET_FILE_VERSION;
    let mut namespaces = SecretNamespaces::from_flat(&persisted.api_keys);
    namespaces.archive_mcp = std::mem::take(&mut persisted.namespaces.archive_mcp);
    persisted.namespaces = namespaces;
    let mut value = serde_json::to_value(&persisted)?;
    // Retain recognized legacy credentials, including id_token, until that
    // specific session is replaced or removed by its ordinary writer.
    for (id, raw) in &data.raw_chatgpt_sessions {
        if data
            .chatgpt_sessions
            .get(id)
            .is_some_and(|current| parse_chatgpt_secret_value(raw).as_ref() == Some(current))
        {
            value["chatgpt_sessions"][id] = raw.clone();
        }
    }
    Ok(serde_json::to_vec_pretty(&value)?)
}

fn secret_digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn write_private_file_atomically(
    path: &Path,
    contents: &[u8],
    after_replace: impl FnOnce() -> Result<(), std::io::Error>,
) -> Result<(), std::io::Error> {
    let parent = path.parent().ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "secret file path has no parent directory",
        )
    })?;
    std::fs::create_dir_all(parent)?;
    let file_name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or(SECRET_FILE_NAME);
    let temporary = parent.join(format!(
        ".{file_name}.tmp-{}",
        uuid::Uuid::new_v4().simple()
    ));
    let result = (|| {
        write_private_file(&temporary, contents)?;
        set_private_file_permissions(&temporary)?;
        replace_file(&temporary, path)?;
        after_replace()?;
        #[cfg(test)]
        repair_checkpoint(path, "canonical-replaced")?;
        set_private_file_permissions(path)?;
        sync_parent_directory(path)
    })();
    if temporary.exists() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

// Armed only by the synthetic crash test child, never by production settings.
#[cfg(test)]
static REPAIR_CHECKPOINT: LazyLock<Mutex<Option<(PathBuf, String)>>> =
    LazyLock::new(|| Mutex::new(None));

#[cfg(test)]
fn repair_checkpoint(path: &Path, point: &str) -> Result<(), std::io::Error> {
    let mut hook = REPAIR_CHECKPOINT.lock().unwrap();
    if hook
        .as_ref()
        .is_some_and(|(target, selected)| target == path && selected == point)
    {
        hook.take();
        if point == "quarantine-sync-error" {
            return Err(std::io::Error::other(
                "synthetic parent synchronization failure",
            ));
        }
        std::process::exit(73);
    }
    Ok(())
}

/// Where an injected test failure interrupts a write of the secret file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(
    not(test),
    expect(dead_code, reason = "only the test hook constructs a failure")
)]
pub(super) enum WriteFailure {
    BeforeReplace,
    AfterReplace,
}

// Armed only by tests: the write of `path` after `skip` successful ones fails.
#[cfg(test)]
static WRITE_FAILURE: LazyLock<Mutex<Option<(PathBuf, usize, WriteFailure)>>> =
    LazyLock::new(|| Mutex::new(None));

#[cfg(test)]
pub(super) fn install_write_failure(path: PathBuf, skip: usize, failure: WriteFailure) {
    *WRITE_FAILURE
        .lock()
        .expect("secret write failure hook mutex") = Some((path, skip, failure));
}

#[cfg(test)]
fn injected_write_failure(path: &Path) -> Option<WriteFailure> {
    let mut hook = WRITE_FAILURE
        .lock()
        .expect("secret write failure hook mutex");
    match hook.as_mut() {
        Some((target, skip, _)) if target == path && *skip > 0 => {
            *skip -= 1;
            None
        }
        Some((target, _, failure)) if target == path => {
            let failure = *failure;
            *hook = None;
            Some(failure)
        }
        _ => None,
    }
}

#[cfg(not(test))]
fn injected_write_failure(_path: &Path) -> Option<WriteFailure> {
    None
}

#[cfg(test)]
pub(super) fn install_migration_failure_after_replace(path: PathBuf) {
    *FAIL_MIGRATION_AFTER_REPLACE
        .lock()
        .expect("secret migration failure hook mutex") = Some(path);
}

#[cfg(test)]
fn fail_migration_after_replace(path: &Path) -> Result<(), std::io::Error> {
    let should_fail = {
        let mut hook = FAIL_MIGRATION_AFTER_REPLACE
            .lock()
            .expect("secret migration failure hook mutex");
        hook.as_deref() == Some(path) && hook.take().is_some()
    };
    if should_fail {
        Err(std::io::Error::other(
            "injected secret migration failure after canonical replacement",
        ))
    } else {
        Ok(())
    }
}

#[cfg(not(test))]
fn fail_migration_after_replace(_path: &Path) -> Result<(), std::io::Error> {
    Ok(())
}

impl SecretNamespaces {
    fn from_flat(values: &BTreeMap<String, String>) -> Self {
        let mut namespaces = Self::default();
        for (id, value) in values {
            let target = if id.starts_with("speech-provider:") || id.starts_with("speech:") {
                &mut namespaces.speech
            } else if id.starts_with("mcp-env:") {
                &mut namespaces.mcp
            } else if id.starts_with("web-search:") {
                &mut namespaces.web_search
            } else if id.starts_with("macro-installation:") {
                &mut namespaces.system
            } else {
                &mut namespaces.providers
            };
            target.insert(id.clone(), value.clone());
        }
        namespaces
    }

    fn into_flat(self) -> BTreeMap<String, String> {
        self.providers
            .into_iter()
            .chain(self.speech)
            .chain(self.mcp)
            .chain(self.web_search)
            .chain(self.system)
            .collect()
    }
}

fn parse_provider_secrets_file(contents: &str) -> Result<ProviderSecretsFile, serde_json::Error> {
    let mut raw = serde_json::from_str::<RawProviderSecretsFile>(contents)?;
    let version = raw._version;
    let mut archive_mcp = std::mem::take(&mut raw.namespaces.archive_mcp);
    let mut api_keys = raw.namespaces.into_flat();
    api_keys.extend(raw.api_keys);
    api_keys.retain(|id, value| {
        if super::archive_mcp::legacy_id(id) {
            // Legacy keys identify neither the endpoint nor the delivery.
            // Keep them in the vault, outside the namespace of active keys.
            archive_mcp
                .entry(id.clone())
                .or_insert_with(|| value.clone());
            false
        } else {
            true
        }
    });
    let mut chatgpt_sessions = BTreeMap::new();
    let raw_chatgpt_sessions = raw.chatgpt_sessions.clone();

    for (provider_id, value) in raw.chatgpt_sessions {
        if let Some(secret) = parse_chatgpt_secret_value(&value) {
            chatgpt_sessions.insert(provider_id, secret);
        } else {
            warn!(
                provider_id = %provider_id,
                "ignored unrecognized ChatGPT secret entry in local provider secret store"
            );
        }
    }

    Ok(ProviderSecretsFile {
        version,
        policy_epoch: raw.policy_epoch,
        raw_chatgpt_sessions,
        api_keys,
        namespaces: SecretNamespaces {
            archive_mcp,
            ..Default::default()
        },
        chatgpt_sessions,
    })
}

fn parse_chatgpt_secret_value(value: &serde_json::Value) -> Option<ChatGptSecret> {
    if let Ok(secret) = serde_json::from_value::<ChatGptSecret>(value.clone()) {
        return Some(secret);
    }

    if let Some(serialized) = value.as_str() {
        return parse_chatgpt_secret(serialized).ok().flatten();
    }

    serde_json::to_string(value)
        .ok()
        .and_then(|serialized| parse_chatgpt_secret(&serialized).ok().flatten())
}

fn unix_timestamp_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or_default()
}

#[cfg(unix)]
fn write_private_file(path: &Path, contents: &[u8]) -> Result<(), std::io::Error> {
    use std::os::unix::fs::OpenOptionsExt;

    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(contents)?;
    file.sync_all()
}

#[cfg(windows)]
fn replace_file(source: &Path, destination: &Path) -> Result<(), std::io::Error> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    let source = source
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let destination = destination
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let result = unsafe {
        MoveFileExW(
            source.as_ptr(),
            destination.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if result == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn replace_file(source: &Path, destination: &Path) -> Result<(), std::io::Error> {
    std::fs::rename(source, destination)
}

#[cfg(not(unix))]
fn write_private_file(path: &Path, contents: &[u8]) -> Result<(), std::io::Error> {
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)?;
    file.write_all(contents)?;
    file.sync_all()
}

#[cfg(unix)]
fn sync_parent_directory(path: &Path) -> Result<(), std::io::Error> {
    let Some(parent) = path.parent() else {
        return Ok(());
    };
    std::fs::File::open(parent)?.sync_all()
}

#[cfg(not(unix))]
fn sync_parent_directory(_path: &Path) -> Result<(), std::io::Error> {
    Ok(())
}

#[cfg(unix)]
pub(crate) fn set_private_file_permissions(path: &Path) -> Result<(), std::io::Error> {
    use std::os::unix::fs::PermissionsExt;

    let mut permissions = std::fs::metadata(path)?.permissions();
    permissions.set_mode(0o600);
    std::fs::set_permissions(path, permissions)
}

#[cfg(windows)]
pub(crate) fn set_private_file_permissions(path: &Path) -> Result<(), std::io::Error> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, ERROR_INSUFFICIENT_BUFFER};
    use windows_sys::Win32::Security::Authorization::{
        SetEntriesInAclW, SetNamedSecurityInfoW, EXPLICIT_ACCESS_W, GRANT_ACCESS, SE_FILE_OBJECT,
        TRUSTEE_IS_SID, TRUSTEE_IS_USER, TRUSTEE_W,
    };
    use windows_sys::Win32::Security::{
        GetTokenInformation, TokenUser, DACL_SECURITY_INFORMATION, NO_INHERITANCE,
        PROTECTED_DACL_SECURITY_INFORMATION, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::Storage::FileSystem::FILE_ALL_ACCESS;
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    let mut token = std::ptr::null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(std::io::Error::last_os_error());
    }

    let result = (|| {
        let mut required = 0u32;
        unsafe {
            GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut required);
        }
        let sizing_error = std::io::Error::last_os_error();
        if sizing_error.raw_os_error() != Some(ERROR_INSUFFICIENT_BUFFER as i32) || required == 0 {
            return Err(sizing_error);
        }

        let mut buffer = vec![0u8; required as usize];
        if unsafe {
            GetTokenInformation(
                token,
                TokenUser,
                buffer.as_mut_ptr().cast::<c_void>(),
                required,
                &mut required,
            )
        } == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        let token_user = unsafe { &*(buffer.as_ptr().cast::<TOKEN_USER>()) };
        let trustee = TRUSTEE_W {
            pMultipleTrustee: std::ptr::null_mut(),
            MultipleTrusteeOperation: 0,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_USER,
            ptstrName: token_user.User.Sid.cast(),
        };
        let access = EXPLICIT_ACCESS_W {
            grfAccessPermissions: FILE_ALL_ACCESS,
            grfAccessMode: GRANT_ACCESS,
            grfInheritance: NO_INHERITANCE,
            Trustee: trustee,
        };
        let mut acl = std::ptr::null_mut();
        let acl_status = unsafe { SetEntriesInAclW(1, &access, std::ptr::null(), &mut acl) };
        if acl_status != 0 {
            return Err(std::io::Error::from_raw_os_error(acl_status as i32));
        }

        let wide_path = path
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>();
        let status = unsafe {
            SetNamedSecurityInfoW(
                wide_path.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                acl,
                std::ptr::null(),
            )
        };
        unsafe {
            LocalFree(acl.cast());
        }
        if status != 0 {
            return Err(std::io::Error::from_raw_os_error(status as i32));
        }
        Ok(())
    })();

    unsafe {
        CloseHandle(token);
    }
    result
}

#[cfg(all(not(unix), not(windows)))]
pub(crate) fn set_private_file_permissions(_path: &Path) -> Result<(), std::io::Error> {
    Ok(())
}

pub(super) fn install_store_path(app_data_dir: &Path) -> Result<LocalSecretStore, SecretError> {
    std::fs::create_dir_all(app_data_dir)?;
    let path = app_data_dir.join(SECRET_FILE_NAME);
    *SECRET_STORE_PATH.lock().expect("secret store path lock") = Some(path.clone());
    Ok(LocalSecretStore::new(path))
}

pub(super) fn default_store() -> Result<LocalSecretStore, SecretError> {
    SECRET_STORE_PATH
        .lock()
        .expect("secret store path lock")
        .as_ref()
        .cloned()
        .map(LocalSecretStore::new)
        .ok_or(SecretError::StoreUnavailable)
}

pub(super) fn chatgpt_auth_lock_path(provider_id: &str) -> Result<PathBuf, SecretError> {
    let store = default_store()?;
    let parent = store.path.parent().ok_or_else(|| {
        SecretError::Io(std::io::Error::other(
            "secret store path has no parent directory",
        ))
    })?;
    let digest = format!("{:x}", Sha256::digest(provider_id.as_bytes()));
    Ok(parent.join(format!("chatgpt-auth-{}.lock", &digest[..24])))
}

pub(super) fn with_specific_store_lock<T>(
    store: &LocalSecretStore,
    operation: impl FnOnce(&LocalSecretStore) -> Result<T, SecretError>,
) -> Result<T, SecretError> {
    with_store_lock_mode(store, false, operation)
}

pub(super) fn with_specific_store_recovery_lock<T>(
    store: &LocalSecretStore,
    operation: impl FnOnce(&LocalSecretStore) -> Result<T, SecretError>,
) -> Result<T, SecretError> {
    with_store_lock_mode(store, true, operation)
}

fn with_store_lock_mode<T>(
    store: &LocalSecretStore,
    recovery: bool,
    operation: impl FnOnce(&LocalSecretStore) -> Result<T, SecretError>,
) -> Result<T, SecretError> {
    let mutex = &*STORE_MUTEX;
    #[cfg(test)]
    let mutex = store.test_mutex.as_deref().unwrap_or(mutex);
    let _guard = match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) if recovery => poisoned.into_inner(),
        Err(_) => return Err(SecretError::PolicyUnavailable),
    };
    let file_guard = lock_store_file(store)?;
    let result = operation(store);
    let unlock_result = FileExt::unlock(&file_guard);
    let result = result.and_then(|value| unlock_result.map(|()| value).map_err(SecretError::from));
    if recovery && result.is_ok() {
        mutex.clear_poison();
    }
    result
}

pub(super) fn parse_chatgpt_secret(serialized: &str) -> Result<Option<ChatGptSecret>, SecretError> {
    if let Ok(secret) = serde_json::from_str::<ChatGptSecret>(serialized) {
        return Ok(Some(secret));
    }

    if let Ok(envelope) = serde_json::from_str::<SecretEnvelope<ChatGptSecret>>(serialized) {
        if envelope.version == 2 && envelope.kind == "chatgpt_session" {
            return Ok(Some(envelope.payload));
        }
    }

    if let Ok(envelope) = serde_json::from_str::<SecretEnvelope<LegacyChatGptSecret>>(serialized) {
        if envelope.version == 1 && envelope.kind == "chatgpt" {
            return Ok(Some(ChatGptSecret {
                access_token: envelope.payload.access_token,
                refresh_token: envelope.payload.refresh_token,
                access_token_expires_at: None,
                account_id: envelope.payload.account_id,
                auth_source: envelope.payload.source,
            }));
        }
    }

    Ok(None)
}

#[cfg(test)]
pub(super) fn test_store(path: PathBuf) -> LocalSecretStore {
    // A panic or a slow disk lock in another fixture must not affect this
    // store. Separate handles for the same path still share the file lock.
    LocalSecretStore {
        path,
        test_mutex: Some(std::sync::Arc::default()),
    }
}
