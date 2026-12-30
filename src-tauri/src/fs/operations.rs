// File System Commands
// This module contains the desktop FS command surface.

use super::confined::{self, ConfinedDir, ConfinedRoot, Located};
use crate::core::error::{io_error_to_backend_error, BackendError};
use crate::core::tool_policy::is_macro_scoped_path;
use crate::fs::dto::{
    DirEntryDto, FileContentDto, FileStatsDto, WorkspaceFileSearchResultDto,
    WorkspaceFileSearchRootDto, WriteResultDto,
};
use crate::fs::{
    get_file_language, normalize_path, private_profile, validate_path, validate_path_for_write,
};
use crate::git::GitState;
use crate::project_path::{
    join_wsl_path, normalize_linux_path, parse_wsl_unc_path, run_wsl_shell,
    run_wsl_shell_with_stdin, wsl_unc_path, WslProjectPath,
};

#[cfg(all(windows, test))]
use cap_std::ambient_authority;
#[cfg(all(windows, test))]
use cap_std::fs::Dir as CapabilityDir;
use fs2::FileExt;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::future::Future;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

#[cfg(any(
    test,
    all(target_os = "macos", feature = "agsdl-content-qa", debug_assertions)
))]
use std::collections::HashMap;
#[cfg(any(
    test,
    all(target_os = "macos", feature = "agsdl-content-qa", debug_assertions)
))]
use std::sync::{LazyLock, Mutex};
#[cfg(any(
    test,
    all(target_os = "macos", feature = "agsdl-content-qa", debug_assertions)
))]
use tokio::sync::Barrier;

#[cfg(windows)]
use std::os::windows::fs::MetadataExt;

pub use argentic_runtime::content_io::admitted::WorkspaceRootIdentity;
#[cfg(all(windows, test))]
fn workspace_root_identity_from_cap(
    directory: &CapabilityDir,
    path: &Path,
) -> Result<WorkspaceRootIdentity, BackendError> {
    argentic_runtime::content_io::admitted::workspace_root_identity_from_cap(directory, path)
        .map_err(Into::into)
}
pub fn workspace_root_identity(path: &Path) -> Result<WorkspaceRootIdentity, BackendError> {
    argentic_runtime::content_io::admitted::workspace_root_identity(path).map_err(Into::into)
}
tokio::task_local! {
    static EXPECTED_WORKSPACE_ROOTS: Arc<BTreeMap<PathBuf, WorkspaceRootIdentity>>;
}

pub async fn with_expected_workspace_roots<F, T>(
    roots: Arc<BTreeMap<PathBuf, WorkspaceRootIdentity>>,
    operation: F,
) -> T
where
    F: Future<Output = T>,
{
    EXPECTED_WORKSPACE_ROOTS.scope(roots, operation).await
}

pub fn has_expected_workspace_root(workspace: &Path) -> bool {
    let workspace = normalize_path(workspace);
    EXPECTED_WORKSPACE_ROOTS
        .try_with(|roots| roots.contains_key(&workspace))
        .unwrap_or(false)
}

fn expected_workspace_root_identity(workspace: &Path) -> Option<WorkspaceRootIdentity> {
    let workspace = normalize_path(workspace);
    EXPECTED_WORKSPACE_ROOTS
        .try_with(|roots| roots.get(&workspace).copied())
        .ok()
        .flatten()
}

// Constants
pub(crate) const MAX_FILE_SIZE_BYTES: u64 = 10 * 1024 * 1024; // 10 MB
pub(crate) const MAX_WRITE_SIZE_BYTES: u64 = 50 * 1024 * 1024; // 50 MB
const MAX_FILE_SEARCH_RESULTS: usize = 100;
const MAX_FILE_SEARCH_CANDIDATES: usize = 600;
const WSL_FS_TIMEOUT: Duration = Duration::from_secs(5);
const WSL_FS_WRITE_TIMEOUT: Duration = Duration::from_secs(10);

const WSL_WRITE_FILE_SCRIPT: &str = r#"
p=$1
create_dirs=$2
expected_revision=$3
requested_mode=$4
tmp=$5
lock_path=$6
if [ -L "$p" ]; then
  cat > /dev/null
  printf 'Writing a symbolic link is not supported; edit its target explicitly.\n' >&2
  exit 5
fi
dir=$(dirname -- "$p")
cleanup_tmp() { rm -f -- "$tmp"; }
trap cleanup_tmp EXIT HUP INT TERM
lock_dir=$(dirname -- "$lock_path")
mkdir -p -- "$lock_dir" || exit 10
exec 9>"$lock_path" || exit 10
flock -x 9 || exit 10
if [ "$create_dirs" = "1" ]; then
  mkdir -p -- "$dir"
elif [ ! -d "$dir" ]; then
  printf 'Parent directory not found: %s\n' "$dir" >&2
  exit 4
fi
if [ -d "$p" ]; then
  printf 'Path is a directory: %s\n' "$p" >&2
  exit 5
fi
created=0
if [ ! -e "$p" ]; then created=1; fi
current_mode=''
if [ "$created" = "0" ]; then current_mode=$(stat -c '%a' -- "$p") || exit 7; fi
(umask 077; set -C; : > "$tmp") || exit 6
cat > "$tmp" || { rm -f -- "$tmp"; exit 7; }
if [ -n "$requested_mode" ]; then
  chmod "$requested_mode" -- "$tmp" || { rm -f -- "$tmp"; exit 8; }
elif [ -n "$current_mode" ]; then
  chmod "$current_mode" -- "$tmp" || { rm -f -- "$tmp"; exit 8; }
fi
if [ -z "$requested_mode" ] && [ "$(head -c 2 -- "$tmp")" = '#!' ]; then
  chmod a+x -- "$tmp" || { rm -f -- "$tmp"; exit 8; }
fi
tmp_mode=$(stat -c '%a' -- "$tmp") || { rm -f -- "$tmp"; exit 8; }
if [ -n "$expected_revision" ]; then
  actual_revision=unavailable
  if [ ! -e "$p" ] && [ ! -L "$p" ]; then
    actual_revision=absent
  elif [ -f "$p" ]; then
    actual_line=$(sha256sum -- "$p") || { rm -f -- "$tmp"; exit 7; }
    actual_revision=${actual_line%% *}
  fi
  if [ "$expected_revision" = "absent" ]; then
    revision_matches=$([ "$actual_revision" = "absent" ] && printf '1' || printf '0')
  else
    revision_matches=$([ "$actual_revision" = "$expected_revision" ] && printf '1' || printf '0')
  fi
  if [ "$revision_matches" != "1" ]; then
    rm -f -- "$tmp"
    printf 'revision_conflict actual=%s\n' "$actual_revision"
    exit 0
  fi
fi
if [ "$created" = "0" ] && [ "$current_mode" = "$tmp_mode" ] && cmp -s "$tmp" "$p"; then
  rm -f -- "$tmp"
  printf 'created=0 skipped=1 mode=%s\n' "$current_mode"
  exit 0
fi
if [ "$expected_revision" = "absent" ]; then
  if ! ln -- "$tmp" "$p"; then
    rm -f -- "$tmp"
    if [ -e "$p" ] || [ -L "$p" ]; then
      actual_revision=unavailable
      if [ -f "$p" ]; then
        actual_line=$(sha256sum -- "$p") || exit 7
        actual_revision=${actual_line%% *}
      fi
      printf 'revision_conflict actual=%s\n' "$actual_revision"
      exit 0
    fi
    exit 9
  fi
  rm -f -- "$tmp" || exit 9
else
  mv -fT -- "$tmp" "$p" || { rm -f -- "$tmp"; exit 9; }
fi
printf 'created=%s skipped=0 mode=%s\n' "$created" "$tmp_mode"
"#;
const WSL_DELETE_PATH_SCRIPT: &str = r#"
p=$1
recursive=$2
expected_revision=$3
lock_path=$4
lock_dir=$(dirname -- "$lock_path")
mkdir -p -- "$lock_dir" || exit 10
exec 9>"$lock_path" || exit 10
flock -x 9 || exit 10
if [ ! -e "$p" ] && [ ! -L "$p" ]; then
  if [ -n "$expected_revision" ]; then
    printf 'revision_conflict actual=absent\n'
    exit 0
  fi
  printf 'Path not found: %s\n' "$p" >&2
  exit 4
fi
if [ -n "$expected_revision" ]; then
  actual_revision=unavailable
  if [ -f "$p" ]; then
    actual_line=$(sha256sum -- "$p") || exit 7
    actual_revision=${actual_line%% *}
  fi
  if [ "$expected_revision" = "absent" ] || [ "$actual_revision" != "$expected_revision" ]; then
    printf 'revision_conflict actual=%s\n' "$actual_revision"
    exit 0
  fi
fi
if [ -d "$p" ] && [ ! -L "$p" ]; then
  if [ "$recursive" = "1" ]; then rm -rf --one-file-system -- "$p"; else rmdir -- "$p"; fi
else
  rm -f -- "$p"
fi
"#;
pub(crate) const DIRECTORY_LIST_LIMIT: usize = 20_000;
const WSL_DEFAULT_RECURSIVE_DEPTH: u32 = 8;
const WSL_MAX_RECURSIVE_DEPTH: u32 = 32;

#[cfg(test)]
static WRITE_BEFORE_REVALIDATION_HOOKS: LazyLock<
    Mutex<HashMap<PathBuf, (Arc<Barrier>, Arc<Barrier>)>>,
> = LazyLock::new(|| Mutex::new(HashMap::new()));

#[cfg(test)]
static WRITE_AFTER_REVALIDATION_HOOKS: LazyLock<
    Mutex<HashMap<PathBuf, (Arc<Barrier>, Arc<Barrier>)>>,
> = LazyLock::new(|| Mutex::new(HashMap::new()));

#[cfg(any(
    test,
    all(target_os = "macos", feature = "agsdl-content-qa", debug_assertions)
))]
pub(crate) use argentic_runtime::content_io::admitted::{
    content_before_open_hook_pending, install_content_before_open_hook,
};
#[cfg(test)]
static WSL_WRITE_TEMP_CLEANUP_HOOK: LazyLock<Mutex<Option<std::sync::mpsc::Sender<String>>>> =
    LazyLock::new(|| Mutex::new(None));

#[cfg(test)]
pub(crate) fn install_write_before_revalidation_hook(
    path: PathBuf,
    reached: Arc<Barrier>,
    release: Arc<Barrier>,
) {
    WRITE_BEFORE_REVALIDATION_HOOKS
        .lock()
        .expect("write hook mutex")
        .insert(path, (reached, release));
}

#[cfg(test)]
pub(crate) fn install_write_after_revalidation_hook(
    path: PathBuf,
    reached: Arc<Barrier>,
    release: Arc<Barrier>,
) {
    WRITE_AFTER_REVALIDATION_HOOKS
        .lock()
        .expect("write hook mutex")
        .insert(path, (reached, release));
}

#[cfg(test)]
async fn pause_before_write_revalidation(path: &Path) {
    let hook = WRITE_BEFORE_REVALIDATION_HOOKS
        .lock()
        .expect("write hook mutex")
        .remove(path);
    if let Some((reached, release)) = hook {
        reached.wait().await;
        release.wait().await;
    }
}

#[cfg(not(test))]
async fn pause_before_write_revalidation(_path: &Path) {}

#[cfg(test)]
async fn pause_after_write_revalidation(path: &Path) {
    let hook = WRITE_AFTER_REVALIDATION_HOOKS
        .lock()
        .expect("write hook mutex")
        .remove(path);
    if let Some((reached, release)) = hook {
        reached.wait().await;
        release.wait().await;
    }
}

#[cfg(not(test))]
async fn pause_after_write_revalidation(_path: &Path) {}

fn wsl_write_temp_path(target_path: &str) -> Result<String, BackendError> {
    let separator = target_path.rfind('/').ok_or_else(|| {
        BackendError::Validation(format!("Invalid WSL write target: {target_path}"))
    })?;
    let parent = if separator == 0 {
        "/"
    } else {
        &target_path[..separator]
    };
    let joiner = if parent.ends_with('/') { "" } else { "/" };
    Ok(format!(
        "{parent}{joiner}.macro-write-{}.tmp",
        uuid::Uuid::new_v4()
    ))
}

fn wsl_write_lock_path(target_path: &str) -> String {
    let digest = Sha256::digest(target_path.as_bytes());
    format!("/tmp/macro-write-locks/{digest:x}.lock")
}

#[cfg(test)]
fn install_wsl_write_temp_cleanup_hook(sender: std::sync::mpsc::Sender<String>) {
    *WSL_WRITE_TEMP_CLEANUP_HOOK
        .lock()
        .expect("WSL write cleanup hook mutex") = Some(sender);
}

async fn cleanup_wsl_write_temp(
    target: &WslProjectPath,
    temp_path: &str,
) -> Result<(), BackendError> {
    #[cfg(test)]
    if let Some(sender) = WSL_WRITE_TEMP_CLEANUP_HOOK
        .lock()
        .expect("WSL write cleanup hook mutex")
        .take()
    {
        let _ = sender.send(temp_path.to_string());
        return Ok(());
    }
    run_wsl_shell(
        target,
        "rm -f -- \"$1\"",
        &[temp_path.to_string()],
        WSL_FS_TIMEOUT,
    )
    .await
    .map(|_| ())
}

struct WslWriteTempGuard {
    target: WslProjectPath,
    temp_path: String,
    armed: bool,
}

impl WslWriteTempGuard {
    fn new(target: WslProjectPath, temp_path: String) -> Self {
        Self {
            target,
            temp_path,
            armed: true,
        }
    }

    async fn cleanup(&mut self) -> Result<(), BackendError> {
        let result = cleanup_wsl_write_temp(&self.target, &self.temp_path).await;
        if result.is_ok() {
            self.armed = false;
        }
        result
    }
}

impl Drop for WslWriteTempGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let target = self.target.clone();
        let temp_path = self.temp_path.clone();
        tokio::spawn(async move {
            let _ = cleanup_wsl_write_temp(&target, &temp_path).await;
        });
    }
}

fn validate_unix_mode(mode: Option<u32>) -> Result<Option<u32>, BackendError> {
    match mode {
        Some(value) if value > 0o7777 => Err(BackendError::Validation(format!(
            "Invalid Unix mode {:o}; expected permission bits between 0000 and 7777",
            value
        ))),
        _ => Ok(mode),
    }
}

fn capability_task_error(error: tokio::task::JoinError) -> BackendError {
    BackendError::Internal {
        message: format!("Capability filesystem task failed: {error}"),
    }
}

/// Open the allowed root of a native operation, bound to the identity the
/// server validated when one is in scope.
fn open_confined_root(workspace: &Path) -> Result<ConfinedRoot, BackendError> {
    ConfinedRoot::open(workspace, expected_workspace_root_identity(workspace))
}

/// A mutation target: the opened root and the request relative to it. Every
/// access resolves the request beneath the root handle and admits the handles
/// it opens; `validated_path` only names the target in messages and locks.
#[derive(Clone)]
pub(crate) struct WorkspaceCapabilityTarget {
    root: ConfinedRoot,
    relative_path: PathBuf,
    validated_path: PathBuf,
}

/// Removes an unpublished temporary file from the admitted parent directory.
struct CapabilityTempFileGuard {
    parent: Arc<ConfinedDir>,
    name: OsString,
}

impl Drop for CapabilityTempFileGuard {
    fn drop(&mut self) {
        let _ = self.parent.dir().remove_file(&self.name);
    }
}

fn open_capability_target(
    workspace: &Path,
    path: &str,
    validated_path: PathBuf,
    expected_identity: Option<WorkspaceRootIdentity>,
) -> Result<WorkspaceCapabilityTarget, BackendError> {
    let root = ConfinedRoot::open(workspace, expected_identity)?;
    let relative_path = root.relative(Path::new(path))?;
    if !matches!(
        relative_path.components().next_back(),
        Some(std::path::Component::Normal(_))
    ) {
        return Err(BackendError::FilesystemInvalidPath {
            message: format!(
                "Path '{}' is not a writable file target inside the workspace",
                validated_path.display()
            ),
        });
    }
    Ok(WorkspaceCapabilityTarget {
        root,
        relative_path,
        validated_path,
    })
}

pub(crate) async fn open_workspace_capability_target_internal(
    workspace: &Path,
    path: String,
) -> Result<WorkspaceCapabilityTarget, BackendError> {
    let validated_path = validate_path_for_write(&PathBuf::from(&path), workspace)?;
    let workspace = workspace.to_path_buf();
    let expected_identity = expected_workspace_root_identity(&workspace);
    tokio::task::spawn_blocking(move || {
        open_capability_target(&workspace, &path, validated_path, expected_identity)
    })
    .await
    .map_err(capability_task_error)?
}

fn mutation_too_large() -> BackendError {
    BackendError::FilesystemFileTooLarge {
        message: format!(
            "file exceeds maximum recoverable mutation size of {} bytes",
            MAX_WRITE_SIZE_BYTES
        ),
    }
}

/// Read a regular file through the handle that was admitted, never by name.
fn read_admitted(
    file: &mut std::fs::File,
    display: &Path,
    limit: u64,
    too_large: &dyn Fn() -> BackendError,
) -> Result<(Vec<u8>, Option<u32>), BackendError> {
    let metadata = file
        .metadata()
        .map_err(|error| io_error_to_backend_error(error, display))?;
    if !metadata.is_file() {
        return Err(BackendError::FilesystemIsDirectory {
            message: format!("The path '{}' is not a regular file.", display.display()),
        });
    }
    if metadata.len() > limit {
        return Err(too_large());
    }
    let mut bytes = Vec::new();
    Read::by_ref(file)
        .take(limit.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|error| io_error_to_backend_error(error, display))?;
    if bytes.len() as u64 > limit {
        return Err(too_large());
    }
    Ok((bytes, metadata_unix_mode(&metadata)))
}

/// Read the current content of a target, following links that stay inside
/// the root as reads do. A missing target is `None`.
fn read_confined_optional(
    root: &ConfinedRoot,
    relative: &Path,
    display: &Path,
) -> Result<Option<(Vec<u8>, Option<u32>)>, BackendError> {
    match root.open_object(relative) {
        Ok(mut opened) => read_admitted(
            &mut opened.file,
            display,
            MAX_WRITE_SIZE_BYTES,
            &mutation_too_large,
        )
        .map(Some),
        Err(BackendError::FilesystemNotFound { .. }) => Ok(None),
        Err(error) => Err(error),
    }
}

/// The current entry a write replaces, opened without following a final link
/// and admitted; the handle is kept so later steps use the object that was read.
struct ExistingEntry {
    file: std::fs::File,
    bytes: Vec<u8>,
    mode: Option<u32>,
}

fn read_existing_entry(
    parent: &ConfinedDir,
    name: &OsStr,
    display: &Path,
) -> Result<Option<ExistingEntry>, BackendError> {
    let facts = match parent.entry_facts(name) {
        Ok(facts) => facts,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(confined::map_io(error, display)),
    };
    if facts.is_link {
        return Err(BackendError::FilesystemInvalidPath {
            message: "Writing a symbolic link is not supported; edit its target explicitly."
                .to_string(),
        });
    }
    if facts.is_dir {
        return Err(BackendError::FilesystemIsDirectory {
            message: format!("The path '{}' is a directory.", display.display()),
        });
    }
    let mut opened = parent.open_entry(name, &confined::nofollow_read_options(false), false)?;
    let (bytes, mode) = read_admitted(
        &mut opened.file,
        display,
        MAX_WRITE_SIZE_BYTES,
        &mutation_too_large,
    )?;
    Ok(Some(ExistingEntry {
        file: opened.file,
        bytes,
        mode,
    }))
}

#[cfg(unix)]
fn apply_unix_mode_to_open_file(
    file: &std::fs::File,
    requested_mode: Option<u32>,
    inherited_mode: Option<u32>,
    content: &[u8],
) -> std::io::Result<Option<u32>> {
    let current_mode = file.metadata()?.permissions().mode() & 0o7777;
    let desired_mode = requested_mode.or(inherited_mode).unwrap_or(current_mode);
    let desired_mode = if requested_mode.is_none() && content.starts_with(b"#!") {
        desired_mode | 0o111
    } else {
        desired_mode
    };
    if desired_mode != current_mode {
        file.set_permissions(std::fs::Permissions::from_mode(desired_mode))?;
    }
    Ok(Some(desired_mode))
}

