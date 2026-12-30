//! Copy of a stopped space. The source is only read.
use super::{
    files,
    manifest::{self, blob, Encoded, Entry, Kind, Manifest, ROOTS},
    with_database, RecoveryError, Result, DATABASE, SIDECARS,
};
use crate::{database, error::SpaceError, lock::LockedSpace};
use sqlx::SqliteConnection;
use std::{
    fs,
    io::ErrorKind,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::Arc,
};

/// What a finished backup contains.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupReport {
    pub created_at_ms: i64,
    pub files: usize,
    pub bytes: u64,
    /// Paths of execution folders that could not be saved, relative to the root:
    /// pipes, sockets, too long paths and what a tool made unreadable.
    pub omitted: Vec<PathBuf>,
}

/// Save the database, the versions, the configuration and the execution folders
/// of a stopped space to `destination`, a new directory outside its root.
///
/// The backup is not encrypted and contains private data. It appears under its
/// final name once complete and durable. Pending migrations are not applied, so
/// that a backup taken before an update suits the previous version. The lock is
/// released on return.
pub async fn back_up(space: LockedSpace, destination: &Path) -> Result<BackupReport> {
    let space = Arc::new(space);
    let context = space.context();
    let destination = check_destination(context.root(), destination)?;
    // Refuses a foreign, damaged or unknown database without changing it.
    if database::inspect(&space).await?.is_empty() {
        return Err(SpaceError::InvalidStorage.into());
    }
    space.engine_space()?;
    let parent = destination
        .parent()
        .ok_or(RecoveryError::InvalidDestination)?;
    // Removed on every failure, and private from its creation.
    let work = tempfile::Builder::new()
        .prefix(".macro-space-backup-")
        .tempdir_in(parent)?;
    let mut manifest = Manifest::new(context.space_id(), context.root(), super::now_ms());

    let database = work.path().join("database");
    copy_database(&space, &database).await?;
    let backup = work.path().join("backup");
    files::create_private_directory(&backup)?;
    let contents = backup.join(manifest::FILES);
    files::create_private_directory(&contents)?;
    let mut report = BackupReport {
        created_at_ms: manifest.created_at_ms,
        files: 0,
        bytes: 0,
        omitted: Vec::new(),
    };
    for path in list(context.root(), &mut report.omitted)? {
        let source = if path == Path::new(DATABASE) {
            database.join("macro.db")
        } else {
            context.root().join(&path)
        };
        let target = contents.join(blob(manifest.entries.len()));
        let saved = if fits(context.root(), &path) {
            save(&source, &target)
        } else {
            Err(ErrorKind::InvalidFilename.into())
        };
        match saved {
            Ok(kind) => {
                if let Kind::File { size, .. } = &kind {
                    report.files += 1;
                    report.bytes += size;
                }
                manifest.entries.push(Entry {
                    path: Encoded(path),
                    kind,
                });
            }
            Err(error) => omit(path, error, &mut report.omitted)?,
        }
    }
    report.omitted.sort();
    manifest.omitted = report.omitted.iter().cloned().map(Encoded).collect();
    files::sync_directory(&contents)?;
    manifest.write(&backup)?;
    files::sync_directory(&backup)?;
    files::rename_new(&backup, &destination).map_err(|error| match error.kind() {
        ErrorKind::AlreadyExists => RecoveryError::InvalidDestination,
        _ => error.into(),
    })?;
    files::sync_directory(parent)?;
    Ok(report)
}

pub(super) fn check_destination(root: &Path, destination: &Path) -> Result<PathBuf> {
    let invalid = || RecoveryError::InvalidDestination;
    let name = destination.file_name().ok_or_else(invalid)?;
    let parent = destination
        .parent()
        .filter(|parent| parent.is_absolute())
        .and_then(|parent| parent.canonicalize().ok())
        .ok_or_else(invalid)?;
    let destination = parent.join(name);
    if parent.starts_with(root) || files::exists(&destination)? {
        return Err(invalid());
    }
    Ok(destination)
}