#[cfg(not(unix))]
fn apply_unix_mode_to_open_file(
    _file: &std::fs::File,
    _requested_mode: Option<u32>,
    _inherited_mode: Option<u32>,
    _content: &[u8],
) -> std::io::Result<Option<u32>> {
    Ok(None)
}

#[cfg(unix)]
fn metadata_unix_mode(metadata: &std::fs::Metadata) -> Option<u32> {
    Some(metadata.permissions().mode() & 0o7777)
}

#[cfg(not(unix))]
fn metadata_unix_mode(_metadata: &std::fs::Metadata) -> Option<u32> {
    None
}

fn ensure_directory_list_within_limit(count: usize, recursive: bool) -> Result<(), BackendError> {
    if count <= DIRECTORY_LIST_LIMIT {
        return Ok(());
    }
    Err(BackendError::Filesystem {
        message: if recursive {
            format!(
                "Directory listing exceeds the safety limit of {} entries. Narrow the path, glob pattern, or recursion depth before retrying.",
                DIRECTORY_LIST_LIMIT
            )
        } else {
            format!(
                "Directory listing exceeds the safety limit of {} entries. Narrow the path before retrying.",
                DIRECTORY_LIST_LIMIT
            )
        },
    })
}

// Default ignored directories/patterns
static DEFAULT_IGNORED: [&str; 12] = [
    ".git",
    "node_modules",
    "target",
    ".next",
    ".nuxt",
    "dist",
    "build",
    "__pycache__",
    ".cache",
    ".DS_Store",
    "Thumbs.db",
    ".idea",
];

fn to_join_error(err: tokio::task::JoinError) -> BackendError {
    BackendError::Internal {
        message: format!("File system task join error: {}", err),
    }
}

pub(crate) async fn resolve_workspace_for_path(
    workspace: PathBuf,
    git_state: GitState,
    workspace_path: Option<PathBuf>,
    path: &str,
    allow_outside_workspace: Option<bool>,
    workspace_scope: Option<&str>,
) -> Result<PathBuf, BackendError> {
    let base_workspace = workspace_path.unwrap_or(workspace);
    if parse_wsl_unc_path(&base_workspace.to_string_lossy()).is_none() {
        private_profile::check(&base_workspace)?;
    }
    if matches!(workspace_scope.map(str::trim), Some("metadata_existing")) {
        // Observation must never initialize, repair, or migrate a metadata worktree.
        return crate::git::find_existing_macro_metadata_worktree_root(&base_workspace)
            .or_else(|| {
                let legacy = base_workspace.join(".macro");
                legacy.is_dir().then_some(legacy)
            })
            .ok_or_else(|| BackendError::FilesystemNotFound {
                message: "Existing Macro metadata is unavailable.".to_string(),
            });
    }
    let metadata_scope = matches!(workspace_scope.map(str::trim), Some("metadata"));
    let direct_scope = matches!(workspace_scope.map(str::trim), Some("direct"));
    if allow_outside_workspace.unwrap_or(false)
        || (!metadata_scope && !direct_scope && !is_macro_scoped_path(path))
    {
        return Ok(base_workspace);
    }
    if direct_scope {
        return Ok(base_workspace.join(".macro"));
    }

    debug_assert!(
        metadata_scope || workspace_scope.is_none() || workspace_scope == Some("default")
    );

    if parse_wsl_unc_path(&base_workspace.to_string_lossy()).is_some() {
        return Err(BackendError::Git {
            message: "Macro metadata is not yet available for WSL projects.".to_string(),
        });
    }

    let base_workspace_for_fallback = base_workspace.clone();
    let _repo_guard = crate::workspace::lock_git_repository(&base_workspace).await?;
    let resolved =
        tokio::task::spawn_blocking(move || git_state.resolve_macro_metadata_root(&base_workspace))
            .await
            .map_err(to_join_error);
    match resolved {
        Ok(Ok(metadata_root)) => Ok(metadata_root),
        Ok(Err(error)) => {
            let error_message = error.to_string();
            if let Some(metadata_worktree) =
                crate::git::find_existing_macro_metadata_worktree_root(&base_workspace_for_fallback)
            {
                tracing::warn!(
                    action = "workspace_fs_metadata_root_existing_worktree_fallback",
                    workspace_path = %base_workspace_for_fallback.display(),
                    fallback_path = %metadata_worktree.display(),
                    reason = %error_message
                );
                return Ok(metadata_worktree);
            }
            let BackendError::GitRepositoryNotFound { message } = error else {
                return Err(error);
            };
            let fallback = base_workspace_for_fallback.join(".macro");
            tracing::warn!(
                action = "workspace_fs_metadata_root_fallback",
                workspace_path = %base_workspace_for_fallback.display(),
                fallback_path = %fallback.display(),
                reason = %message
            );
            Ok(fallback)
        }
        Err(error) => Err(error),
    }
}

pub fn map_macro_virtual_path(path: &str) -> String {
    let mut normalized = path.trim().replace('\\', "/");
    while normalized.starts_with("./") {
        normalized = normalized[2..].to_string();
    }

    if normalized == ".macro" || normalized == ".macro/" {
        return ".".to_string();
    }

    if let Some(stripped) = normalized.strip_prefix(".macro/") {
        if stripped.is_empty() {
            return ".".to_string();
        }
        return stripped.to_string();
    }

    path.to_string()
}

fn linux_path_is_same_or_child(root: &str, candidate: &str) -> bool {
    let root = root.trim_end_matches('/');
    candidate == root
        || candidate
            .strip_prefix(root)
            .is_some_and(|suffix| suffix.starts_with('/'))
}

fn wsl_path_outside_workspace(path: &str) -> BackendError {
    BackendError::FilesystemPathOutsideWorkspace {
        message: format!("Path escapes WSL workspace: {}", path),
    }
}

fn resolve_wsl_path(
    workspace: &WslProjectPath,
    path: &str,
    allow_outside_workspace: Option<bool>,
) -> Result<WslProjectPath, BackendError> {
    let allow_outside = allow_outside_workspace.unwrap_or(false);
    if let Some(absolute_wsl_path) = parse_wsl_unc_path(path) {
        if !allow_outside
            && (absolute_wsl_path.distro != workspace.distro
                || !linux_path_is_same_or_child(
                    &workspace.linux_path,
                    &absolute_wsl_path.linux_path,
                ))
        {
            return Err(wsl_path_outside_workspace(path));
        }
        return Ok(absolute_wsl_path);
    }

    let normalized_input = path.trim().replace('\\', "/");
    let resolved = if normalized_input.starts_with('/') {
        let linux_path = normalize_linux_path(&normalized_input)?;
        WslProjectPath {
            distro: workspace.distro.clone(),
            unc_path: wsl_unc_path(&workspace.distro, &linux_path),
            linux_path,
            original_path: path.to_string(),
        }
    } else {
        join_wsl_path(workspace, path)?
    };

    if !allow_outside && !linux_path_is_same_or_child(&workspace.linux_path, &resolved.linux_path) {
        return Err(wsl_path_outside_workspace(path));
    }

    Ok(resolved)
}

pub(crate) async fn canonical_wsl_path_within_workspace(
    workspace: &WslProjectPath,
    resolved: &WslProjectPath,
    allow_outside_workspace: Option<bool>,
) -> Result<WslProjectPath, BackendError> {
    check_wsl_target(workspace, resolved, allow_outside_workspace, false).await
}

async fn check_wsl_target(
    workspace: &WslProjectPath,
    resolved: &WslProjectPath,
    allow_outside_workspace: Option<bool>,
    includes_children: bool,
) -> Result<WslProjectPath, BackendError> {
    let allow_outside = allow_outside_workspace.unwrap_or(false);
    let check_profile = cfg!(windows) && private_profile::installed();
    if allow_outside && !check_profile {
        return Ok(resolved.clone());
    }
    let script = r#"
target=$(realpath -m -- "$2") || exit 4
if [ "$3" = 0 ]; then
  root=$(realpath -e -- "$1") || exit 4
  case "$target" in
    "$root"|"$root"/*) ;;
    *) printf 'outside'; exit ;;
  esac
fi
printf 'inside\n%s' "$target"
if [ "$4" = 1 ]; then
  printf '\n'
  wslpath -w "$target" || exit 4
fi
"#;
    let output = run_wsl_shell(
        resolved,
        script,
        &[
            workspace.linux_path.clone(),
            resolved.linux_path.clone(),
            u8::from(allow_outside).to_string(),
            u8::from(check_profile).to_string(),
        ],
        WSL_FS_TIMEOUT,
    )
    .await?;
    let stdout = output.stdout_text();
    let mut lines = stdout.lines();
    if lines.next() != Some("inside") {
        return Err(wsl_path_outside_workspace(&resolved.original_path));
    }
    let invalid = || BackendError::FilesystemInvalidPath {
        message: "Failed to resolve the canonical WSL target path".into(),
    };
    let canonical_linux_path = lines.next().ok_or_else(invalid)?;
    if check_profile {
        let windows_path = Path::new(lines.next().ok_or_else(invalid)?);
        if !windows_path.is_absolute() || lines.next().is_some() {
            return Err(invalid());
        }
        if includes_children {
            private_profile::check_tree(windows_path)?;
        } else {
            private_profile::check(windows_path)?;
        }
    }
    Ok(WslProjectPath {
        distro: resolved.distro.clone(),
        unc_path: wsl_unc_path(&resolved.distro, canonical_linux_path),
        linux_path: canonical_linux_path.to_string(),
        original_path: resolved.original_path.clone(),
    })
}

pub(crate) async fn ensure_wsl_path_within_workspace(
    workspace: &WslProjectPath,
    resolved: &WslProjectPath,
    allow_outside_workspace: Option<bool>,
) -> Result<(), BackendError> {
    canonical_wsl_path_within_workspace(workspace, resolved, allow_outside_workspace)
        .await
        .map(|_| ())
}

fn wsl_list_depth(recursive: Option<bool>, max_depth: Option<u32>) -> u32 {
    if recursive.unwrap_or(false) {
        max_depth
            .unwrap_or(WSL_DEFAULT_RECURSIVE_DEPTH)
            .clamp(1, WSL_MAX_RECURSIVE_DEPTH)
    } else {
        1
    }
}

fn epoch_to_rfc3339(value: &str) -> Option<String> {
    let seconds = value.trim().split('.').next()?.parse::<i64>().ok()?;
    chrono::DateTime::<chrono::Utc>::from_timestamp(seconds, 0).map(|time| time.to_rfc3339())
}

fn bytes_look_binary(bytes: &[u8]) -> bool {
    bytes.contains(&0) || std::str::from_utf8(bytes).is_err()
}

pub(crate) fn content_revision(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn guarded_write_lock_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    let path_key = path.to_string_lossy().to_lowercase();
    #[cfg(not(windows))]
    let path_key = path.to_string_lossy();

    let digest = content_revision(path_key.as_bytes());
    std::env::temp_dir()
        .join("macro-guarded-write-locks")
        .join(format!("{digest}.lock"))
}

fn acquire_guarded_write_lock(path: &Path) -> std::io::Result<std::fs::File> {
    let lock_path = guarded_write_lock_path(path);
    let parent = lock_path
        .parent()
        .ok_or_else(|| std::io::Error::other("guarded write lock has no parent directory"))?;
    std::fs::create_dir_all(parent)?;
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(lock_path)?;
    lock.lock_exclusive()?;
    Ok(lock)
}

pub(crate) async fn file_content_revision_internal(
    workspace: &Path,
    path: String,
) -> Result<String, BackendError> {
    let workspace_string = workspace.to_string_lossy();
    if let Some(wsl_workspace) = parse_wsl_unc_path(&workspace_string) {
        let resolved = resolve_wsl_path(&wsl_workspace, &path, Some(false))?;
        let canonical =
            canonical_wsl_path_within_workspace(&wsl_workspace, &resolved, Some(false)).await?;
        let output = run_wsl_shell(
            &canonical,
            r#"sha256sum -- "$1""#,
            &[canonical.linux_path.clone()],
            WSL_FS_TIMEOUT,
        )
        .await?;
        let stdout = output.stdout_text();
        let revision = stdout
            .split_whitespace()
            .next()
            .filter(|value| value.len() == 64)
            .ok_or_else(|| BackendError::Filesystem {
                message: format!("Failed to read content revision for '{}'.", path),
            })?;
        return Ok(revision.to_string());
    }

    let validated_path = validate_path(&PathBuf::from(&path), workspace)?;
    let workspace = workspace.to_path_buf();
    let bytes = tokio::task::spawn_blocking(move || {
        let root = open_confined_root(&workspace)?;
        let relative = root.relative(Path::new(&path))?;
        let mut opened = root.open_object(&relative)?;
        read_admitted(
            &mut opened.file,
            &validated_path,
            u64::MAX / 2,
            &mutation_too_large,
        )
        .map(|(bytes, _)| bytes)
    })
    .await
    .map_err(capability_task_error)??;
    Ok(content_revision(&bytes))
}

pub(crate) const EXPECTED_REVISION_ABSENT: &str = "absent";

pub(crate) fn validate_expected_revision(
    path: &str,
    expected_revision: Option<&str>,
    actual_revision: Option<&str>,
) -> Result<(), BackendError> {
    let Some(expected) = expected_revision
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return Ok(());
    };
    if expected.eq_ignore_ascii_case(EXPECTED_REVISION_ABSENT) {
        return if actual_revision.is_none() {
            Ok(())
        } else {
            Err(BackendError::RevisionConflict {
                message: format!(
                    "Stale content for '{}': expected the file to be absent but found revision {}. Re-read the path and retry.",
                    path,
                    actual_revision.unwrap_or("unknown")
                ),
            })
        };
    }
    let Some(actual) = actual_revision else {
        return Err(BackendError::RevisionConflict {
            message: format!(
            "Cannot safely mutate '{}': expected revision {} but the current revision is unavailable. Re-read the file and retry.",
            path, expected
        ),
        });
    };
    if actual != expected {
        return Err(BackendError::RevisionConflict {
            message: format!(
                "Stale content for '{}': expected revision {} but found {}. Re-read the file and retry.",
                path, expected, actual
            ),
        });
    }
    Ok(())
}

fn wsl_name_from_linux_path(path: &str) -> String {
    path.trim_end_matches('/')
        .rsplit('/')
        .next()
        .filter(|value| !value.is_empty())
        .unwrap_or("/")
        .to_string()
}

async fn wsl_stat_raw(
    path: &WslProjectPath,
) -> Result<(String, u64, Option<String>, String, Option<String>), BackendError> {
    let script = r#"
p=$1
if [ ! -e "$p" ] && [ ! -L "$p" ]; then
  printf 'Path not found: %s\n' "$p" >&2
  exit 4
fi
kind=file
if [ -L "$p" ]; then kind=symlink; elif [ -d "$p" ]; then kind=directory; fi
size=$(stat -c '%s' -- "$p" 2>/dev/null || printf '0')
mtime=$(stat -c '%Y' -- "$p" 2>/dev/null || printf '0')
perm=$(stat -c '%a' -- "$p" 2>/dev/null || printf '')
target=''
if [ -L "$p" ]; then target=$(readlink -- "$p" 2>/dev/null || true); fi
printf '%s\t%s\t%s\t%s\t%s\n' "$kind" "$size" "$mtime" "$perm" "$target"
"#;
    let output = run_wsl_shell(path, script, &[path.linux_path.clone()], WSL_FS_TIMEOUT).await?;
    let stdout = output.stdout_text();
    let parts = stdout.splitn(5, '\t').collect::<Vec<_>>();
    if parts.len() < 4 {
        return Err(BackendError::Filesystem {
            message: format!("Invalid WSL stat output for {}", path.unc_path),
        });
    }
    Ok((
        parts[0].to_string(),
        parts[1].trim().parse::<u64>().unwrap_or(0),
        epoch_to_rfc3339(parts[2]).or_else(|| Some(chrono::Utc::now().to_rfc3339())),
        parts[3].to_string(),
        parts
            .get(4)
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty()),
    ))
}

async fn read_wsl_file_internal(
    workspace: &WslProjectPath,
    path: String,
    allow_outside_workspace: Option<bool>,
) -> Result<FileContentDto, BackendError> {
    let resolved = resolve_wsl_path(workspace, &path, allow_outside_workspace)?;
    let resolved =
        canonical_wsl_path_within_workspace(workspace, &resolved, allow_outside_workspace).await?;
    let (kind, size, _, permissions, _) = wsl_stat_raw(&resolved).await?;
    let unix_mode = u32::from_str_radix(permissions.trim(), 8).ok();
    if kind != "file" && kind != "symlink" {
        return Err(BackendError::FilesystemIsDirectory {
            message: format!("The path '{}' is a directory, not a file.", path),
        });
    }
    if size > MAX_FILE_SIZE_BYTES {
        return Err(BackendError::FilesystemFileTooLarge {
            message: format!(
                "The file '{}' exceeds the maximum allowed size of {} bytes.",
                path, MAX_FILE_SIZE_BYTES
            ),
        });
    }

    let output = run_wsl_shell(
        &resolved,
        r#"head -c "$2" -- "$1""#,
        &[
            resolved.linux_path.clone(),
            MAX_FILE_SIZE_BYTES.saturating_add(1).to_string(),
        ],
        WSL_FS_TIMEOUT,
    )
    .await?;
    if output.stdout.len() as u64 > MAX_FILE_SIZE_BYTES {
        return Err(BackendError::FilesystemFileTooLarge {
            message: format!(
                "The file '{}' exceeds the maximum allowed size of {} bytes.",
                path, MAX_FILE_SIZE_BYTES
            ),
        });
    }
    let size = output.stdout.len() as u64;
    let revision = content_revision(&output.stdout);
    if bytes_look_binary(&output.stdout) {
        return Ok(FileContentDto {
            is_binary: true,
            content: String::new(),
            encoding: "none".to_string(),
            language: "binary".to_string(),
            size,
            revision,
            unix_mode,
            workspace_identity: None,
        });
    }
    let content = String::from_utf8(output.stdout).map_err(|error| BackendError::Filesystem {
        message: format!("Invalid UTF-8 returned from WSL: {}", error),
    })?;
    Ok(FileContentDto {
        content,
        language: get_file_language(Path::new(&resolved.unc_path))
            .unwrap_or_else(|| "Unknown".to_string()),
        is_binary: false,
        size,
        encoding: "utf-8".to_string(),
        revision,
        unix_mode,
        workspace_identity: None,
    })
}

async fn write_wsl_file_internal_with_revision(
    workspace: &WslProjectPath,
    path: String,
    content: String,
    create_dirs: Option<bool>,
    allow_outside_workspace: Option<bool>,
    expected_revision: Option<&str>,
    unix_mode: Option<u32>,
    acquire_lock: bool,
) -> Result<WriteResultDto, BackendError> {
    let content_bytes = content.into_bytes();
    if content_bytes.len() as u64 > MAX_WRITE_SIZE_BYTES {
        return Err(BackendError::FilesystemFileTooLarge {
            message: format!(
                "Content exceeds maximum write size of {} bytes",
                MAX_WRITE_SIZE_BYTES
            ),
        });
    }

    let resolved = resolve_wsl_path(workspace, &path, allow_outside_workspace)?;
    let canonical_target =
        canonical_wsl_path_within_workspace(workspace, &resolved, allow_outside_workspace).await?;
    let _mutation_guard = if acquire_lock {
        Some(
            crate::fs::mutation_locks::content_mutation_lock(
                &crate::fs::mutation_locks::wsl_content_mutation_key(&canonical_target),
            )
            .lock_owned()
            .await,
        )
    } else {
        None
    };
    let create_dirs_flag = if create_dirs.unwrap_or(true) {
        "1"
    } else {
        "0"
    }
    .to_string();
    let temp_path = wsl_write_temp_path(&canonical_target.linux_path)?;
    let lock_path = wsl_write_lock_path(&canonical_target.linux_path);
    let mut temp_guard = WslWriteTempGuard::new(canonical_target.clone(), temp_path.clone());
    let output_result = run_wsl_shell_with_stdin(
        &canonical_target,
        WSL_WRITE_FILE_SCRIPT,
        &[
            canonical_target.linux_path.clone(),
            create_dirs_flag,
            expected_revision
                .map(str::trim)
                .map(|value| {
                    if value.eq_ignore_ascii_case(EXPECTED_REVISION_ABSENT) {
                        EXPECTED_REVISION_ABSENT
                    } else {
                        value
                    }
                })
                .unwrap_or_default()
                .to_string(),
            unix_mode
                .map(|mode| format!("{:o}", mode))
                .unwrap_or_default(),
            temp_path,
            lock_path,
        ],
        content_bytes.clone(),
        WSL_FS_WRITE_TIMEOUT,
    )
    .await;
    let cleanup_result = temp_guard.cleanup().await;
    let output = match output_result {
        Ok(output) => {
            cleanup_result?;
            output
        }
        Err(error) => {
            if let Err(cleanup_error) = cleanup_result {
                tracing::warn!(
                    temp_path = %temp_guard.temp_path,
                    %cleanup_error,
                    "Impossible de nettoyer le fichier temporaire WSL après un échec d’écriture"
                );
            }
            return Err(error);
        }
    };
    let stdout = output.stdout_text();
    if let Some(actual) = stdout
        .lines()
        .find_map(|line| line.strip_prefix("revision_conflict actual="))
    {
        let actual_revision = if actual == EXPECTED_REVISION_ABSENT || actual == "unavailable" {
            None
        } else {
            Some(actual)
        };
        validate_expected_revision(&path, expected_revision, actual_revision)?;
        return Err(BackendError::RevisionConflict {
            message: format!("Revision conflict while writing '{}'.", path),
        });
    }
    let skipped = stdout.contains("skipped=1");
    let created = stdout.contains("created=1");
    let written_mode = stdout
        .split_whitespace()
        .find_map(|part| part.strip_prefix("mode="))
        .and_then(|mode| u32::from_str_radix(mode, 8).ok());
    Ok(WriteResultDto {
        path: resolved.unc_path,
        bytes_written: if skipped {
            0
        } else {
            content_bytes.len() as u64
        },
        created,
        skipped,
        revision: content_revision(&content_bytes),
        unix_mode: written_mode,
    })
}

const WSL_LIST_SCRIPT: &str = r#"
root=$1
depth=$2
include_hidden=$3
limit=$4
hidden_pattern='.*'
if [ "$include_hidden" = "1" ]; then hidden_pattern=''; fi
find "$root" -xdev -mindepth 1 -maxdepth "$depth" \
  \( -name .git -o -name node_modules -o -name target -o -name .next -o -name .nuxt \
     -o -name dist -o -name build -o -name __pycache__ -o -name .cache \
     -o -name .DS_Store -o -name Thumbs.db -o -name .idea -o -name "$hidden_pattern" \) -prune -o \
  -printf '%p\0%P\0%f\0%y\0%s\0%T@\0%m\0' | head -z -n "$((limit * 7))"
"#;

fn wsl_mode_is_readonly(permissions: &str) -> bool {
    // Match std::fs::Permissions::readonly on Unix: no write bit is set.
    u32::from_str_radix(permissions.trim(), 8).map_or(true, |mode| mode & 0o222 == 0)
}

fn parse_wsl_directory_records(
    bytes: &[u8],
    distro: &str,
    include_hidden: bool,
) -> Result<Vec<DirEntryDto>, BackendError> {
    let invalid = || BackendError::Filesystem {
        message: "Invalid WSL directory records".to_string(),
    };
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let text = std::str::from_utf8(bytes).map_err(|_| invalid())?;
    let text = text.strip_suffix('\0').ok_or_else(invalid)?;
    let fields: Vec<_> = text.split('\0').collect();
    if fields.len() % 7 != 0 {
        return Err(invalid());
    }
    fields
        .chunks_exact(7)
        .filter(|parts| include_hidden || !parts[1].split('/').any(|part| part.starts_with('.')))
        .map(|parts| {
            let name = parts[2].to_string();
            let kind = match parts[3] {
                "d" => "directory",
                "l" => "symlink",
                _ => "file",
            }
            .to_string();
            let size = if kind == "directory" {
                None
            } else {
                Some(parts[4].parse::<u64>().map_err(|_| invalid())?)
            };
            Ok(DirEntryDto {
                path: wsl_unc_path(distro, parts[0]),
                relative_path: parts[1].to_string(),
                name: name.clone(),
                kind,
                size,
                modified: epoch_to_rfc3339(parts[5]),
                created: None,
                language: get_file_language(Path::new(&name)),
                is_hidden: name.starts_with('.'),
                is_readonly: wsl_mode_is_readonly(parts[6]),
            })
        })
        .collect()
}

async fn list_wsl_dir_internal(
    workspace: &WslProjectPath,
    path: String,
    recursive: Option<bool>,
    include_hidden: Option<bool>,
    max_depth: Option<u32>,
    allow_outside_workspace: Option<bool>,
) -> Result<Vec<DirEntryDto>, BackendError> {
    let resolved = resolve_wsl_path(workspace, &path, allow_outside_workspace)?;
    // WSL can traverse mounted Windows volumes. Reject roots that encompass
    // private profile paths before handing traversal to the guest filesystem.
    let resolved = check_wsl_target(workspace, &resolved, allow_outside_workspace, true).await?;
    let (kind, _, _, _, _) = wsl_stat_raw(&resolved).await?;
    if kind != "directory" {
        return Err(BackendError::FilesystemIsFile {
            message: format!("Path '{}' is a file, not a directory", path),
        });
    }

    let depth = wsl_list_depth(recursive, max_depth).to_string();
    let include_hidden_flag = if include_hidden.unwrap_or(false) {
        "1"
    } else {
        "0"
    }
    .to_string();
    let output = run_wsl_shell(
        &resolved,
        WSL_LIST_SCRIPT,
        &[
            resolved.linux_path.clone(),
            depth,
            include_hidden_flag,
            DIRECTORY_LIST_LIMIT.saturating_add(1).to_string(),
        ],
        WSL_FS_TIMEOUT,
    )
    .await?;

    let mut entries = parse_wsl_directory_records(
        &output.stdout,
        &resolved.distro,
        include_hidden.unwrap_or(false),
    )?;

    ensure_directory_list_within_limit(entries.len(), recursive.unwrap_or(false))?;

    entries.sort_by(|a, b| {
        let a_is_dir = a.kind == "directory";
        let b_is_dir = b.kind == "directory";
        match (a_is_dir, b_is_dir) {
            (true, false) => std::cmp::Ordering::Less,
            (false, true) => std::cmp::Ordering::Greater,
            _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
        }
    });
    Ok(entries)
}

async fn stat_wsl_internal(
    workspace: &WslProjectPath,
    path: String,
) -> Result<FileStatsDto, BackendError> {
    let resolved = resolve_wsl_path(workspace, &path, None)?;
    ensure_wsl_path_within_workspace(workspace, &resolved, None).await?;
    let (kind, size, modified, permissions, symlink_target) = wsl_stat_raw(&resolved).await?;
    let name = wsl_name_from_linux_path(&resolved.linux_path);
    let symlink_target = symlink_target.map(|target| {
        if target.starts_with('/') {
            wsl_unc_path(&resolved.distro, &target)
        } else {
            target
        }
    });
    Ok(FileStatsDto {
        path: resolved.unc_path,
        name: name.clone(),
        kind: kind.clone(),
        size,
        created: None,
        modified: modified.unwrap_or_else(|| chrono::Utc::now().to_rfc3339()),
        accessed: None,
        permissions: permissions.clone(),
        language: if kind == "file" || kind == "symlink" {
            get_file_language(Path::new(&name))
        } else {
            None
        },
        is_readonly: wsl_mode_is_readonly(&permissions),
        is_hidden: name.starts_with('.'),
        is_symlink: kind == "symlink",
        symlink_target,
    })
}

async fn wsl_exists_internal(
    workspace: &WslProjectPath,
    path: String,
) -> Result<bool, BackendError> {
    let resolved = resolve_wsl_path(workspace, &path, None)?;
    ensure_wsl_path_within_workspace(workspace, &resolved, None).await?;
    let output = run_wsl_shell(
        &resolved,
        r#"if [ -e "$1" ] || [ -L "$1" ]; then printf '1'; else printf '0'; fi"#,
        &[resolved.linux_path.clone()],
        WSL_FS_TIMEOUT,
    )
    .await?;
    Ok(output.stdout_text() == "1")
}

async fn delete_wsl_path_internal(
    workspace: &WslProjectPath,
    path: String,
    recursive: Option<bool>,
) -> Result<(), BackendError> {
    delete_wsl_path_internal_with_revision(workspace, path, recursive, None, false).await
}

async fn delete_wsl_path_internal_with_revision(
    workspace: &WslProjectPath,
    path: String,
    recursive: Option<bool>,
    expected_revision: Option<&str>,
    acquire_lock: bool,
) -> Result<(), BackendError> {
    let resolved = resolve_wsl_path(workspace, &path, None)?;
    let canonical_target =
        check_wsl_target(workspace, &resolved, None, recursive.unwrap_or(false)).await?;
    if canonical_target.linux_path.trim_end_matches('/')
        == workspace.linux_path.trim_end_matches('/')
    {
        return Err(BackendError::FilesystemInvalidPath {
            message: "Refusing to delete the workspace root.".to_string(),
        });
    }
    let _mutation_guard = if acquire_lock {
        Some(
            crate::fs::mutation_locks::content_mutation_lock(
                &crate::fs::mutation_locks::wsl_content_mutation_key(&canonical_target),
            )
            .lock_owned()
            .await,
        )
    } else {
        None
    };
    let recursive_flag = if recursive.unwrap_or(false) { "1" } else { "0" }.to_string();
    let lock_path = wsl_write_lock_path(&canonical_target.linux_path);
    let output = run_wsl_shell(
        &canonical_target,
        WSL_DELETE_PATH_SCRIPT,
        &[
            resolved.linux_path.clone(),
            recursive_flag,
            expected_revision
                .map(str::trim)
                .map(|value| {
                    if value.eq_ignore_ascii_case(EXPECTED_REVISION_ABSENT) {
                        EXPECTED_REVISION_ABSENT
                    } else {
                        value
                    }
                })
                .unwrap_or_default()
                .to_string(),
            lock_path,
        ],
        WSL_FS_WRITE_TIMEOUT,
    )
    .await?;
    if let Some(actual) = output
        .stdout_text()
        .lines()
        .find_map(|line| line.strip_prefix("revision_conflict actual="))
    {
        let actual_revision = if actual == EXPECTED_REVISION_ABSENT || actual == "unavailable" {
            None
        } else {
            Some(actual)
        };
        validate_expected_revision(&path, expected_revision, actual_revision)?;
        return Err(BackendError::RevisionConflict {
            message: format!("Revision conflict while deleting '{}'.", path),
        });
    }
    Ok(())
}

/// Internal function that reads file content. This is separated for testability.
fn read_open_file(
    mut file: std::fs::File,
    path: &Path,
) -> Result<(Vec<u8>, Option<u32>), BackendError> {
    read_admitted(&mut file, path, MAX_FILE_SIZE_BYTES, &|| {
        BackendError::FilesystemFileTooLarge {
            message: format!(
                "The file '{}' exceeds the maximum allowed size of {} bytes.",
                path.display(),
                MAX_FILE_SIZE_BYTES
            ),
        }
    })
}

/// Read a file below its allowed root. `allow_outside_workspace` no longer
/// widens access: every native read is confined to the root it names.
pub async fn read_file_internal(
    workspace: &Path,
    path: String,
    allow_outside_workspace: Option<bool>,
) -> Result<FileContentDto, BackendError> {
    let workspace_string = workspace.to_string_lossy();
    if let Some(wsl_workspace) = parse_wsl_unc_path(&workspace_string) {
        return read_wsl_file_internal(&wsl_workspace, path, allow_outside_workspace).await;
    }

    let validated_path = validate_path(Path::new(&path), workspace)?;
    let workspace = workspace.to_path_buf();
    let expected_identity = expected_workspace_root_identity(&workspace);
    let identity_workspace = workspace.clone();
    let read_path = validated_path.clone();
    let (bytes, unix_mode, root_identity) = tokio::task::spawn_blocking(move || {
        let root = ConfinedRoot::open(&workspace, expected_identity)?;
        let relative = root.relative(Path::new(&path))?;
        let opened = root.open_object(&relative)?;
        let (bytes, mode) = read_open_file(opened.file, &read_path)?;
        Ok::<_, BackendError>((bytes, mode, root.identity()))
    })
    .await
    .map_err(capability_task_error)??;
    // The root handle carried this identity while reading. Only attest it if
    // the named root still identifies that same directory afterward.
    let workspace_identity = (workspace_root_identity(&identity_workspace).ok()
        == Some(root_identity))
    .then_some(root_identity)
    .and_then(WorkspaceRootIdentity::observation_key);
    let is_binary = bytes_look_binary(&bytes);
    let actual_size = bytes.len() as u64;
    let revision = content_revision(&bytes);
    if is_binary {
        // Return binary file response
        Ok(FileContentDto {
            is_binary: true,
            content: "".to_string(),
            encoding: "none".to_string(),
            language: "binary".to_string(),
            size: actual_size,
            revision,
            unix_mode,
            workspace_identity,
        })
    } else {
        // Read text file content
        let content = String::from_utf8(bytes).map_err(|e| BackendError::Filesystem {
            message: format!(
                "Invalid UTF-8 returned for {}: {}",
                validated_path.display(),
                e
            ),
        })?;
        // Detect language
        let language = get_file_language(&validated_path).unwrap_or_else(|| "Unknown".to_string());
        // Return text file response
        Ok(FileContentDto {
            content,
            language,
            is_binary: false,
            size: actual_size,
            encoding: "utf-8".to_string(),
            revision,
            unix_mode,
            workspace_identity,
        })
    }
}

#[allow(clippy::too_many_arguments)]
async fn write_file_with_workspace_capability(
    workspace: &Path,
    path: &str,
    validated_path: &Path,
    content_bytes: &[u8],
    create_dirs: Option<bool>,
    expected_revision: Option<&str>,
    unix_mode: Option<u32>,
) -> Result<WriteResultDto, BackendError> {
    let workspace = workspace.to_path_buf();
    let expected_identity = expected_workspace_root_identity(&workspace);
    let target = tokio::task::spawn_blocking({
        let path = path.to_string();
        let validated_path = validated_path.to_path_buf();
        move || open_capability_target(&workspace, &path, validated_path, expected_identity)
    })
    .await
    .map_err(capability_task_error)??;
    write_file_with_capability_target(
        &target,
        path,
        content_bytes,
        create_dirs,
        expected_revision,
        unix_mode,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn write_file_with_capability_target(
    target: &WorkspaceCapabilityTarget,
    display_path: &str,
    content_bytes: &[u8],
    create_dirs: Option<bool>,
    expected_revision: Option<&str>,
    unix_mode: Option<u32>,
) -> Result<WriteResultDto, BackendError> {
    let validated_path = target.validated_path.clone();
    let display_path = display_path.to_string();
    let content = content_bytes.to_vec();
    let should_create_dirs = create_dirs.unwrap_or(true);

    // Lock a stable file derived from the target path before reading the target. Locking the
    // target inode alone is insufficient because the atomic replacement changes that inode.
    let _guarded_write_lock = if expected_revision.is_some() {
        Some(
            tokio::task::spawn_blocking({
                let validated_path = validated_path.clone();
                move || acquire_guarded_write_lock(&validated_path)
            })
            .await
            .map_err(capability_task_error)?
            .map_err(|error| io_error_to_backend_error(error, &validated_path))?,
        )
    } else {
        None
    };

    // Admit the parent directory, then read the current entry through the
    // handle opened beneath it without following a final link.
    let (parent, name, existing) = tokio::task::spawn_blocking({
        let target = target.clone();
        move || -> Result<_, BackendError> {
            match target.root.locate_entry(&target.relative_path, false)? {
                Some((parent, name)) => {
                    let existing = read_existing_entry(&parent, &name, &target.validated_path)?;
                    Ok((Some(Arc::new(parent)), Some(name), existing))
                }
                None => Ok((None, None, None)),
            }
        }
    })
    .await
    .map_err(capability_task_error)??;
    let existing_mode = existing.as_ref().and_then(|existing| existing.mode);
    let actual_revision = existing
        .as_ref()
        .map(|existing| content_revision(existing.bytes.as_slice()));
    validate_expected_revision(&display_path, expected_revision, actual_revision.as_deref())?;

    let created = existing.is_none();
    if let Some(existing) = existing.filter(|existing| existing.bytes == content) {
        let resulting_mode = tokio::task::spawn_blocking({
            let content = content.clone();
            move || apply_unix_mode_to_open_file(&existing.file, unix_mode, existing_mode, &content)
        })
        .await
        .map_err(capability_task_error)?
        .map_err(|error| io_error_to_backend_error(error, &validated_path))?;
        return Ok(WriteResultDto {
            path: validated_path.to_string_lossy().to_string(),
            bytes_written: 0,
            created: false,
            skipped: true,
            revision: content_revision(&content),
            unix_mode: resulting_mode,
        });
    }

    // Missing parents are created one at a time inside admitted handles.
    let (parent, name) = match (parent, name) {
        (Some(parent), Some(name)) => (parent, name),
        _ if !should_create_dirs => {
            return Err(BackendError::FilesystemDirectoryNotFound {
                message: format!(
                    "Parent directory does not exist for {}: {}",
                    display_path,
                    validated_path
                        .parent()
                        .unwrap_or(validated_path.as_path())
                        .display()
                ),
            });
        }
        _ => {
            let target = target.clone();
            let located = tokio::task::spawn_blocking(move || {
                target.root.locate_entry(&target.relative_path, true)
            })
            .await
            .map_err(capability_task_error)??;
            let (parent, name) =
                located.ok_or_else(|| BackendError::FilesystemDirectoryNotFound {
                    message: format!("Parent directory does not exist for {}", display_path),
                })?;
            (Arc::new(parent), name)
        }
    };

    let temp_name = Path::new(&name)
        .with_extension(format!("tmp.{}", uuid::Uuid::new_v4()))
        .into_os_string();
    let _temp_guard = CapabilityTempFileGuard {
        parent: parent.clone(),
        name: temp_name.clone(),
    };
    let resulting_mode = tokio::task::spawn_blocking({
        let parent = parent.clone();
        let temp_name = temp_name.clone();
        let content = content.clone();
        move || -> std::io::Result<Option<u32>> {
            let mut file = parent
                .dir()
                .open_with(&temp_name, &confined::create_new_options())?
                .into_std();
            file.write_all(&content)?;
            file.flush()?;
            let mode = apply_unix_mode_to_open_file(&file, unix_mode, existing_mode, &content)?;
            file.sync_all()?;
            Ok(mode)
        }
    })
    .await
    .map_err(capability_task_error)?
    .map_err(|error| io_error_to_backend_error(error, &validated_path))?;

    pause_before_write_revalidation(&validated_path).await;
    let (revision_lock, locked_revision) = if expected_revision.is_some()
        && expected_revision != Some(EXPECTED_REVISION_ABSENT)
    {
        let (file, revision) = tokio::task::spawn_blocking({
            let parent = parent.clone();
            let name = name.clone();
            let validated_path = validated_path.clone();
            move || -> Result<(std::fs::File, String), BackendError> {
                let mut opened =
                    parent.open_entry(&name, &confined::nofollow_read_write_options(), false)?;
                opened
                    .file
                    .lock_exclusive()
                    .map_err(|error| io_error_to_backend_error(error, &validated_path))?;
                let (bytes, _) = read_admitted(
                    &mut opened.file,
                    &validated_path,
                    MAX_WRITE_SIZE_BYTES,
                    &mutation_too_large,
                )?;
                Ok((opened.file, content_revision(&bytes)))
            }
        })
        .await
        .map_err(capability_task_error)??;
        (Some(file), Some(revision))
    } else {
        (None, None)
    };
    if expected_revision.is_some() {
        let latest_revision = if let Some(revision) = locked_revision {
            Some(revision)
        } else {
            tokio::task::spawn_blocking({
                let parent = parent.clone();
                let name = name.clone();
                let validated_path = validated_path.clone();
                move || {
                    read_existing_entry(&parent, &name, &validated_path)
                        .map(|current| current.map(|current| content_revision(&current.bytes)))
                }
            })
            .await
            .map_err(capability_task_error)??
        };
        validate_expected_revision(&display_path, expected_revision, latest_revision.as_deref())?;
    }

    pause_after_write_revalidation(&validated_path).await;

    tokio::task::spawn_blocking({
        let parent = parent.clone();
        let temp_name = temp_name.clone();
        let name = name.clone();
        let create_only = expected_revision == Some(EXPECTED_REVISION_ABSENT);
        move || {
            if create_only {
                parent.dir().hard_link(&temp_name, parent.dir(), &name)
            } else {
                parent.dir().rename(&temp_name, parent.dir(), &name)
            }
        }
    })
    .await
    .map_err(capability_task_error)?
    .map_err(|error| io_error_to_backend_error(error, &validated_path))?;
    drop(revision_lock);

    tracing::info!(
        operation = "fs_write_file",
        path = %validated_path.display(),
        bytes_written = content.len(),
        created,
        "File written successfully through a workspace capability"
    );
    Ok(WriteResultDto {
        path: validated_path.to_string_lossy().to_string(),
        bytes_written: content.len() as u64,
        created,
        skipped: false,
        revision: content_revision(&content),
        unix_mode: resulting_mode,
    })
}

pub(crate) async fn read_file_bytes_with_mode_from_capability_target(
    target: &WorkspaceCapabilityTarget,
) -> Result<Option<(Vec<u8>, Option<u32>)>, BackendError> {
    let target = target.clone();
    tokio::task::spawn_blocking(move || {
        read_confined_optional(&target.root, &target.relative_path, &target.validated_path)
    })
    .await
    .map_err(capability_task_error)?
}

pub(crate) fn capability_target_language(target: &WorkspaceCapabilityTarget) -> String {
    get_file_language(&target.validated_path).unwrap_or_else(|| "Unknown".to_string())
}

pub(crate) async fn write_file_bytes_with_capability_target_unlocked(
    target: &WorkspaceCapabilityTarget,
    display_path: &str,
    content: Vec<u8>,
    create_dirs: bool,
    expected_revision: Option<&str>,
    unix_mode: Option<u32>,
) -> Result<WriteResultDto, BackendError> {
    if content.len() as u64 > MAX_WRITE_SIZE_BYTES {
        return Err(BackendError::FilesystemFileTooLarge {
            message: format!(
                "Content exceeds maximum write size of {} bytes",
                MAX_WRITE_SIZE_BYTES
            ),
        });
    }
    write_file_with_capability_target(
        target,
        display_path,
        &content,
        Some(create_dirs),
        expected_revision,
        validate_unix_mode(unix_mode)?,
    )
    .await
}

pub(crate) async fn delete_file_with_capability_target_unlocked(
    target: &WorkspaceCapabilityTarget,
    display_path: &str,
    expected_revision: Option<&str>,
) -> Result<(), BackendError> {
    let current = read_file_bytes_with_mode_from_capability_target(target).await?;
    let actual_revision = current
        .as_ref()
        .map(|(bytes, _)| content_revision(bytes.as_slice()));
    validate_expected_revision(display_path, expected_revision, actual_revision.as_deref())?;
    let target = target.clone();
    tokio::task::spawn_blocking(move || {
        let validated_path = &target.validated_path;
        let (parent, name) = target
            .root
            .locate_entry(&target.relative_path, false)?
            .ok_or_else(|| BackendError::FilesystemNotFound {
                message: format!("Path not found: {}", validated_path.display()),
            })?;
        let facts = parent
            .entry_facts(&name)
            .map_err(|error| confined::map_io(error, validated_path))?;
        parent.admit_entry(&name, &facts)?;
        parent
            .dir()
            .remove_file(&name)
            .map_err(|error| io_error_to_backend_error(error, validated_path))
    })
    .await
    .map_err(capability_task_error)?
}

/// Internal function for writing files with atomic write support
pub async fn write_file_internal(
    workspace: &Path,
    path: String,
    content: String,
    create_dirs: Option<bool>,
    allow_outside_workspace: Option<bool>,
) -> Result<WriteResultDto, BackendError> {
    write_file_internal_with_revision(
        workspace,
        path,
        content,
        create_dirs,
        allow_outside_workspace,
        None,
    )
    .await
}

pub async fn write_file_internal_with_revision(
    workspace: &Path,
    path: String,
    content: String,
    create_dirs: Option<bool>,
    allow_outside_workspace: Option<bool>,
    expected_revision: Option<&str>,
) -> Result<WriteResultDto, BackendError> {
    write_file_internal_with_revision_and_mode(
        workspace,
        path,
        content,
        create_dirs,
        allow_outside_workspace,
        expected_revision,
        None,
    )
    .await
}

pub async fn write_file_internal_with_revision_and_mode(
    workspace: &Path,
    path: String,
    content: String,
    create_dirs: Option<bool>,
    allow_outside_workspace: Option<bool>,
    expected_revision: Option<&str>,
    unix_mode: Option<u32>,
) -> Result<WriteResultDto, BackendError> {
    write_file_internal_with_revision_impl(
        workspace,
        path,
        content,
        create_dirs,
        allow_outside_workspace,
        expected_revision,
        unix_mode,
        true,
    )
    .await
}

pub(crate) async fn write_file_internal_with_revision_and_mode_unlocked(
    workspace: &Path,
    path: String,
    content: String,
    create_dirs: Option<bool>,
    allow_outside_workspace: Option<bool>,
    expected_revision: Option<&str>,
    unix_mode: Option<u32>,
) -> Result<WriteResultDto, BackendError> {
    write_file_internal_with_revision_impl(
        workspace,
        path,
        content,
        create_dirs,
        allow_outside_workspace,
        expected_revision,
        unix_mode,
        false,
    )
    .await
}

async fn write_file_internal_with_revision_impl(
    workspace: &Path,
    path: String,
    content: String,
    create_dirs: Option<bool>,
    allow_outside_workspace: Option<bool>,
    expected_revision: Option<&str>,
    unix_mode: Option<u32>,
    acquire_lock: bool,
) -> Result<WriteResultDto, BackendError> {
    let unix_mode = validate_unix_mode(unix_mode)?;
    let workspace_string = workspace.to_string_lossy();
    if let Some(wsl_workspace) = parse_wsl_unc_path(&workspace_string) {
        return write_wsl_file_internal_with_revision(
            &wsl_workspace,
            path,
            content,
            create_dirs,
            allow_outside_workspace,
            expected_revision,
            unix_mode,
            acquire_lock,
        )
        .await;
    }

    let path_buf = PathBuf::from(&path);

    // Check write size limit
    let content_bytes = content.as_bytes();
    if content_bytes.len() as u64 > MAX_WRITE_SIZE_BYTES {
        return Err(BackendError::FilesystemFileTooLarge {
            message: format!(
                "Content exceeds maximum write size of {} bytes",
                MAX_WRITE_SIZE_BYTES
            ),
        });
    }

    // Every native write is confined to its root; the flag no longer widens it.
    let _ = allow_outside_workspace;
    let validated_path = validate_path_for_write(&path_buf, workspace)?;
    let _mutation_guard = if acquire_lock {
        Some(
            crate::fs::mutation_locks::content_mutation_lock(
                &crate::fs::mutation_locks::native_content_mutation_key(&validated_path).await,
            )
            .lock_owned()
            .await,
        )
    } else {
        None
    };
    write_file_with_workspace_capability(
        workspace,
        &path,
        &validated_path,
        content_bytes,
        create_dirs,
        expected_revision,
        unix_mode,
    )
    .await
}

/// Internal function for listing directory contents
pub async fn list_dir_internal(
    workspace: &Path,
    path: String,
    recursive: Option<bool>,
    include_hidden: Option<bool>,
    max_depth: Option<u32>,
    allow_outside_workspace: Option<bool>,
) -> Result<Vec<DirEntryDto>, BackendError> {
    let workspace_string = workspace.to_string_lossy();
    if let Some(wsl_workspace) = parse_wsl_unc_path(&workspace_string) {
        return list_wsl_dir_internal(
            &wsl_workspace,
            path,
            recursive,
            include_hidden,
            max_depth,
            allow_outside_workspace,
        )
        .await;
    }

    // Every native listing is confined to its root; the flag no longer widens it.
    let _ = allow_outside_workspace;
    let path_buf = PathBuf::from(&path);
    let validated_path = validate_path(&path_buf, workspace)?;
    let should_include_hidden = include_hidden.unwrap_or(false);
    let should_recurse = recursive.unwrap_or(false);
    let depth_limit = max_depth.unwrap_or(u32::MAX);
    let workspace = workspace.to_path_buf();

    tokio::task::spawn_blocking(move || {
        let root = open_confined_root(&workspace)?;
        let relative = root.relative(&path_buf)?;
        let opened = root.open_object(&relative)?;
        if !opened.facts.is_dir {
            return Err(BackendError::FilesystemIsFile {
                message: format!("Path '{}' is a file, not a directory", path),
            });
        }
        let base = ConfinedDir::from_opened(&root, opened);
        // Probe access even when no children are requested.
        base.dir()
            .entries()
            .map_err(|error| io_error_to_backend_error(error, &validated_path))?;
        let mut entries = Vec::new();
        if should_recurse && depth_limit == 0 {
            return Ok(entries);
        }
        let listing = ConfinedListing {
            base: &validated_path,
            include_hidden: should_include_hidden,
            recursive: should_recurse,
            max_depth: if should_recurse { depth_limit } else { 1 },
        };
        listing.collect(&base, Path::new(""), 1, &mut entries)?;

        // Sort entries: directories first, then files, alphabetically
        entries.sort_by(|a, b| {
            let a_is_dir = a.kind == "directory";
            let b_is_dir = b.kind == "directory";
            match (a_is_dir, b_is_dir) {
                (true, false) => std::cmp::Ordering::Less,
                (false, true) => std::cmp::Ordering::Greater,
                _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
            }
        });
        Ok(entries)
    })
    .await
    .map_err(capability_task_error)?
}

/// Lists an admitted directory through its handle. Children are described
/// without following links, and subdirectories are opened beneath their
/// admitted parent without following a final link.
struct ConfinedListing<'a> {
    base: &'a Path,
    include_hidden: bool,
    recursive: bool,
    max_depth: u32,
}

impl ConfinedListing<'_> {
    fn collect(
        &self,
        dir: &ConfinedDir,
        relative_dir: &Path,
        depth: u32,
        entries: &mut Vec<DirEntryDto>,
    ) -> Result<(), BackendError> {
        for name in sorted_entry_names(dir, self.base)? {
            let relative = relative_dir.join(&name);
            if should_ignore_path(&relative, self.include_hidden) {
                continue;
            }
            let Some(facts) = admitted_entry_facts(dir, &name)? else {
                continue;
            };
            let metadata = match dir.dir().symlink_metadata(&name) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => {
                    return Err(BackendError::Filesystem {
                        message: format!("Failed to read directory entry: {}", error),
                    })
                }
            };
            entries.push(dir_entry_dto(
                &self.base.join(&relative),
                &relative,
                &metadata,
            ));
            ensure_directory_list_within_limit(entries.len(), self.recursive)?;
            if self.recursive && facts.is_dir && depth < self.max_depth {
                let child = dir.open_child_dir(&name)?;
                self.collect(&child, &relative, depth + 1, entries)?;
            }
        }
        Ok(())
    }
}

fn sorted_entry_names(dir: &ConfinedDir, display: &Path) -> Result<Vec<OsString>, BackendError> {
    let mut names = dir
        .dir()
        .entries()
        .map_err(|error| io_error_to_backend_error(error, display))?
        .map(|entry| entry.map(|entry| entry.file_name()))
        .collect::<std::io::Result<Vec<_>>>()
        .map_err(|error| BackendError::Filesystem {
            message: format!("Failed to read directory entry: {}", error),
        })?;
    names.sort();
    Ok(names)
}

/// Describe an entry without following it and admit it. Private entries, by
/// location or by hard-link identity, and links into private data are hidden.
fn admitted_entry_facts(
    dir: &ConfinedDir,
    name: &OsStr,
) -> Result<Option<confined::HandleFacts>, BackendError> {
    let facts = match dir.entry_facts(name) {
        Ok(facts) => facts,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(BackendError::Filesystem {
                message: format!("Failed to read directory entry: {}", error),
            })
        }
    };
    if dir.admit_entry(name, &facts).is_err()
        || (facts.is_link && private_profile::check(&dir.real().join(name)).is_err())
    {
        return Ok(None);
    }
    Ok(Some(facts))
}

fn cap_time(time: std::io::Result<cap_std::time::SystemTime>) -> Option<String> {
    time.ok()
        .map(|time| chrono::DateTime::<chrono::Utc>::from(time.into_std()).to_rfc3339())
}

fn dir_entry_dto(
    entry_path: &Path,
    relative_path: &Path,
    metadata: &cap_std::fs::Metadata,
) -> DirEntryDto {
    let name = entry_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_string();
    let kind = if metadata.is_symlink() {
        "symlink"
    } else if metadata.is_dir() {
        "directory"
    } else {
        "file"
    };
    DirEntryDto {
        path: entry_path.to_string_lossy().to_string(),
        relative_path: relative_path.to_string_lossy().to_string(),
        is_hidden: name.starts_with('.'),
        name,
        kind: kind.to_string(),
        size: metadata.is_file().then(|| metadata.len()),
        modified: cap_time(metadata.modified()),
        created: cap_time(metadata.created()),
        language: if metadata.is_file() {
            get_file_language(entry_path)
        } else {
            None
        },
        is_readonly: metadata.permissions().readonly(),
    }
}

/// Check if a path should be ignored based on default patterns
fn should_ignore_path(path: &Path, include_hidden: bool) -> bool {
    let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");

    // Check hidden files
    if !include_hidden && file_name.starts_with('.') {
        return true;
    }

    // Check default ignored patterns
    DEFAULT_IGNORED.contains(&file_name)
}

fn normalize_search_text(value: &str) -> String {
    value.trim().replace('\\', "/").to_lowercase()
}

fn workspace_file_match_score(query: &str, relative_path: &str, name: &str) -> i32 {
    if query.is_empty() {
        return 0;
    }

    let normalized_path = normalize_search_text(relative_path);
    let normalized_name = normalize_search_text(name);
    if normalized_path == query || normalized_name == query {
        return 100;
    }
    if normalized_name.starts_with(query) {
        return 75;
    }
    if normalized_path.starts_with(query) {
        return 65;
    }
    if normalized_path
        .split('/')
        .any(|segment| segment.starts_with(query))
    {
        return 50;
    }
    if normalized_path.contains(query) || normalized_name.contains(query) {
        return 30;
    }
    0
}

fn to_slash_path(value: &Path) -> String {
    value.to_string_lossy().replace('\\', "/")
}

fn sort_workspace_file_candidates(candidates: &mut [(i32, WorkspaceFileSearchResultDto)]) {
    candidates.sort_by(|(left_score, left), (right_score, right)| {
        right_score
            .cmp(left_score)
            .then_with(|| left.path.to_lowercase().cmp(&right.path.to_lowercase()))
    });
}

fn search_workspace_files_blocking(
    roots: Vec<WorkspaceFileSearchRootDto>,
    query: String,
    limit: Option<u32>,
    include_hidden: Option<bool>,
    virtual_root_enabled: Option<bool>,
) -> Result<Vec<WorkspaceFileSearchResultDto>, BackendError> {
    let normalized_query = normalize_search_text(&query);
    if normalized_query.is_empty() {
        return Ok(Vec::new());
    }

    let result_limit = limit
        .map(|value| value as usize)
        .unwrap_or(30)
        .clamp(1, MAX_FILE_SEARCH_RESULTS);
    let should_include_hidden = include_hidden.unwrap_or(false);
    let use_virtual_root = virtual_root_enabled.unwrap_or(false);
    let mut candidates: Vec<(i32, WorkspaceFileSearchResultDto)> = Vec::new();

    for root in roots {
        let workspace = PathBuf::from(root.workspace_path.trim());
        if workspace.as_os_str().is_empty() || !workspace.is_dir() {
            continue;
        }

        let confined = ConfinedRoot::open(&workspace, None)?;
        let base = confined.open_dir(Path::new(""))?;
        let mut search = ConfinedSearch {
            root: &root,
            query: &normalized_query,
            include_hidden: should_include_hidden,
            use_virtual_root,
            result_limit,
            scanned_entries: 0,
            candidates: &mut candidates,
        };
        search.walk(&base, Path::new(""))?;
    }

    sort_workspace_file_candidates(&mut candidates);
    candidates.truncate(result_limit);
    Ok(candidates.into_iter().map(|(_, result)| result).collect())
}

/// Walks one search root through admitted directory handles, in file-name
/// order, without following links.
struct ConfinedSearch<'a> {
    root: &'a WorkspaceFileSearchRootDto,
    query: &'a str,
    include_hidden: bool,
    use_virtual_root: bool,
    result_limit: usize,
    scanned_entries: usize,
    candidates: &'a mut Vec<(i32, WorkspaceFileSearchResultDto)>,
}

impl ConfinedSearch<'_> {
    fn walk(&mut self, dir: &ConfinedDir, relative_dir: &Path) -> Result<(), BackendError> {
        for name in sorted_entry_names(dir, dir.real())? {
            let relative_path_buf = relative_dir.join(&name);
            if should_ignore_path(&relative_path_buf, self.include_hidden) {
                continue;
            }
            let Some(facts) = admitted_entry_facts(dir, &name)? else {
                continue;
            };
            self.scanned_entries += 1;
            ensure_directory_list_within_limit(self.scanned_entries, true)?;
            if facts.is_dir {
                let child = dir.open_child_dir(&name)?;
                self.walk(&child, &relative_path_buf)?;
                continue;
            }
            if !facts.is_file {
                continue;
            }

            let relative_path = to_slash_path(&relative_path_buf);
            let score =
                workspace_file_match_score(self.query, &relative_path, &name.to_string_lossy());
            if score <= 0 {
                continue;
            }

            let metadata =
                dir.dir()
                    .symlink_metadata(&name)
                    .map_err(|error| BackendError::Filesystem {
                        message: format!("Failed to read file metadata: {}", error),
                    })?;
            let root = self.root;
            let virtual_path = if self.use_virtual_root {
                root.mount_name
                    .as_deref()
                    .filter(|value| !value.trim().is_empty())
                    .map(|mount| format!("{}/{}", mount.trim().trim_matches('/'), relative_path))
                    .unwrap_or_else(|| relative_path.clone())
            } else {
                relative_path.clone()
            };
            let id_project = root
                .project_id
                .as_deref()
                .filter(|value| !value.trim().is_empty())
                .unwrap_or("workspace");

            self.candidates.push((
                score,
                WorkspaceFileSearchResultDto {
                    id: format!("file:{}:{}", id_project, virtual_path),
                    path: virtual_path,
                    relative_path,
                    project_id: root.project_id.clone(),
                    project_name: root.project_name.clone(),
                    language: get_file_language(Path::new(&name)),
                    size_bytes: Some(metadata.len()),
                    modified: cap_time(metadata.modified()),
                    is_focused: root.is_focused,
                },
            ));

            if self.candidates.len() > MAX_FILE_SEARCH_CANDIDATES {
                sort_workspace_file_candidates(self.candidates);
                self.candidates.truncate(self.result_limit);
            }
        }
        Ok(())
    }
}

async fn search_wsl_workspace_files(
    root: WorkspaceFileSearchRootDto,
    query: &str,
    limit: usize,
    include_hidden: Option<bool>,
    virtual_root_enabled: Option<bool>,
) -> Result<Vec<WorkspaceFileSearchResultDto>, BackendError> {
    let Some(wsl_root) = parse_wsl_unc_path(root.workspace_path.trim()) else {
        return Ok(Vec::new());
    };
    let entries = list_wsl_dir_internal(
        &wsl_root,
        ".".to_string(),
        Some(true),
        include_hidden,
        Some(8),
        Some(false),
    )
    .await?;
    let normalized_query = normalize_search_text(query);
    let use_virtual_root = virtual_root_enabled.unwrap_or(false);
    let mut candidates = Vec::new();
    for entry in entries.into_iter().filter(|entry| entry.kind == "file") {
        let relative_path = entry.relative_path;
        let name = entry.name;
        let score = workspace_file_match_score(&normalized_query, &relative_path, &name);
        if score <= 0 {
            continue;
        }
        let virtual_path = if use_virtual_root {
            root.mount_name
                .as_deref()
                .filter(|value| !value.trim().is_empty())
                .map(|mount| format!("{}/{}", mount.trim().trim_matches('/'), relative_path))
                .unwrap_or_else(|| relative_path.clone())
        } else {
            relative_path.clone()
        };
        let id_project = root
            .project_id
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or("workspace");
        candidates.push((
            score,
            WorkspaceFileSearchResultDto {
                id: format!("file:{}:{}", id_project, virtual_path),
                path: virtual_path,
                relative_path,
                project_id: root.project_id.clone(),
                project_name: root.project_name.clone(),
                language: get_file_language(Path::new(&name)),
                size_bytes: entry.size,
                modified: entry.modified,
                is_focused: root.is_focused,
            },
        ));
    }
    candidates.sort_by(|(left_score, left), (right_score, right)| {
        right_score
            .cmp(left_score)
            .then_with(|| left.path.to_lowercase().cmp(&right.path.to_lowercase()))
    });
    candidates.truncate(limit);
    Ok(candidates.into_iter().map(|(_, result)| result).collect())
}

pub async fn search_files(
    roots: Vec<WorkspaceFileSearchRootDto>,
    query: String,
    limit: Option<u32>,
    include_hidden: Option<bool>,
    virtual_root_enabled: Option<bool>,
) -> Result<Vec<WorkspaceFileSearchResultDto>, BackendError> {
    for root in &roots {
        let path = Path::new(root.workspace_path.trim());
        if !path.as_os_str().is_empty() && parse_wsl_unc_path(&path.to_string_lossy()).is_none() {
            private_profile::check(path)?;
        }
    }
    let result_limit = limit
        .map(|value| value as usize)
        .unwrap_or(30)
        .clamp(1, MAX_FILE_SEARCH_RESULTS);
    let (wsl_roots, windows_roots): (Vec<_>, Vec<_>) = roots
        .into_iter()
        .partition(|root| parse_wsl_unc_path(root.workspace_path.trim()).is_some());

    let mut results = if windows_roots.is_empty() {
        Vec::new()
    } else {
        let query_for_windows = query.clone();
        tokio::task::spawn_blocking(move || {
            search_workspace_files_blocking(
                windows_roots,
                query_for_windows,
                limit,
                include_hidden,
                virtual_root_enabled,
            )
        })
        .await
        .map_err(to_join_error)??
    };

    for root in wsl_roots {
        results.extend(
            search_wsl_workspace_files(
                root,
                &query,
                result_limit,
                include_hidden,
                virtual_root_enabled,
            )
            .await?,
        );
    }

    let normalized_query = normalize_search_text(&query);
    results.sort_by(|left, right| {
        let left_name = left.path.rsplit('/').next().unwrap_or(&left.path);
        let right_name = right.path.rsplit('/').next().unwrap_or(&right.path);
        let left_score =
            workspace_file_match_score(&normalized_query, &left.relative_path, left_name);
        let right_score =
            workspace_file_match_score(&normalized_query, &right.relative_path, right_name);
        right_score
            .cmp(&left_score)
            .then_with(|| left.path.to_lowercase().cmp(&right.path.to_lowercase()))
    });
    results.truncate(result_limit);
    Ok(results)
}

/// Internal function for getting file stats
pub async fn stat_internal(workspace: &Path, path: String) -> Result<FileStatsDto, BackendError> {
    let workspace_string = workspace.to_string_lossy();
    if let Some(wsl_workspace) = parse_wsl_unc_path(&workspace_string) {
        return stat_wsl_internal(&wsl_workspace, path).await;
    }

    let path_buf = PathBuf::from(&path);
    let validated_path = validate_path_for_write(&path_buf, workspace)?;
    let workspace = workspace.to_path_buf();

    tokio::task::spawn_blocking(move || {
        let not_found = || BackendError::FilesystemNotFound {
            message: format!("Path not found: {}", validated_path.display()),
        };
        let root = open_confined_root(&workspace)?;
        let relative = root.relative(&path_buf)?;
        let follow = |relative: &Path| -> Result<cap_std::fs::Metadata, BackendError> {
            let opened = match root.open_object(relative) {
                Err(BackendError::FilesystemNotFound { .. }) => return Err(not_found()),
                result => result?,
            };
            cap_std::fs::Metadata::from_file(&opened.file)
                .map_err(|error| io_error_to_backend_error(error, &validated_path))
        };
        let (metadata, symlink_target) = match root.locate(&relative, false)? {
            Located::Missing => return Err(not_found()),
            Located::Object => (follow(&relative)?, None),
            Located::Entry(parent, name) => {
                let facts = match parent.entry_facts(&name) {
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        return Err(not_found())
                    }
                    result => result.map_err(|error| confined::map_io(error, &validated_path))?,
                };
                parent.admit_entry(&name, &facts)?;
                if facts.is_link {
                    let target = parent
                        .dir()
                        .read_link_contents(&name)
                        .ok()
                        .map(|target| target.to_string_lossy().to_string());
                    (follow(&relative)?, target)
                } else {
                    let metadata = parent
                        .dir()
                        .symlink_metadata(&name)
                        .map_err(|error| io_error_to_backend_error(error, &validated_path))?;
                    (metadata, None)
                }
            }
        };
        let is_symlink = symlink_target.is_some();

        let name = validated_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_string();

        let kind = if is_symlink {
            "symlink"
        } else if metadata.is_dir() {
            "directory"
        } else {
            "file"
        }
        .to_string();

        let modified = cap_time(metadata.modified()).ok_or_else(|| BackendError::Filesystem {
            message: format!(
                "Modification time unavailable for {}",
                validated_path.display()
            ),
        })?;
        let language = if metadata.is_file() {
            get_file_language(&validated_path)
        } else {
            None
        };

        Ok(FileStatsDto {
            path: validated_path.to_string_lossy().to_string(),
            is_hidden: name.starts_with('.'),
            name,
            kind,
            size: metadata.len(),
            created: cap_time(metadata.created()),
            modified,
            accessed: cap_time(metadata.accessed()),
            permissions: format_permissions(&metadata),
            language,
            is_readonly: metadata.permissions().readonly(),
            is_symlink,
            symlink_target,
        })
    })
    .await
    .map_err(capability_task_error)?
}

pub async fn exists_internal(workspace: &Path, path: String) -> Result<bool, BackendError> {
    let workspace_string = workspace.to_string_lossy();
    if let Some(wsl_workspace) = parse_wsl_unc_path(&workspace_string) {
        return wsl_exists_internal(&wsl_workspace, path).await;
    }

    let path_buf = PathBuf::from(&path);
    match validate_path(&path_buf, workspace) {
        Ok(_) => {}
        Err(BackendError::FilesystemNotFound { .. }) => return Ok(false),
        Err(error) => return Err(error),
    }
    let workspace = workspace.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let root = open_confined_root(&workspace)?;
        let relative = root.relative(&path_buf)?;
        let follow = || match root.open_object(&relative) {
            Ok(_) => Ok(true),
            Err(BackendError::FilesystemNotFound { .. }) => Ok(false),
            Err(error) => Err(error),
        };
        match root.locate(&relative, false)? {
            Located::Missing => Ok(false),
            Located::Object => follow(),
            Located::Entry(parent, name) => match parent.entry_facts(&name) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
                Err(error) => Err(confined::map_io(error, &root.display(&relative))),
                Ok(facts) if facts.is_link => follow(),
                Ok(facts) => parent.admit_entry(&name, &facts).map(|()| true),
            },
        }
    })
    .await
    .map_err(capability_task_error)?
}

pub(crate) async fn delete_path_internal_unlocked(
    workspace: &Path,
    path: String,
    recursive: Option<bool>,
) -> Result<(), BackendError> {
    let workspace_string = workspace.to_string_lossy();
    if let Some(wsl_workspace) = parse_wsl_unc_path(&workspace_string) {
        return delete_wsl_path_internal(&wsl_workspace, path, recursive).await;
    }

    let path_buf = PathBuf::from(&path);
    let lexical_target = if path_buf.is_absolute() {
        normalize_path(&path_buf)
    } else {
        normalize_path(&workspace.join(&path_buf))
    };
    if lexical_target == normalize_path(workspace) {
        return Err(BackendError::FilesystemInvalidPath {
            message: "Refusing to delete the workspace root.".to_string(),
        });
    }
    // Validate the symlink destination, but keep the lexical path so deletion
    // removes the link itself instead of the file or directory it points to.
    let validated_path = validate_path_for_write(&path_buf, workspace)?;
    if recursive.unwrap_or(false) {
        private_profile::check_tree(&validated_path)?;
    }

    let workspace = workspace.to_path_buf();
    let removal_path = validated_path.clone();
    let is_directory = tokio::task::spawn_blocking(move || -> Result<bool, BackendError> {
        let validated_path = removal_path;
        let root = open_confined_root(&workspace)?;
        let relative = root.relative(&path_buf)?;
        let (parent, name) = root.locate_entry(&relative, false)?.ok_or_else(|| {
            BackendError::FilesystemNotFound {
                message: format!("Path not found: {}", validated_path.display()),
            }
        })?;
        let facts = parent
            .entry_facts(&name)
            .map_err(|error| confined::map_io(error, &validated_path))?;
        if facts.is_dir {
            if recursive.unwrap_or(false) {
                remove_admitted_tree(&parent, &name, &validated_path)?;
            } else {
                parent.admit_entry(&name, &facts)?;
                parent
                    .dir()
                    .remove_dir(&name)
                    .map_err(|error| io_error_to_backend_error(error, &validated_path))?;
            }
        } else {
            // A link or file only loses this name; a hard link to private data
            // is still refused so its revision never leaks through a delete.
            parent.admit_entry(&name, &facts)?;
            parent
                .dir()
                .remove_file(&name)
                .map_err(|error| io_error_to_backend_error(error, &validated_path))?;
        }
        Ok(facts.is_dir)
    })
    .await
    .map_err(capability_task_error)??;

    tracing::info!(
        operation = "fs_delete",
        path = %validated_path.display(),
        is_directory,
        recursive = recursive.unwrap_or(false),
        "File or directory deleted through a workspace capability"
    );
    Ok(())
}

/// Remove a directory tree that was admitted as a whole. The entry is first
/// moved aside inside its admitted parent and compared with the directory that
/// was checked, so a replacement made after the check is never removed.
fn remove_admitted_tree(
    parent: &ConfinedDir,
    name: &OsStr,
    display: &Path,
) -> Result<(), BackendError> {
    let checked = parent.open_entry(name, &confined::nofollow_read_options(true), true)?;
    if !checked.facts.is_dir {
        return Err(BackendError::FilesystemIsFile {
            message: format!("Path '{}' is not a directory", display.display()),
        });
    }
    let isolated = OsString::from(format!(".macro-delete-{}", uuid::Uuid::new_v4()));
    confined::hooks::run(confined::hooks::Point::BeforeRemove, display);
    parent
        .dir()
        .rename(name, parent.dir(), &isolated)
        .map_err(|error| io_error_to_backend_error(error, display))?;
    let moved = parent
        .entry_facts(&isolated)
        .map_err(|error| io_error_to_backend_error(error, display))?;
    if moved.is_link || moved.identity != checked.facts.identity {
        let restored = parent.entry_facts(name).is_err()
            && parent.dir().rename(&isolated, parent.dir(), name).is_ok();
        return Err(BackendError::Filesystem {
            message: if restored {
                format!(
                    "'{}' changed before deletion; nothing was removed.",
                    display.display()
                )
            } else {
                format!(
                    "'{}' changed before deletion; the replacement was kept at '{}'.",
                    display.display(),
                    parent.real().join(&isolated).display()
                )
            },
        });
    }
    parent
        .dir()
        .remove_dir_all(&isolated)
        .map_err(|error| io_error_to_backend_error(error, display))
}

pub async fn delete_path_internal_with_revision(
    workspace: &Path,
    path: String,
    recursive: Option<bool>,
    expected_revision: Option<&str>,
) -> Result<(), BackendError> {
    delete_path_internal_with_revision_impl(workspace, path, recursive, expected_revision, true)
        .await
}

pub(crate) async fn delete_path_internal_with_revision_unlocked(
    workspace: &Path,
    path: String,
    recursive: Option<bool>,
    expected_revision: Option<&str>,
) -> Result<(), BackendError> {
    delete_path_internal_with_revision_impl(workspace, path, recursive, expected_revision, false)
        .await
}

async fn delete_path_internal_with_revision_impl(
    workspace: &Path,
    path: String,
    recursive: Option<bool>,
    expected_revision: Option<&str>,
    acquire_lock: bool,
) -> Result<(), BackendError> {
    let workspace_string = workspace.to_string_lossy();
    if let Some(wsl_workspace) = parse_wsl_unc_path(&workspace_string) {
        return delete_wsl_path_internal_with_revision(
            &wsl_workspace,
            path,
            recursive,
            expected_revision,
            acquire_lock,
        )
        .await;
    }
    let validated_path = validate_path(&PathBuf::from(&path), workspace)?;
    let _mutation_guard = if acquire_lock {
        Some(
            crate::fs::mutation_locks::content_mutation_lock(
                &crate::fs::mutation_locks::native_content_mutation_key(&validated_path).await,
            )
            .lock_owned()
            .await,
        )
    } else {
        None
    };
    let _guarded_delete_lock = if expected_revision.is_some() {
        Some(
            tokio::task::spawn_blocking({
                let validated_path = validated_path.clone();
                move || acquire_guarded_write_lock(&validated_path)
            })
            .await
            .map_err(capability_task_error)?
            .map_err(|error| io_error_to_backend_error(error, &validated_path))?,
        )
    } else {
        None
    };
    if expected_revision.is_some() {
        let actual_revision = match read_file_internal(workspace, path.clone(), Some(false)).await {
            Ok(current) => Some(current.revision),
            Err(BackendError::FilesystemNotFound { .. }) => None,
            Err(error) => return Err(error),
        };
        validate_expected_revision(&path, expected_revision, actual_revision.as_deref())?;
    }
    delete_path_internal_unlocked(workspace, path, recursive).await
}

/// Format file permissions based on platform
#[cfg(unix)]
fn format_permissions(metadata: &cap_std::fs::Metadata) -> String {
    use cap_std::fs::MetadataExt;
    format!("{:04o}", metadata.mode() & 0o7777)
}

#[cfg(windows)]
fn format_permissions(metadata: &cap_std::fs::Metadata) -> String {
    use cap_std::fs::MetadataExt;
    let attrs = metadata.file_attributes();
    let mut parts = Vec::new();
    if attrs & 0x1 != 0 {
        parts.push("readonly");
    }
    if attrs & 0x2 != 0 {
        parts.push("hidden");
    }
    if attrs & 0x4 != 0 {
        parts.push("system");
    }
    if parts.is_empty() {
        "normal".to_string()
    } else {
        parts.join(",")
    }
}

pub(crate) fn rename_without_replacement(source: &Path, destination: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let source = CString::new(source.as_os_str().as_bytes())
            .map_err(|_| std::io::ErrorKind::InvalidInput)?;
        let destination = CString::new(destination.as_os_str().as_bytes())
            .map_err(|_| std::io::ErrorKind::InvalidInput)?;
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        let result =
            unsafe { libc::renamex_np(source.as_ptr(), destination.as_ptr(), libc::RENAME_EXCL) };
        #[cfg(any(target_os = "linux", target_os = "android"))]
        let result = unsafe {
            libc::renameat2(
                libc::AT_FDCWD,
                source.as_ptr(),
                libc::AT_FDCWD,
                destination.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        };
        if result != 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_WRITE_THROUGH};
        let source: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
        let destination: Vec<u16> = destination
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        if unsafe {
            MoveFileExW(
                source.as_ptr(),
                destination.as_ptr(),
                MOVEFILE_WRITE_THROUGH,
            )
        } == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use git2::Repository;
    use std::collections::HashSet;
    use std::fs;
    use std::io::Write;
    use tempfile::TempDir;

    #[tokio::test]
    async fn local_files_text_formats_and_unknown_binary() {
        let workspace = setup_empty_workspace();
        let text = "<svg><title>Échantillon</title></svg>";
        for name in ["vector.svg", "same.xml"] {
            fs::write(workspace.path().join(name), text).unwrap();
            let content = read_file_internal(workspace.path(), name.into(), None)
                .await
                .unwrap();
            assert!(!content.is_binary);
            assert_eq!(content.content, text);
            assert!(!crate::fs::is_binary_file(&workspace.path().join(name)).unwrap());
        }
        fs::write(workspace.path().join("sample.data"), [0xff, 0xfe, 0xfd]).unwrap();
        let content = read_file_internal(workspace.path(), "sample.data".into(), None)
            .await
            .unwrap();
        assert!(content.is_binary);
        assert_eq!(content.size, 3);
    }

    #[test]
    fn local_files_read_uses_open_handle() {
        let workspace = setup_empty_workspace();
        let path = workspace.path().join("sample.txt");
        fs::write(&path, "original").unwrap();
        let file = std::fs::File::open(&path).unwrap();
        fs::rename(&path, workspace.path().join("renamed.txt")).unwrap();
        fs::write(&path, "replacement").unwrap();
        let (bytes, _) = read_open_file(file, &path).unwrap();
        assert_eq!(bytes, b"original");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn local_files_dangling_alias_does_not_abort_listing() {
        let workspace = setup_empty_workspace();
        fs::write(
            workspace.path().join("normal.ts"),
            "export const value = 1;",
        )
        .unwrap();
        std::os::unix::fs::symlink("missing.ts", workspace.path().join("alias.ts")).unwrap();
        for recursive in [false, true] {
            let entries = list_dir_internal(
                workspace.path(),
                ".".into(),
                Some(recursive),
                None,
                None,
                None,
            )
            .await
            .unwrap();
            assert_eq!(entries.len(), 2);
            assert_eq!(
                entries
                    .iter()
                    .find(|entry| entry.name == "alias.ts")
                    .unwrap()
                    .kind,
                "symlink"
            );
            assert_eq!(
                entries
                    .iter()
                    .find(|entry| entry.name == "normal.ts")
                    .unwrap()
                    .kind,
                "file"
            );
        }
    }

    #[test]
    fn local_files_wsl_records_preserve_names_and_modes() {
        for name in ["a\tb.ts", "a\nb.ts"] {
            let fields = [
                format!("/workspace/src/{name}"),
                format!("src/{name}"),
                name.into(),
                "f".into(),
                "3".into(),
                "1700000000".into(),
                "644".into(),
            ];
            let bytes = format!("{}\0", fields.join("\0")).into_bytes();
            let entries = parse_wsl_directory_records(&bytes, "Test", false).unwrap();
            assert_eq!(entries[0].relative_path, fields[1]);
            assert_eq!(entries[0].name, name);
            assert!(!entries[0].is_readonly);
        }
        for mode in ["644", "755", "666", "020", "002"] {
            assert!(!wsl_mode_is_readonly(mode));
        }
        for mode in ["444", "555", "000"] {
            assert!(wsl_mode_is_readonly(mode));
        }
        assert!(parse_wsl_directory_records(b"incomplete\0", "Test", false).is_err());
    }

    #[test]
    fn local_files_wsl_hidden_ancestors_are_filtered() {
        let mut records = Vec::new();
        for relative in [
            "visible.ts",
            ".hidden",
            ".hidden/visible.ts",
            "src/.nested/visible.ts",
        ] {
            let name = relative.rsplit('/').next().unwrap();
            records.extend_from_slice(
                format!("/workspace/{relative}\0{relative}\0{name}\0f\03\01700000000\0644\0")
                    .as_bytes(),
            );
        }
        let visible = parse_wsl_directory_records(&records, "Test", false).unwrap();
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0].relative_path, "visible.ts");
        assert_eq!(
            parse_wsl_directory_records(&records, "Test", true)
                .unwrap()
                .len(),
            4
        );
    }

    #[cfg(unix)]
    #[test]
    fn local_files_search_reads_native_non_utf8_names() {
        use std::os::unix::ffi::OsStrExt;

        let workspace = setup_empty_workspace();
        let native = OsStr::from_bytes(b"needle-\xff.txt");
        let write = fs::write(workspace.path().join(native), "raw");
        // Some macOS volumes require valid UTF-8 filenames.
        #[cfg(target_os = "macos")]
        if matches!(
            write.as_ref().err().and_then(std::io::Error::raw_os_error),
            Some(libc::EILSEQ | libc::EINVAL)
        ) {
            return;
        }
        write.unwrap();
        fs::write(workspace.path().join("needle-valid.txt"), "valid").unwrap();
        let roots = vec![WorkspaceFileSearchRootDto {
            project_id: None,
            project_name: None,
            workspace_path: workspace.path().to_string_lossy().into(),
            mount_name: None,
            is_focused: true,
        }];
        let results =
            search_workspace_files_blocking(roots, "needle".into(), None, None, None).unwrap();
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].relative_path, "needle-valid.txt");
        assert_eq!(results[0].size_bytes, Some(5));
        assert_eq!(results[1].relative_path, "needle-\u{fffd}.txt");
        assert_eq!(results[1].size_bytes, Some(3));
    }

    #[test]
    fn local_files_search_ranks_late_candidates_within_one_root() {
        let workspace = setup_empty_workspace();
        for index in 0..MAX_FILE_SEARCH_CANDIDATES + 5 {
            fs::write(
                workspace.path().join(format!("needle-{index:04}")),
                "candidate",
            )
            .unwrap();
        }
        fs::create_dir(workspace.path().join("zz-last")).unwrap();
        fs::write(workspace.path().join("zz-last/needle"), "exact").unwrap();
        let roots = vec![WorkspaceFileSearchRootDto {
            project_id: None,
            project_name: None,
            workspace_path: workspace.path().to_string_lossy().into(),
            mount_name: None,
            is_focused: true,
        }];
        let results =
            search_workspace_files_blocking(roots, "needle".into(), Some(1), None, None).unwrap();
        assert_eq!(results[0].relative_path, "zz-last/needle");
    }

    // Helper function to create a test workspace with sample files
    fn setup_test_workspace() -> TempDir {
        let temp_dir = TempDir::new().expect("Failed to create temp directory");
        let workspace_path = temp_dir.path();

        // Create a sample text file
        let text_file_path = workspace_path.join("sample.txt");
        let mut text_file = fs::File::create(&text_file_path).expect("Failed to create text file");
        writeln!(text_file, "Hello, World!").expect("Failed to write to text file");

        // Create a Rust source file
        let rust_file_path = workspace_path.join("main.rs");
        let mut rust_file = fs::File::create(&rust_file_path).expect("Failed to create Rust file");
        writeln!(
            rust_file,
            "fn main() {{\n    println!(\"Hello, Rust!\");\n}}"
        )
        .expect("Failed to write to Rust file");

        // Create a JavaScript file
        let js_file_path = workspace_path.join("script.js");
        let mut js_file = fs::File::create(&js_file_path).expect("Failed to create JS file");
        writeln!(js_file, "console.log('Hello, JS!');").expect("Failed to write to JS file");

        // Create a subdirectory with a file
        let subdir = workspace_path.join("subdir");
        fs::create_dir(&subdir).expect("Failed to create subdirectory");
        let subfile_path = subdir.join("nested.txt");
        let mut subfile = fs::File::create(&subfile_path).expect("Failed to create nested file");
        writeln!(subfile, "Nested content").expect("Failed to write to nested file");

        // Create a binary file (with null bytes)
        let binary_file_path = workspace_path.join("binary.bin");
        fs::write(&binary_file_path, [0u8, 255u8, 128u8, 0u8])
            .expect("Failed to create binary file");

        // Create an empty file
        fs::File::create(workspace_path.join("empty.txt")).expect("Failed to create empty file");

        temp_dir
    }

    fn setup_empty_workspace() -> TempDir {
        TempDir::new().expect("Failed to create temp directory")
    }

    fn assert_no_write_temp_file(workspace: &Path, file_stem: &str) {
        let temp_prefix = format!("{file_stem}.tmp.");
        let leftovers = fs::read_dir(workspace)
            .expect("read workspace directory")
            .filter_map(Result::ok)
            .filter_map(|entry| entry.file_name().into_string().ok())
            .filter(|name| name.starts_with(&temp_prefix))
            .collect::<Vec<_>>();
        assert!(
            leftovers.is_empty(),
            "guarded write left temporary files behind: {leftovers:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn wsl_write_script_refuses_symbolic_link_without_replacing_it() {
        let workspace = setup_empty_workspace();
        let target = workspace.path().join("target.txt");
        let link = workspace.path().join("link.txt");
        let temp = workspace.path().join("write.tmp");
        fs::write(&target, "original").unwrap();
        std::os::unix::fs::symlink("target.txt", &link).unwrap();
        let mut child = crate::core::process::background_command("sh")
            .arg("-c")
            .arg(WSL_WRITE_FILE_SCRIPT)
            .arg("macro-wsl-link-test")
            .arg(&link)
            .arg("1")
            .arg(content_revision(b"original"))
            .arg("")
            .arg(&temp)
            .arg(workspace.path().join("write.lock"))
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .expect("execute WSL script with a synthetic symbolic link");
        child
            .stdin
            .take()
            .unwrap()
            .write_all(&vec![b'x'; 128 * 1024])
            .expect("drain the rejected draft without a broken pipe");
        let output = child.wait_with_output().unwrap();
        assert!(!output.status.success());
        assert!(String::from_utf8_lossy(&output.stderr).contains("symbolic link"));
        assert_eq!(fs::read_link(&link).unwrap(), PathBuf::from("target.txt"));
        assert_eq!(fs::read_to_string(&target).unwrap(), "original");
        assert!(!temp.exists());
    }

    #[test]
    fn wsl_write_script_guards_both_publication_modes() {
        assert!(WSL_WRITE_FILE_SCRIPT.contains("tmp=$5"));
        assert!(WSL_WRITE_FILE_SCRIPT.contains("lock_path=$6"));
        assert!(WSL_WRITE_FILE_SCRIPT.contains("trap cleanup_tmp EXIT HUP INT TERM"));
        assert!(WSL_WRITE_FILE_SCRIPT.contains("exec 9>\"$lock_path\" || exit 10"));
        assert!(WSL_WRITE_FILE_SCRIPT.contains("flock -x 9 || exit 10"));
        let lock_index = WSL_WRITE_FILE_SCRIPT
            .find("flock -x 9")
            .expect("WSL publication lock");
        let first_target_read = WSL_WRITE_FILE_SCRIPT
            .find("if [ -d \"$p\" ]")
            .expect("first target read");
        assert!(lock_index < first_target_read);
        assert!(WSL_WRITE_FILE_SCRIPT.contains("(umask 077; set -C; : > \"$tmp\") || exit 6"));
        assert!(!WSL_WRITE_FILE_SCRIPT.contains("mktemp"));
        assert!(WSL_WRITE_FILE_SCRIPT.contains("cat > \"$tmp\" || { rm -f -- \"$tmp\"; exit 7; }"));
        assert!(WSL_WRITE_FILE_SCRIPT.contains("if ! ln -- \"$tmp\" \"$p\"; then"));
        assert!(WSL_WRITE_FILE_SCRIPT.contains("revision_conflict actual=%s"));
        assert!(WSL_WRITE_FILE_SCRIPT
            .contains("mv -fT -- \"$tmp\" \"$p\" || { rm -f -- \"$tmp\"; exit 9; }"));
        assert!(!WSL_WRITE_FILE_SCRIPT.contains("mv -f -- \"$tmp\" \"$p\""));
    }

    #[test]
    fn wsl_write_lock_path_is_stable_and_target_scoped() {
        let first = wsl_write_lock_path("/workspace/src/file.txt");
        assert_eq!(first, wsl_write_lock_path("/workspace/src/file.txt"));
        assert_ne!(first, wsl_write_lock_path("/workspace/src/other.txt"));
        assert!(first.starts_with("/tmp/macro-write-locks/"));
        assert!(first.ends_with(".lock"));
    }

    #[test]
    fn wsl_delete_script_locks_before_revision_validation() {
        assert!(WSL_DELETE_PATH_SCRIPT.contains("lock_path=$4"));
        assert!(WSL_DELETE_PATH_SCRIPT.contains("exec 9>\"$lock_path\" || exit 10"));
        let lock_index = WSL_DELETE_PATH_SCRIPT
            .find("flock -x 9")
            .expect("WSL deletion lock");
        let first_target_read = WSL_DELETE_PATH_SCRIPT
            .find("if [ ! -e \"$p\" ]")
            .expect("first target read");
        let revision_read = WSL_DELETE_PATH_SCRIPT
            .find("sha256sum -- \"$p\"")
            .expect("revision read");
        assert!(lock_index < first_target_read);
        assert!(lock_index < revision_read);
    }

    #[tokio::test]
    async fn guarded_delete_revalidates_after_the_stable_lock_is_acquired() {
        let workspace = setup_empty_workspace();
        let target = workspace.path().join("guarded-delete.txt");
        fs::write(&target, b"original").expect("seed guarded target");
        let revision = content_revision(b"original");
        let validated_target = validate_path(&target, workspace.path()).expect("validate target");
        let stable_lock = acquire_guarded_write_lock(&validated_target).expect("hold stable lock");
        let workspace_path = workspace.path().to_path_buf();
        let target_path = target.to_string_lossy().to_string();
        let mut deletion = tokio::spawn(async move {
            delete_path_internal_with_revision(
                &workspace_path,
                target_path,
                Some(false),
                Some(&revision),
            )
            .await
        });

        assert!(
            tokio::time::timeout(Duration::from_millis(75), &mut deletion)
                .await
                .is_err()
        );
        fs::write(&target, b"replacement").expect("replace target while delete waits");
        drop(stable_lock);

        let error = deletion
            .await
            .expect("join guarded delete")
            .expect_err("the replacement must fail revision validation");
        assert!(matches!(error, BackendError::RevisionConflict { .. }));
        assert_eq!(
            fs::read(&target).expect("replacement remains"),
            b"replacement"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn independent_wsl_write_producers_allow_exactly_one_revision_winner() {
        let temp = TempDir::new().expect("temp dir");
        let target = temp.path().join("guarded.txt");
        fs::write(&target, "current").expect("seed target");
        let revision = content_revision(b"current");
        let lock_path = temp.path().join("guarded.lock");

        let spawn_producer = |temp_name: &str| {
            let temp_path = temp.path().join(temp_name);
            let mut child = crate::core::process::background_command("sh")
                .arg("-c")
                .arg(WSL_WRITE_FILE_SCRIPT)
                .arg("macro-wsl-write-test")
                .arg(&target)
                .arg("1")
                .arg(&revision)
                .arg("")
                .arg(&temp_path)
                .arg(&lock_path)
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .expect("spawn independent producer");
            let stdin = child.stdin.take().expect("producer stdin");
            (child, stdin)
        };

        let mut first_content = vec![b'a'; 2 * 1024 * 1024];
        first_content[..5].copy_from_slice(b"first");
        let mut second_content = vec![b'b'; 2 * 1024 * 1024];
        second_content[..6].copy_from_slice(b"second");
        let (first, mut first_stdin) = spawn_producer("first.tmp");
        let (second, mut second_stdin) = spawn_producer("second.tmp");
        let first_writer = std::thread::spawn(move || {
            first_stdin
                .write_all(&first_content)
                .expect("write first producer content");
        });
        let second_writer = std::thread::spawn(move || {
            second_stdin
                .write_all(&second_content)
                .expect("write second producer content");
        });
        let first_output = first.wait_with_output().expect("wait for first producer");
        let second_output = second.wait_with_output().expect("wait for second producer");
        first_writer.join().expect("join first producer writer");
        second_writer.join().expect("join second producer writer");
        assert!(first_output.status.success());
        assert!(second_output.status.success());
        let outputs = [
            String::from_utf8(first_output.stdout).expect("first producer output"),
            String::from_utf8(second_output.stdout).expect("second producer output"),
        ];
        assert_eq!(
            outputs
                .iter()
                .filter(|output| output.contains("skipped=0"))
                .count(),
            1
        );
        assert_eq!(
            outputs
                .iter()
                .filter(|output| output.contains("revision_conflict actual="))
                .count(),
            1
        );
        let final_content = fs::read(&target).expect("read winning content");
        assert!(final_content.starts_with(b"first") || final_content.starts_with(b"second"));
        assert_eq!(final_content.len(), 2 * 1024 * 1024);
        assert!(!temp.path().join("first.tmp").exists());
        assert!(!temp.path().join("second.tmp").exists());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dropping_a_wsl_temp_guard_schedules_rust_cleanup() {
        let (sender, receiver) = std::sync::mpsc::channel();
        install_wsl_write_temp_cleanup_hook(sender);
        let target = WslProjectPath {
            distro: "TestDistro".to_string(),
            linux_path: "/workspace/file.txt".to_string(),
            original_path: r"\\wsl.localhost\TestDistro\workspace\file.txt".to_string(),
            unc_path: r"\\wsl.localhost\TestDistro\workspace\file.txt".to_string(),
        };
        let temp_path = "/workspace/.macro-write-cancelled.tmp".to_string();

        drop(WslWriteTempGuard::new(target, temp_path.clone()));

        let cleaned =
            tokio::task::spawn_blocking(move || receiver.recv_timeout(Duration::from_secs(5)))
                .await
                .expect("cleanup observer task")
                .expect("cleanup scheduled after guard drop");
        assert_eq!(cleaned, temp_path);
    }

    #[test]
    fn wsl_temp_path_stays_next_to_its_target() {
        let temp_path = wsl_write_temp_path("/workspace/src/file.txt").expect("temp path");
        assert!(temp_path.starts_with("/workspace/src/.macro-write-"));
        assert!(temp_path.ends_with(".tmp"));
    }

    #[tokio::test]
    async fn confined_read_reports_the_current_root_identity() {
        let container = setup_empty_workspace();
        let workspace = container.path().join("workspace");
        let path = "sample.ts".to_string();
        fs::create_dir(&workspace).unwrap();
        fs::write(workspace.join(&path), "same contents").unwrap();
        let original = read_file_internal(&workspace, path.clone(), Some(false))
            .await
            .unwrap();

        fs::rename(&workspace, container.path().join("original")).unwrap();
        fs::create_dir(&workspace).unwrap();
        fs::write(workspace.join(&path), "same contents").unwrap();
        let replaced = read_file_internal(&workspace, path.clone(), Some(false))
            .await
            .unwrap();

        assert!(original.workspace_identity.is_some());
        assert!(replaced.workspace_identity.is_some());
        assert_ne!(original.workspace_identity, replaced.workspace_identity);
        assert_eq!(original.revision, replaced.revision);
        // The legacy outside-workspace flag no longer widens access: the read
        // stays confined to its root and still attests that root.
        let flagged = read_file_internal(&workspace, path, Some(true))
            .await
            .unwrap();
        assert_eq!(flagged.workspace_identity, replaced.workspace_identity);
    }

    #[cfg(windows)]
    #[test]
    fn workspace_root_identity_matches_the_capability_directory() {
        let workspace = setup_empty_workspace();
        let expected = workspace_root_identity(workspace.path()).expect("read workspace identity");
        let directory = CapabilityDir::open_ambient_dir(workspace.path(), ambient_authority())
            .expect("open workspace capability");
        let actual = workspace_root_identity_from_cap(&directory, workspace.path())
            .expect("read capability identity");

        assert_eq!(actual, expected);
    }

    #[test]
    fn workspace_root_identity_rejects_a_replaced_directory() {
        let root = setup_empty_workspace();
        let workspace = root.path().join("workspace");
        let original = root.path().join("original-workspace");
        fs::create_dir(&workspace).expect("create workspace");
        let expected = workspace_root_identity(&workspace).expect("read workspace identity");

        fs::rename(&workspace, &original).expect("move original workspace");
        fs::create_dir(&workspace).expect("replace workspace");

        let error = open_capability_target(
            &workspace,
            "target.txt",
            workspace.join("target.txt"),
            Some(expected),
        )
        .err()
        .expect("replaced workspace must be rejected");
        assert!(error
            .to_string()
            .contains("changed after server validation"));
    }

    #[test]
    fn wsl_recursive_list_depth_is_bounded_by_default_and_at_the_upper_limit() {
        assert_eq!(wsl_list_depth(Some(false), Some(20)), 1);
        assert_eq!(
            wsl_list_depth(Some(true), None),
            WSL_DEFAULT_RECURSIVE_DEPTH
        );
        assert_eq!(wsl_list_depth(Some(true), Some(0)), 1);
        assert_eq!(
            wsl_list_depth(Some(true), Some(WSL_MAX_RECURSIVE_DEPTH + 10)),
            WSL_MAX_RECURSIVE_DEPTH
        );
    }

    #[test]
    fn test_search_workspace_files_respects_ignores_limit_and_virtual_paths() {
        let workspace = setup_empty_workspace();
        let workspace_path = workspace.path();
        fs::create_dir_all(workspace_path.join("src/components")).expect("create source dirs");
        fs::create_dir_all(workspace_path.join("node_modules/pkg")).expect("create ignored dir");
        fs::write(
            workspace_path.join("src/App.tsx"),
            "export const App = () => null;",
        )
        .expect("write app");
        fs::write(
            workspace_path.join("src/components/Button.tsx"),
            "export const Button = () => null;",
        )
        .expect("write button");
        fs::write(workspace_path.join("node_modules/pkg/index.ts"), "ignored")
            .expect("write ignored");
        fs::write(workspace_path.join(".env"), "SECRET=value").expect("write hidden");

        let root = WorkspaceFileSearchRootDto {
            project_id: Some("project-1".to_string()),
            project_name: Some("Web".to_string()),
            workspace_path: workspace_path.to_string_lossy().to_string(),
            mount_name: Some("web".to_string()),
            is_focused: true,
        };

        let results = search_workspace_files_blocking(
            vec![root.clone()],
            "src".to_string(),
            Some(10),
            Some(false),
            Some(true),
        )
        .expect("search results");
        let paths: Vec<String> = results.iter().map(|result| result.path.clone()).collect();
        assert!(paths.contains(&"web/src/App.tsx".to_string()));
        assert!(paths.contains(&"web/src/components/Button.tsx".to_string()));
        assert!(!paths.iter().any(|path| path.contains("node_modules")));
        assert!(results.iter().all(|result| result.is_focused));

        let hidden_results = search_workspace_files_blocking(
            vec![root.clone()],
            "env".to_string(),
            Some(10),
            Some(false),
            Some(true),
        )
        .expect("hidden search results");
        assert!(hidden_results.is_empty());

        let limited_results = search_workspace_files_blocking(
            vec![root],
            "tsx".to_string(),
            Some(1),
            Some(false),
            Some(true),
        )
        .expect("limited search results");
        assert_eq!(limited_results.len(), 1);
    }

    #[test]
    fn test_search_workspace_files_inspects_every_root_before_ranking_results() {
        let first_workspace = setup_empty_workspace();
        let second_workspace = setup_empty_workspace();
        for index in 0..MAX_FILE_SEARCH_CANDIDATES {
            fs::write(
                first_workspace
                    .path()
                    .join(format!("needle-{index:03}.txt")),
                "candidate",
            )
            .expect("write first-root candidate");
        }
        fs::write(second_workspace.path().join("needle"), "exact")
            .expect("write exact second-root match");

        fs::write(second_workspace.path().join("needle-000.txt"), "tie")
            .expect("write tied second-root match");

        let roots = vec![
            WorkspaceFileSearchRootDto {
                project_id: Some("first".to_string()),
                project_name: Some("First".to_string()),
                workspace_path: first_workspace.path().to_string_lossy().to_string(),
                mount_name: Some("first".to_string()),
                is_focused: true,
            },
            WorkspaceFileSearchRootDto {
                project_id: Some("second".to_string()),
                project_name: Some("Second".to_string()),
                workspace_path: second_workspace.path().to_string_lossy().to_string(),
                mount_name: Some("FIRST".to_string()),
                is_focused: false,
            },
        ];

        let results = search_workspace_files_blocking(
            roots,
            "needle".to_string(),
            Some(3),
            Some(false),
            Some(true),
        )
        .expect("multi-root search results");

        assert_eq!(results.len(), 3);
        assert_eq!(results[0].path, "FIRST/needle");
        assert_eq!(results[0].project_id.as_deref(), Some("second"));
        // Equal scores and case-folded paths retain root traversal order.
        assert_eq!(results[1].path, "first/needle-000.txt");
        assert_eq!(results[2].path, "FIRST/needle-000.txt");
    }

    fn init_git_repo(path: &Path) -> Repository {
        let repo = Repository::init(path).expect("init repo");
        let file_path = path.join("README.md");
        fs::write(&file_path, "hello").expect("write file");

        let mut index = repo.index().expect("index");
        index.add_path(Path::new("README.md")).expect("add");
        let tree_id = index.write_tree().expect("write tree");
        {
            let tree = repo.find_tree(tree_id).expect("tree");
            let sig = git2::Signature::now("Tester", "tester@example.com").expect("sig");
            repo.commit(Some("HEAD"), &sig, &sig, "initial", &tree, &[])
                .expect("commit");
        }

        repo
    }

    #[test]
    fn test_metadata_path_mapping_preserves_addressing_boundary() {
        for (path, expected) in [
            (".macro", "."),
            ("./.macro/workspace.json", "workspace.json"),
            (
                ".macro/branches/main/plans/index.json",
                "branches/main/plans/index.json",
            ),
        ] {
            assert!(is_macro_scoped_path(path), "virtual metadata path: {path}");
            assert_eq!(map_macro_virtual_path(path), expected, "path: {path}");
        }

        for path in [
            "workspace.json",
            "branches/main/plans/index.json",
            ".macro/../workspace.json",
            ".macro/../../outside.json",
            ".macro-neighbor/workspace.json",
        ] {
            assert!(
                !is_macro_scoped_path(path),
                "non-virtual or escaping path: {path}"
            );
        }
    }

    #[tokio::test]
    async fn test_existing_metadata_resolution_does_not_initialize_git_metadata() {
        let workspace = setup_empty_workspace();
        let repo = init_git_repo(workspace.path());
        let before_refs: Vec<_> = repo
            .references()
            .unwrap()
            .map(|r| r.unwrap().name().unwrap().to_string())
            .collect();
        let before_entries: Vec<_> = std::fs::read_dir(repo.path())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        let result = resolve_workspace_for_path(
            workspace.path().to_path_buf(),
            GitState::new(),
            None,
            "branches/develop/plans/index.json",
            None,
            Some("metadata_existing"),
        )
        .await;
        assert!(matches!(
            result,
            Err(BackendError::FilesystemNotFound { .. })
        ));
        assert_eq!(
            before_refs,
            repo.references()
                .unwrap()
                .map(|r| r.unwrap().name().unwrap().to_string())
                .collect::<Vec<_>>()
        );
        assert_eq!(
            before_entries,
            std::fs::read_dir(repo.path())
                .unwrap()
                .map(|e| e.unwrap().file_name())
                .collect::<Vec<_>>()
        );
        assert!(!workspace.path().join(".macro").exists());
    }

    #[tokio::test]
    async fn test_existing_metadata_resolution_does_not_repair_or_migrate_existing_files() {
        let workspace = setup_empty_workspace();
        let repo = init_git_repo(workspace.path());
        let metadata = repo.path().join(crate::git::MACRO_WORKTREE_DIR_NAME);
        std::fs::create_dir_all(&metadata).unwrap();
        std::fs::write(
            metadata.join(".git"),
            "gitdir: /synthetic/missing-registration\n",
        )
        .unwrap();
        std::fs::write(metadata.join("workspace.json"), "legacy fixture").unwrap();
        let resolved = resolve_workspace_for_path(
            workspace.path().to_path_buf(),
            GitState::new(),
            None,
            "workspace.json",
            None,
            Some("metadata_existing"),
        )
        .await
        .unwrap();
        assert_eq!(resolved, std::fs::canonicalize(&metadata).unwrap());
        assert_eq!(
            std::fs::read_to_string(metadata.join(".git")).unwrap(),
            "gitdir: /synthetic/missing-registration\n"
        );
        assert_eq!(
            std::fs::read_to_string(metadata.join("workspace.json")).unwrap(),
            "legacy fixture"
        );
        assert!(!metadata.join(".gitignore").exists());
        assert_eq!(std::fs::read_dir(metadata).unwrap().count(), 2);
    }

    #[tokio::test]
    async fn test_metadata_path_resolution_aligns_explicit_and_virtual_scopes() {
        let default_workspace = setup_empty_workspace();
        let explicit_repo = setup_empty_workspace();
        let _repo = init_git_repo(explicit_repo.path());
        let git_state = GitState::new();

        let resolved = resolve_workspace_for_path(
            default_workspace.path().to_path_buf(),
            git_state.clone(),
            Some(explicit_repo.path().to_path_buf()),
            "branches/develop/plans/index.json",
            None,
            Some("metadata"),
        )
        .await
        .expect("resolve metadata workspace");

        let resolved = resolved.canonicalize().expect("canonical resolved path");
        let explicit_repo_canonical = explicit_repo
            .path()
            .canonicalize()
            .expect("canonical explicit repo");

        assert!(resolved.starts_with(&explicit_repo_canonical));
        assert!(resolved.ends_with(Path::new("macro-metadata-worktree")));

        let virtual_resolved = resolve_workspace_for_path(
            default_workspace.path().to_path_buf(),
            git_state,
            Some(explicit_repo.path().to_path_buf()),
            ".macro/workspace.json",
            None,
            None,
        )
        .await
        .expect("resolve virtual metadata workspace")
        .canonicalize()
        .expect("canonical virtual metadata workspace");

        assert_eq!(virtual_resolved, resolved);
    }

    #[tokio::test]
    async fn test_direct_metadata_scope_stays_in_project_after_git_initialization() {
        let default_workspace = setup_empty_workspace();
        let explicit_repo = setup_empty_workspace();
        let _repo = init_git_repo(explicit_repo.path());

        let resolved = resolve_workspace_for_path(
            default_workspace.path().to_path_buf(),
            GitState::new(),
            Some(explicit_repo.path().to_path_buf()),
            "branches/develop/plans/index.json",
            None,
            Some("direct"),
        )
        .await
        .expect("resolve direct metadata workspace");

        assert_eq!(resolved, explicit_repo.path().join(".macro"));
        assert!(!explicit_repo
            .path()
            .join(".git/macro-metadata-worktree")
            .exists());
    }

    #[tokio::test]
    async fn test_resolve_workspace_for_path_uses_existing_metadata_worktree_when_repo_open_fails()
    {
        let default_workspace = setup_empty_workspace();
        let explicit_repo = setup_empty_workspace();
        let repo = init_git_repo(explicit_repo.path());
        let git_dir = repo.path().to_path_buf();
        let metadata_worktree = git_dir.join("macro-metadata-worktree");
        fs::create_dir_all(&metadata_worktree).expect("create metadata worktree");
        fs::write(
            metadata_worktree.join(".git"),
            "gitdir: ../worktrees/macro-metadata\n",
        )
        .expect("write metadata gitfile");
        {
            let mut config = fs::OpenOptions::new()
                .append(true)
                .open(git_dir.join("config"))
                .expect("open git config");
            writeln!(
                config,
                "\n[extensions]\n\trelativeWorktrees = true\n\tworktreeConfig = true"
            )
            .expect("write relative worktree extension");
        }
        drop(repo);

        let resolved = resolve_workspace_for_path(
            default_workspace.path().to_path_buf(),
            GitState::new(),
            Some(explicit_repo.path().to_path_buf()),
            "branches/develop/plans/index.json",
            None,
            Some("metadata"),
        )
        .await
        .expect("resolve metadata workspace");

        let resolved = resolved.canonicalize().expect("canonical resolved path");
        let expected = metadata_worktree
            .canonicalize()
            .expect("canonical metadata worktree");
        assert_eq!(resolved, expected);
    }

    #[tokio::test]
    async fn test_read_text_file_success() {
        let workspace = setup_test_workspace();
        let workspace_path = workspace.path().to_path_buf();

        let result = read_file_internal(&workspace_path, "sample.txt".to_string(), None).await;

        assert!(result.is_ok());
        let dto = result.unwrap();
        assert!(!dto.is_binary);
        assert_eq!(dto.content, "Hello, World!\n");
        assert_eq!(
            dto.revision,
            "c98c24b677eff44860afea6f493bbaec5bb1c4cbb209c6fc2bbb47f66ff2ad31"
        );
        // Language detection may vary for .txt files, so we just check it's not empty
        assert!(!dto.language.is_empty());
        assert!(!dto.encoding.is_empty());
    }

    #[tokio::test]
    async fn test_read_rust_file() {
        let workspace = setup_test_workspace();
        let workspace_path = workspace.path().to_path_buf();

        let result = read_file_internal(&workspace_path, "main.rs".to_string(), None).await;

        assert!(result.is_ok());
        let dto = result.unwrap();
        assert!(!dto.is_binary);
        assert!(dto.content.contains("fn main"));
        assert_eq!(dto.language, "Rust");
    }

    #[tokio::test]
    async fn test_read_javascript_file() {
        let workspace = setup_test_workspace();
        let workspace_path = workspace.path().to_path_buf();

        let result = read_file_internal(&workspace_path, "script.js".to_string(), None).await;

        assert!(result.is_ok());
        let dto = result.unwrap();
        assert!(!dto.is_binary);
        assert!(dto.content.contains("console.log"));
        assert_eq!(dto.language, "JavaScript");
    }

    #[tokio::test]
    async fn test_read_nested_file() {
        let workspace = setup_test_workspace();
        let workspace_path = workspace.path().to_path_buf();

        let result =
            read_file_internal(&workspace_path, "subdir/nested.txt".to_string(), None).await;

        assert!(result.is_ok());
        let dto = result.unwrap();
        assert!(!dto.is_binary);
        assert_eq!(dto.content, "Nested content\n");
    }

    #[tokio::test]
    async fn test_read_nonexistent_file() {
        let workspace = setup_empty_workspace();
        let workspace_path = workspace.path().to_path_buf();

        let result = read_file_internal(&workspace_path, "missing.txt".to_string(), None).await;

        assert!(matches!(
            result,
            Err(BackendError::FilesystemNotFound { .. })
        ));
    }

    #[tokio::test]
    async fn test_read_file_outside_workspace() {
        let workspace = setup_empty_workspace();
        let workspace_path = workspace.path().to_path_buf();

        let outside_file = workspace.path().parent().unwrap().join("outside.txt");
        fs::write(&outside_file, "outside").unwrap();

        let result = read_file_internal(
            &workspace_path,
            outside_file.to_string_lossy().to_string(),
            None,
        )
        .await;

        assert!(matches!(
            result,
            Err(BackendError::FilesystemPathOutsideWorkspace { .. })
        ));
    }

    #[tokio::test]
    async fn test_read_directory_returns_error() {
        let workspace = setup_test_workspace();
        let workspace_path = workspace.path().to_path_buf();

        for allow_outside in [None, Some(true)] {
            let result =
                read_file_internal(&workspace_path, "subdir".to_string(), allow_outside).await;
            assert!(
                matches!(result, Err(BackendError::FilesystemIsDirectory { .. })),
                "unexpected directory read result: {result:?}"
            );
        }
    }

    #[tokio::test]
    async fn test_read_binary_file_returns_binary() {
        let workspace = setup_test_workspace();
        let workspace_path = workspace.path().to_path_buf();

        let result = read_file_internal(&workspace_path, "binary.bin".to_string(), None).await;

        assert!(result.is_ok());
        let dto = result.unwrap();
        assert!(dto.is_binary);
        assert_eq!(dto.content, "");
        assert_eq!(dto.encoding, "none");
    }

    #[tokio::test]
    async fn test_read_file_too_large() {
        let workspace = setup_empty_workspace();
        let workspace_path = workspace.path().to_path_buf();

        let large_file = workspace.path().join("large.txt");
        let file = fs::File::create(&large_file).unwrap();
        file.set_len(MAX_FILE_SIZE_BYTES + 1).unwrap();

        let result = read_file_internal(&workspace_path, "large.txt".to_string(), None).await;

        assert!(matches!(
            result,
            Err(BackendError::FilesystemFileTooLarge { .. })
        ));
    }

    #[tokio::test]
    async fn test_write_new_file() {
        let workspace = setup_empty_workspace();
        let workspace_path = workspace.path().to_path_buf();

        let result = write_file_internal(
            &workspace_path,
            "new.txt".to_string(),
            "hello".to_string(),
            Some(true),
            None,
        )
        .await;

        assert!(result.is_ok());
        let dto = result.unwrap();
        assert!(dto.created);
        assert!(!dto.skipped);
        assert_eq!(
            dto.revision,
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
        let written = fs::read_to_string(workspace.path().join("new.txt")).unwrap();
        assert_eq!(written, "hello");
    }

    #[tokio::test]
    async fn test_write_overwrite_file() {
        let workspace = setup_empty_workspace();
        let workspace_path = workspace.path().to_path_buf();

        write_file_internal(
            &workspace_path,
            "file.txt".to_string(),
            "first".to_string(),
            Some(true),
            None,
        )
        .await
        .unwrap();

        let result = write_file_internal(
            &workspace_path,
            "file.txt".to_string(),
            "second".to_string(),
            Some(true),
            None,
        )
        .await;

        assert!(result.is_ok());
        let dto = result.unwrap();
        assert!(!dto.created);
        assert!(!dto.skipped);
        let written = fs::read_to_string(workspace.path().join("file.txt")).unwrap();
        assert_eq!(written, "second");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_write_symbolic_link_refuses_without_replacing_link_or_target() {
        let workspace = setup_empty_workspace();
        let target = workspace.path().join("target.txt");
        let link = workspace.path().join("link.txt");
        fs::write(&target, "original").unwrap();
        std::os::unix::fs::symlink("target.txt", &link).unwrap();
        for allow_outside in [false, true] {
            let error = write_file_internal_with_revision(
                workspace.path(),
                "link.txt".to_string(),
                "draft".to_string(),
                Some(true),
                Some(allow_outside),
                Some(&content_revision(b"original")),
            )
            .await
            .expect_err("symbolic link must not be replaced");
            assert!(error.to_string().contains("symbolic link"), "{error}");
            assert!(fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink());
            assert_eq!(fs::read_link(&link).unwrap(), PathBuf::from("target.txt"));
            assert_eq!(fs::read_to_string(&target).unwrap(), "original");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_write_preserves_existing_unix_mode() {
        let workspace = setup_empty_workspace();
        let path = workspace.path().join("script.sh");
        fs::write(&path, "#!/bin/sh\necho old\n").expect("seed script");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755))
            .expect("mark script executable");
        let revision = content_revision(b"#!/bin/sh\necho old\n");

        let result = write_file_internal_with_revision(
            workspace.path(),
            "script.sh".to_string(),
            "#!/bin/sh\necho new\n".to_string(),
            Some(true),
            None,
            Some(&revision),
        )
        .await
        .expect("replace executable script");

        assert_eq!(result.unix_mode, Some(0o755));
        assert_eq!(
            fs::metadata(path)
                .expect("script metadata")
                .permissions()
                .mode()
                & 0o7777,
            0o755
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_new_shebang_file_is_executable_and_explicit_mode_is_restored() {
        let workspace = setup_empty_workspace();
        let path = workspace.path().join("script.sh");
        let created = write_file_internal_with_revision(
            workspace.path(),
            "script.sh".to_string(),
            "#!/bin/sh\necho hi\n".to_string(),
            Some(true),
            None,
            Some(EXPECTED_REVISION_ABSENT),
        )
        .await
        .expect("create shebang script");
        assert_eq!(created.unix_mode.unwrap_or_default() & 0o111, 0o111);

        let restored = write_file_internal_with_revision_and_mode(
            workspace.path(),
            "script.sh".to_string(),
            "#!/bin/sh\necho hi\n".to_string(),
            Some(true),
            None,
            Some(&created.revision),
            Some(0o640),
        )
        .await
        .expect("restore explicit checkpoint mode");
        assert_eq!(restored.unix_mode, Some(0o640));
        assert_eq!(
            fs::metadata(path)
                .expect("script metadata")
                .permissions()
                .mode()
                & 0o7777,
            0o640
        );
    }

    #[tokio::test]
    async fn test_write_with_revision_rejects_stale_content() {
        let workspace = setup_empty_workspace();
        let path = workspace.path().join("guarded.txt");
        fs::write(&path, "current").expect("seed guarded file");
        let error = write_file_internal_with_revision(
            workspace.path(),
            "guarded.txt".to_string(),
            "updated".to_string(),
            Some(true),
            None,
            Some("stale-revision"),
        )
        .await
        .expect_err("stale write must fail");

        assert!(error.to_string().contains("Stale content"));
        assert_eq!(
            fs::read_to_string(&path).expect("read guarded file"),
            "current"
        );
    }

    #[tokio::test]
    async fn test_write_with_revision_accepts_matching_content() {
        let workspace = setup_empty_workspace();
        let path = workspace.path().join("guarded.txt");
        fs::write(&path, "current").expect("seed guarded file");
        let revision = content_revision(b"current");

        write_file_internal_with_revision(
            workspace.path(),
            "guarded.txt".to_string(),
            "updated".to_string(),
            Some(true),
            None,
            Some(&revision),
        )
        .await
        .expect("matching revision should write");

        assert_eq!(
            fs::read_to_string(&path).expect("read guarded file"),
            "updated"
        );
    }

    #[tokio::test]
    async fn guarded_write_cleans_temp_when_target_disappears_before_revalidation() {
        let workspace = setup_empty_workspace();
        let workspace_path = workspace.path().to_path_buf();
        let path = workspace_path.join("guarded.txt");
        fs::write(&path, "current").expect("seed guarded file");
        let validated_path = path.canonicalize().expect("canonical guarded file");
        let revision = content_revision(b"current");
        let reached = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        install_write_before_revalidation_hook(
            validated_path.clone(),
            reached.clone(),
            release.clone(),
        );

        let write_workspace = workspace_path.clone();
        let write_path = validated_path.clone();
        let mut write = tokio::spawn(async move {
            write_file_with_workspace_capability(
                &write_workspace,
                "guarded.txt",
                &write_path,
                b"updated",
                Some(true),
                Some(&revision),
                None,
            )
            .await
        });

        tokio::select! {
            _ = reached.wait() => {}
            result = &mut write => panic!("write finished before revalidation: {result:?}"),
            _ = tokio::time::sleep(Duration::from_secs(5)) => panic!("write did not reach revalidation"),
        }
        fs::remove_file(&path).expect("remove target before revalidation");
        release.wait().await;

        write
            .await
            .expect("write task")
            .expect_err("missing target must fail guarded revalidation");
        assert_no_write_temp_file(&workspace_path, "guarded");
    }

    #[tokio::test]
    async fn guarded_create_cleans_temp_when_atomic_publication_fails() {
        let workspace = setup_empty_workspace();
        let workspace_path = workspace.path().to_path_buf();
        let path = workspace_path.join("new.txt");
        let reached = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        install_write_after_revalidation_hook(path.clone(), reached.clone(), release.clone());

        let write_workspace = workspace_path.clone();
        let write_path = path.clone();
        let mut write = tokio::spawn(async move {
            write_file_with_workspace_capability(
                &write_workspace,
                "new.txt",
                &write_path,
                b"created",
                Some(true),
                Some(EXPECTED_REVISION_ABSENT),
                None,
            )
            .await
        });

        tokio::select! {
            _ = reached.wait() => {}
            result = &mut write => panic!("write finished before publication: {result:?}"),
            _ = tokio::time::sleep(Duration::from_secs(5)) => panic!("write did not reach publication"),
        }
        fs::create_dir(&path).expect("occupy target before publication");
        release.wait().await;

        write
            .await
            .expect("write task")
            .expect_err("occupied target must fail atomic publication");
        assert_no_write_temp_file(&workspace_path, "new");
    }

    #[tokio::test]
    async fn concurrent_guarded_writes_allow_exactly_one_winner() {
        let workspace = setup_empty_workspace();
        let workspace_path = workspace.path().to_path_buf();
        let path = workspace_path.join("guarded.txt");
        fs::write(&path, "current").expect("seed guarded file");
        let revision = content_revision(b"current");

        let first = write_file_internal_with_revision(
            &workspace_path,
            "guarded.txt".to_string(),
            "first".to_string(),
            Some(true),
            None,
            Some(&revision),
        );
        let second = write_file_internal_with_revision(
            &workspace_path,
            "guarded.txt".to_string(),
            "second".to_string(),
            Some(true),
            None,
            Some(&revision),
        );

        let (first_result, second_result) = tokio::join!(first, second);
        assert_eq!(
            usize::from(first_result.is_ok()) + usize::from(second_result.is_ok()),
            1
        );
        let failure = first_result.err().or_else(|| second_result.err()).unwrap();
        assert!(matches!(failure, BackendError::RevisionConflict { .. }));
        let content = fs::read_to_string(path).expect("read winning content");
        assert!(content == "first" || content == "second");
    }

    #[tokio::test]
    async fn direct_guarded_writes_lock_the_path_before_reading_the_target() {
        let workspace = setup_empty_workspace();
        let workspace_path = workspace.path().to_path_buf();
        let path = workspace_path.join("guarded.txt");
        fs::write(&path, "current").expect("seed guarded file");
        let validated_path = path.canonicalize().expect("canonical guarded file");
        let revision = content_revision(b"current");
        let reached = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        install_write_after_revalidation_hook(
            validated_path.clone(),
            reached.clone(),
            release.clone(),
        );

        let first_workspace = workspace_path.clone();
        let first_path = validated_path.clone();
        let first_revision = revision.clone();
        let mut first = tokio::spawn(async move {
            write_file_with_workspace_capability(
                &first_workspace,
                "guarded.txt",
                &first_path,
                b"first",
                Some(true),
                Some(&first_revision),
                None,
            )
            .await
        });

        tokio::select! {
            _ = reached.wait() => {}
            result = &mut first => panic!("first write finished before the replacement hook: {result:?}"),
            _ = tokio::time::sleep(Duration::from_secs(5)) => panic!("first write did not reach the replacement hook"),
        }

        let second_workspace = workspace_path.clone();
        let second_path = validated_path.clone();
        let second_revision = revision.clone();
        let mut second = tokio::spawn(async move {
            write_file_with_workspace_capability(
                &second_workspace,
                "guarded.txt",
                &second_path,
                b"second",
                Some(true),
                Some(&second_revision),
                None,
            )
            .await
        });

        assert!(
            tokio::time::timeout(Duration::from_millis(150), &mut second)
                .await
                .is_err(),
            "second write must wait for the stable path lock"
        );
        release.wait().await;

        first.await.expect("first write task").expect("first write");
        let error = second
            .await
            .expect("second write task")
            .expect_err("second write must revalidate after acquiring the path lock");
        assert!(matches!(error, BackendError::RevisionConflict { .. }));
        assert_eq!(
            fs::read_to_string(path).expect("read guarded file"),
            "first"
        );
    }

    #[tokio::test]
    async fn guarded_write_holds_an_os_lock_through_atomic_replacement() {
        let workspace = setup_empty_workspace();
        let path = workspace.path().join("guarded.txt");
        fs::write(&path, "current").expect("seed guarded file");
        let hook_path = path.canonicalize().expect("canonical guarded file");
        let revision = content_revision(b"current");
        let reached = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        install_write_after_revalidation_hook(hook_path, reached.clone(), release.clone());

        let workspace_path = workspace.path().to_path_buf();
        let mut write = tokio::spawn(async move {
            write_file_internal_with_revision(
                &workspace_path,
                "guarded.txt".to_string(),
                "updated".to_string(),
                Some(true),
                None,
                Some(&revision),
            )
            .await
        });

        tokio::select! {
            _ = reached.wait() => {}
            result = &mut write => panic!("write finished before the replacement hook: {result:?}"),
            _ = tokio::time::sleep(Duration::from_secs(5)) => panic!("write did not reach the replacement hook"),
        }
        let contender = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&path)
            .expect("open lock contender");
        assert!(contender.try_lock_exclusive().is_err());
        release.wait().await;

        write.await.expect("write task").expect("guarded write");
        assert_eq!(
            fs::read_to_string(path).expect("read guarded file"),
            "updated"
        );
    }

    #[tokio::test]
    async fn test_write_with_absent_revision_only_creates_a_missing_file() {
        let workspace = setup_empty_workspace();
        let path = workspace.path().join("new.txt");

        write_file_internal_with_revision(
            workspace.path(),
            "new.txt".to_string(),
            "created".to_string(),
            Some(true),
            None,
            Some(EXPECTED_REVISION_ABSENT),
        )
        .await
        .expect("absent guard should allow creation");

        let error = write_file_internal_with_revision(
            workspace.path(),
            "new.txt".to_string(),
            "overwritten".to_string(),
            Some(true),
            None,
            Some(EXPECTED_REVISION_ABSENT),
        )
        .await
        .expect_err("absent guard must reject an existing file");

        assert!(matches!(error, BackendError::RevisionConflict { .. }));
        assert_eq!(fs::read_to_string(path).expect("read new file"), "created");
    }

    #[tokio::test]
    async fn test_write_identical_file_skips_write() {
        let workspace = setup_empty_workspace();
        let workspace_path = workspace.path().to_path_buf();

        write_file_internal(
            &workspace_path,
            "same.txt".to_string(),
            "content".to_string(),
            Some(true),
            None,
        )
        .await
        .unwrap();

        let result = write_file_internal(
            &workspace_path,
            "same.txt".to_string(),
            "content".to_string(),
            Some(true),
            None,
        )
        .await;

        assert!(result.is_ok());
        let dto = result.unwrap();
        assert!(!dto.created);
        assert!(dto.skipped);
        assert_eq!(dto.bytes_written, 0);
        let written = fs::read_to_string(workspace.path().join("same.txt")).unwrap();
        assert_eq!(written, "content");
    }

    #[tokio::test]
    async fn test_write_nested_directories() {
        let workspace = setup_empty_workspace();
        let workspace_path = workspace.path().to_path_buf();

        let result = write_file_internal(
            &workspace_path,
            "a/b/c.txt".to_string(),
            "content".to_string(),
            Some(true),
            None,
        )
        .await;

        assert!(result.is_ok());
        assert!(!result.unwrap().skipped);
        let written = fs::read_to_string(workspace.path().join("a/b/c.txt")).unwrap();
        assert_eq!(written, "content");
    }

    #[tokio::test]
    async fn test_write_outside_workspace() {
        let workspace = setup_empty_workspace();
        let workspace_path = workspace.path().to_path_buf();

        let outside_path = workspace.path().parent().unwrap().join("outside.txt");

        let result = write_file_internal(
            &workspace_path,
            outside_path.to_string_lossy().to_string(),
            "content".to_string(),
            Some(true),
            None,
        )
        .await;

        assert!(matches!(
            result,
            Err(BackendError::FilesystemPathOutsideWorkspace { .. })
        ));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_write_nested_missing_path_through_external_symlink_is_rejected() {
        use std::os::unix::fs::symlink;

        let workspace = setup_empty_workspace();
        let outside = setup_empty_workspace();
        symlink(outside.path(), workspace.path().join("linked")).expect("create external symlink");

        let result = write_file_internal(
            workspace.path(),
            "linked/new/nested.txt".to_string(),
            "must not escape".to_string(),
            Some(true),
            None,
        )
        .await;

        assert!(matches!(
            result,
            Err(BackendError::FilesystemPathOutsideWorkspace { .. })
        ));
        assert!(!outside.path().join("new/nested.txt").exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_write_uses_the_checked_parent_when_it_is_replaced_by_an_external_symlink() {
        use std::os::unix::fs::symlink;

        let workspace = setup_empty_workspace();
        let outside = setup_empty_workspace();
        let parent = workspace.path().join("parent");
        fs::create_dir(&parent).expect("create original parent");
        let target = parent
            .canonicalize()
            .expect("canonical parent")
            .join("guarded.txt");
        let reached = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        install_write_before_revalidation_hook(target, reached.clone(), release.clone());

        let workspace_path = workspace.path().to_path_buf();
        let mut write = tokio::spawn(async move {
            write_file_internal_with_revision(
                &workspace_path,
                "parent/guarded.txt".to_string(),
                "must stay confined".to_string(),
                Some(true),
                None,
                Some(EXPECTED_REVISION_ABSENT),
            )
            .await
        });

        tokio::select! {
            _ = reached.wait() => {}
            result = &mut write => panic!("write finished before the race hook: {result:?}"),
            _ = tokio::time::sleep(Duration::from_secs(5)) => {
                panic!("write did not reach the race hook")
            }
        }
        fs::rename(&parent, workspace.path().join("parent-original"))
            .expect("move validated parent");
        symlink(outside.path(), &parent).expect("replace parent with external symlink");
        release.wait().await;

        // The write publishes through the parent handle that was checked, so
        // it lands in the moved original directory and never follows the link.
        write
            .await
            .expect("write task")
            .expect("write through checked parent");
        assert!(!outside.path().join("guarded.txt").exists());
        assert_eq!(
            fs::read_to_string(workspace.path().join("parent-original/guarded.txt")).unwrap(),
            "must stay confined"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_write_readonly_directory() {
        use std::os::unix::fs::PermissionsExt;

        let workspace = setup_empty_workspace();
        let workspace_path = workspace.path().to_path_buf();

        let readonly_dir = workspace.path().join("readonly");
        fs::create_dir_all(&readonly_dir).unwrap();
        fs::set_permissions(&readonly_dir, fs::Permissions::from_mode(0o555)).unwrap();

        let result = write_file_internal(
            &workspace_path,
            "readonly/file.txt".to_string(),
            "content".to_string(),
            Some(true),
            None,
        )
        .await;

        assert!(matches!(
            result,
            Err(BackendError::FilesystemPermissionDenied { .. }) | Err(BackendError::Io { .. })
        ));

        fs::set_permissions(&readonly_dir, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[tokio::test]
    async fn test_list_dir_empty() {
        let workspace = setup_empty_workspace();
        let workspace_path = workspace.path().to_path_buf();

        let result =
            list_dir_internal(&workspace_path, ".".to_string(), None, None, None, None).await;

        assert!(result.is_ok());
        assert!(result.unwrap().is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_list_dir_zero_depth_rejects_unreadable_root() {
        if unsafe { libc::geteuid() } == 0 {
            eprintln!("Skipping unreadable-root check: root can bypass directory permissions");
            return;
        }

        let workspace = setup_empty_workspace();
        let selected = setup_empty_workspace();
        let original_permissions = fs::metadata(selected.path()).unwrap().permissions();
        struct RestorePermissions<'a>(&'a Path, fs::Permissions);
        impl Drop for RestorePermissions<'_> {
            fn drop(&mut self) {
                fs::set_permissions(self.0, self.1.clone())
                    .expect("restore test directory permissions");
            }
        }
        let _restore = RestorePermissions(selected.path(), original_permissions);
        fs::set_permissions(selected.path(), fs::Permissions::from_mode(0o000)).unwrap();
        assert_eq!(
            fs::read_dir(selected.path()).unwrap_err().kind(),
            std::io::ErrorKind::PermissionDenied,
            "fixture must deny directory access for the current user"
        );

        let result = list_dir_internal(
            selected.path(),
            selected.path().to_string_lossy().into_owned(),
            Some(true),
            None,
            Some(0),
            Some(true),
        )
        .await;

        assert!(
            matches!(result, Err(BackendError::FilesystemPermissionDenied { .. })),
            "unreadable selected directory was accepted: {result:?}"
        );
    }

    #[tokio::test]
    async fn test_list_dir_zero_depth_accepts_empty_and_large_selected_roots() {
        let workspace = setup_empty_workspace();
        let selected = setup_empty_workspace();
        for populated in [false, true] {
            if populated {
                // An access probe must not consume the directory listing budget.
                for index in 0..=DIRECTORY_LIST_LIMIT {
                    fs::write(selected.path().join(format!("entry-{index}")), b"").unwrap();
                }
            }
            let entries = list_dir_internal(
                selected.path(),
                selected.path().to_string_lossy().into_owned(),
                Some(true),
                Some(true),
                Some(0),
                Some(true),
            )
            .await
            .expect("readable selected directory should pass the access probe");
            assert!(
                entries.is_empty(),
                "zero depth must not expose child entries"
            );
        }
    }

    #[tokio::test]
    async fn test_list_dir_zero_depth_preserves_path_errors() {
        let workspace = setup_empty_workspace();
        fs::write(workspace.path().join("file.txt"), b"content").unwrap();
        for path in ["missing", "file.txt"] {
            let result = list_dir_internal(
                workspace.path(),
                path.to_string(),
                Some(true),
                None,
                Some(0),
                Some(true),
            )
            .await;
            match path {
                "missing" => assert!(matches!(
                    result,
                    Err(BackendError::FilesystemNotFound { .. })
                )),
                _ => assert!(matches!(result, Err(BackendError::FilesystemIsFile { .. }))),
            }
        }
        let outside = setup_empty_workspace();
        let result = list_dir_internal(
            workspace.path(),
            outside.path().to_string_lossy().into_owned(),
            Some(true),
            None,
            Some(0),
            Some(false),
        )
        .await;
        assert!(matches!(
            result,
            Err(BackendError::FilesystemPathOutsideWorkspace { .. })
        ));
    }

    #[test]
    fn test_directory_list_safety_limit_is_fail_closed() {
        assert!(ensure_directory_list_within_limit(DIRECTORY_LIST_LIMIT, true).is_ok());
        let recursive_error =
            ensure_directory_list_within_limit(DIRECTORY_LIST_LIMIT + 1, true).unwrap_err();
        assert!(recursive_error.to_string().contains("recursion depth"));

        let shallow_error =
            ensure_directory_list_within_limit(DIRECTORY_LIST_LIMIT + 1, false).unwrap_err();
        assert!(shallow_error.to_string().contains("Narrow the path"));
    }

    #[tokio::test]
    async fn test_list_dir_with_files() {
        let workspace = setup_test_workspace();
        let workspace_path = workspace.path().to_path_buf();

        let result =
            list_dir_internal(&workspace_path, ".".to_string(), None, None, None, None).await;

        assert!(result.is_ok());
        let entries = result.unwrap();
        let names: HashSet<String> = entries.into_iter().map(|e| e.name).collect();

        for expected in [
            "sample.txt",
            "main.rs",
            "script.js",
            "subdir",
            "binary.bin",
            "empty.txt",
        ] {
            assert!(names.contains(expected));
        }
    }

    #[tokio::test]
    async fn test_list_dir_outside_workspace() {
        let workspace = setup_empty_workspace();
        let workspace_path = workspace.path().to_path_buf();

        let outside_dir = workspace.path().parent().unwrap().join("outside_dir");
        fs::create_dir_all(&outside_dir).unwrap();

        let result = list_dir_internal(
            &workspace_path,
            outside_dir.to_string_lossy().to_string(),
            None,
            None,
            None,
            None,
        )
        .await;

        assert!(matches!(
            result,
            Err(BackendError::FilesystemPathOutsideWorkspace { .. })
        ));

        let _ = fs::remove_dir_all(&outside_dir);
    }

    #[tokio::test]
    async fn test_list_dir_recursive_and_hidden() {
        let workspace = setup_empty_workspace();
        let workspace_path = workspace.path().to_path_buf();

        fs::create_dir_all(workspace.path().join("a/b")).unwrap();
        fs::write(workspace.path().join("a/b/file.txt"), "content").unwrap();
        fs::write(workspace.path().join(".hidden"), "hidden").unwrap();

        let result = list_dir_internal(
            &workspace_path,
            ".".to_string(),
            Some(true),
            Some(false),
            None,
            None,
        )
        .await
        .unwrap();

        assert!(result.iter().any(|e| e.name == "file.txt"));
        assert!(!result.iter().any(|e| e.name == ".hidden"));

        let result_include_hidden = list_dir_internal(
            &workspace_path,
            ".".to_string(),
            Some(true),
            Some(true),
            None,
            None,
        )
        .await
        .unwrap();

        assert!(result_include_hidden.iter().any(|e| e.name == ".hidden"));
    }

    #[tokio::test]
    async fn test_list_dir_ignores_default_dirs() {
        let workspace = setup_empty_workspace();
        let workspace_path = workspace.path().to_path_buf();

        fs::create_dir_all(workspace.path().join("node_modules")).unwrap();
        fs::write(workspace.path().join("node_modules/ignored.txt"), "x").unwrap();

        let result = list_dir_internal(
            &workspace_path,
            ".".to_string(),
            Some(true),
            None,
            None,
            None,
        )
        .await
        .unwrap();

        assert!(!result
            .iter()
            .any(|e| e.relative_path.contains("node_modules")));
    }

    #[tokio::test]
    async fn test_list_dir_on_file_returns_error() {
        let workspace = setup_test_workspace();
        let workspace_path = workspace.path().to_path_buf();

        let result = list_dir_internal(
            &workspace_path,
            "sample.txt".to_string(),
            None,
            None,
            None,
            None,
        )
        .await;

        assert!(matches!(result, Err(BackendError::FilesystemIsFile { .. })));
    }

    #[tokio::test]
    async fn test_stat_file_and_directory() {
        let workspace = setup_test_workspace();
        let workspace_path = workspace.path().to_path_buf();

        let file_stat = stat_internal(&workspace_path, "sample.txt".to_string())
            .await
            .unwrap();
        assert_eq!(file_stat.kind, "file");

        let dir_stat = stat_internal(&workspace_path, "subdir".to_string())
            .await
            .unwrap();
        assert_eq!(dir_stat.kind, "directory");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_stat_symlink() {
        use std::os::unix::fs::symlink;

        let workspace = setup_empty_workspace();
        let workspace_path = workspace.path().to_path_buf();

        let target = workspace.path().join("target.txt");
        fs::write(&target, "content").unwrap();
        let link = workspace.path().join("link.txt");
        symlink(&target, &link).unwrap();

        let stat = stat_internal(&workspace_path, "link.txt".to_string())
            .await
            .unwrap();
        assert!(stat.is_symlink);
        assert_eq!(stat.kind, "symlink");
    }

    #[tokio::test]
    async fn test_delete_refuses_the_workspace_root() {
        let workspace = setup_empty_workspace();
        let result = delete_path_internal_unlocked(
            workspace.path(),
            workspace.path().to_string_lossy().to_string(),
            Some(true),
        )
        .await;

        assert!(matches!(
            result,
            Err(BackendError::FilesystemInvalidPath { .. })
        ));
        assert!(workspace.path().is_dir());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_delete_symlink_removes_only_the_link() {
        use std::os::unix::fs::symlink;

        let workspace = setup_empty_workspace();
        let target = workspace.path().join("target.txt");
        let link = workspace.path().join("link.txt");
        fs::write(&target, "keep me").unwrap();
        symlink(&target, &link).unwrap();

        delete_path_internal_unlocked(workspace.path(), "link.txt".to_string(), None)
            .await
            .unwrap();

        assert!(!link.exists());
        assert_eq!(fs::read_to_string(target).unwrap(), "keep me");
    }

    #[tokio::test]
    async fn test_stat_nonexistent() {
        let workspace = setup_empty_workspace();
        let workspace_path = workspace.path().to_path_buf();

        let result = stat_internal(&workspace_path, "missing.txt".to_string()).await;

        assert!(matches!(
            result,
            Err(BackendError::FilesystemNotFound { .. })
        ));
    }
}