/// Copy the database with the changes that only its journal holds. Nobody
/// writes while the space is locked, so the files match each other. SQLite then
/// merges them in the copy, and the originals stay as they were.
async fn copy_database(space: &Arc<LockedSpace>, directory: &Path) -> Result<()> {
    files::create_private_directory(directory)?;
    let root = space.context().root();
    for name in [DATABASE, SIDECARS[0], SIDECARS[2]] {
        let source = root.join(name);
        if files::exists(&source)? {
            let file_name = source.file_name().expect("the names are constant");
            files::copy(
                files::open_regular(&source)?,
                &directory.join(file_name),
                0o600,
            )?;
        }
    }
    let copy = directory.join("macro.db");
    with_database(space, &copy, false, async |connection| {
        let mode: String = sqlx::query_scalar("PRAGMA journal_mode = DELETE")
            .fetch_one(&mut *connection)
            .await?;
        if mode != "delete" || !is_sound(connection).await? {
            return Err(SpaceError::InvalidStorage.into());
        }
        // Its root mixes two states. Saving it would hide that.
        match super::last_restore(connection).await? {
            Some(last) if !last.finished => Err(RecoveryError::UnfinishedRestore),
            _ => Ok(()),
        }
    })
    .await
}

/// Check the pages, the indexes and the references of a database.
pub(super) async fn is_sound(connection: &mut SqliteConnection) -> Result<bool> {
    let integrity: String = sqlx::query_scalar("PRAGMA integrity_check(1)")
        .fetch_one(&mut *connection)
        .await?;
    let orphan = sqlx::query("PRAGMA foreign_key_check")
        .fetch_optional(connection)
        .await?;
    Ok(integrity == "ok" && orphan.is_none())
}

/// List what to save, a directory always before its content.
fn list(root: &Path, omitted: &mut Vec<PathBuf>) -> Result<Vec<PathBuf>> {
    let mut found = Vec::new();
    let mut pending: Vec<PathBuf> = ROOTS.iter().map(PathBuf::from).collect();
    while let Some(directory) = pending.pop() {
        let entries = fs::read_dir(root.join(&directory)).and_then(|entries| {
            entries
                .map(|entry| entry.and_then(|entry| Ok((entry.file_name(), entry.file_type()?))))
                .collect::<std::io::Result<Vec<_>>>()
        });
        let entries = match entries {
            Ok(entries) => entries,
            Err(error) => {
                found.retain(|path| *path != directory);
                omit(directory, error, omitted)?;
                continue;
            }
        };
        for (name, kind) in entries {
            let path = directory.join(name);
            if manifest::is_excluded(&path) {
                continue;
            }
            if kind.is_dir() {
                pending.push(path.clone());
            }
            found.push(path);
        }
    }
    found.sort();
    Ok(found)
}

/// Whether a restoration can create this path in its staging directory, which
/// is deeper than the original.
fn fits(root: &Path, path: &Path) -> bool {
    let staged = super::restore::work_directory(root).join(path);
    staged.as_os_str().len() < libc::PATH_MAX as usize
}

fn save(source: &Path, target: &Path) -> std::io::Result<Kind> {
    let metadata = source.symlink_metadata()?;
    let mode = metadata.mode() & 0o700;
    if metadata.is_dir() {
        Ok(Kind::Directory { mode })
    } else if metadata.is_symlink() {
        let target = Encoded(fs::read_link(source)?);
        Ok(Kind::Link { target })
    } else if metadata.is_file() {
        let copied = files::copy(files::open_regular(source)?, target, 0o600)?;
        Ok(Kind::File {
            mode,
            size: copied.size,
            sha256: copied.sha256,
        })
    } else {
        Err(ErrorKind::InvalidInput.into())
    }
}

/// A tool may leave anything in its execution folder, and must not be able to
/// prevent backups. Everywhere else, an incomplete copy is a failure.
fn omit(path: PathBuf, error: std::io::Error, omitted: &mut Vec<PathBuf>) -> Result<()> {
    let expected = matches!(
        error.kind(),
        ErrorKind::PermissionDenied | ErrorKind::InvalidInput | ErrorKind::InvalidFilename
    );
    if !expected || !manifest::is_working_folder(&path) {
        return Err(error.into());
    }
    omitted.push(path);
    Ok(())
}
