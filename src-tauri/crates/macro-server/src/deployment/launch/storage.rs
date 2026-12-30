//! Disk used by the runs of a space: the size of one folder, the room left on the
//! volume and the copies that no run owns.
//!
//! Only an explicit offline command may move a finished run’s folder, or delete it
//! with its history.
use super::{refusal, Launches, ModelAccess, WORKING_FOLDERS};
use crate::{connect::producer::Clock, recovery::remove_tree};
use argentic_runtime::persistence::Result;
use sqlx::SqliteConnection;
use std::{
    collections::BTreeSet,
    ffi::{CString, OsStr, OsString},
    fs::{self, File},
    io::{self, ErrorKind},
    os::unix::ffi::OsStrExt,
    path::Path,
    sync::Arc,
};

/// Largest folder of one run.
pub(super) const MAX_FOLDER_BYTES: u64 = 256 * 1024 * 1024;
/// Files and directories in the folder of one run.
pub(super) const MAX_FOLDER_ENTRIES: usize = 10_000;
/// Largest file that one tool call of Argentic writes.
const MAX_WRITE_BYTES: u64 = 8 * 1024 * 1024;
/// Room that the runs leave on the volume, for SQLite, the vault and the machine.
pub const RESERVED_BYTES: u64 = 512 * 1024 * 1024;

/// Copies of the versions that Argentic executes, below its own root.
const SNAPSHOTS: &str = "agsdl-snapshots";
/// Also the prefix of the copies that Argentic has not finished.
const TEMPORARY: &str = ".tmp";

/// Whether one more write fits in the folder of a run and on its volume. Several
/// agents writing at once may each exceed the limit by one write.
pub(super) fn may_write(folder: &Path) -> io::Result<bool> {
    Ok(has_room(folder, RESERVED_BYTES)?
        && fits(
            folder,
            MAX_FOLDER_BYTES - MAX_WRITE_BYTES,
            MAX_FOLDER_ENTRIES,
        )?)
}

/// Stops at the first excess. Links count for themselves and are never followed.
fn fits(folder: &Path, bytes: u64, entries: usize) -> io::Result<bool> {
    let (mut size, mut count) = (0_u64, 0);
    let mut pending = vec![folder.to_owned()];
    while let Some(directory) = pending.pop() {
        for entry in fs::read_dir(directory)? {
            let entry = entry?;
            let metadata = entry.metadata()?;
            count += 1;
            if metadata.is_dir() {
                pending.push(entry.path());
            } else {
                size = size.saturating_add(metadata.len());
            }
            if size > bytes || count >= entries {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

/// Whether the volume keeps this many bytes for an ordinary account.
fn has_room(path: &Path, reserved: u64) -> io::Result<bool> {
    Ok(available_bytes(path)? >= reserved)
}

/// Space available to the service account, measured as for a departure.
pub fn available_bytes(path: &Path) -> io::Result<u64> {
    let path = CString::new(path.as_os_str().as_bytes())?;
    let mut found = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: the path is a valid C string and `found` a writable structure, both
    // for the duration of the call.
    if unsafe { libc::statvfs(path.as_ptr(), found.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the call succeeded, so it filled the structure.
    let found = unsafe { found.assume_init() };
    Ok(found.f_bavail.saturating_mul(found.f_frsize))
}

/// What the rows of the runs still refer to.
pub(crate) struct Owned {
    folders: BTreeSet<OsString>,
    snapshots: BTreeSet<OsString>,
}

impl Owned {
    pub(crate) async fn read(db: &mut SqliteConnection) -> sqlx::Result<Self> {
        let rows: Vec<(String, String)> = sqlx::query_as(
            "SELECT working_folder, retained_snapshot_id FROM architect_launch_runs",
        )
        .fetch_all(db)
        .await?;
        let mut owned = Self {
            folders: BTreeSet::new(),
            snapshots: BTreeSet::new(),
        };
        for (folder, snapshot) in rows {
            // By name, which is unique in the space, whatever the path of its root.
            let name = Path::new(&folder)
                .file_name()
                .ok_or_else(|| sqlx::Error::Decode("a run has no folder name".into()))?;
            owned.folders.insert(name.to_owned());
            owned.snapshots.insert(snapshot.into());
        }
        Ok(owned)
    }
}

/// Remove what an interrupted or refused start left, and the files of a deleted run.
/// The caller excludes a start in progress, which owns files before its row. Go on
/// after a failure and return the first one. The next pass tries again.
pub(crate) fn sweep(data: &Path, engine: &Path, owned: &Owned) -> io::Result<usize> {
    let mut removed = 0;
    let mut failure = Ok(());
    let mut note = |result: io::Result<()>| match result {
        Ok(()) => removed += 1,
        Err(error) if failure.is_ok() => failure = Err(error),
        Err(_) => {}
    };
    let folders = data.join(WORKING_FOLDERS);
    for name in directories(&folders)? {
        if name.as_bytes().starts_with(b"run-") && !owned.folders.contains(&name) {
            note(remove_tree(&folders.join(name)));
        }
    }
    let snapshots = engine.join(SNAPSHOTS);
    // Sorted: the temporary copies come first, which frees their names.
    for name in directories(&snapshots)? {
        let path = snapshots.join(&name);
        if name.as_bytes().starts_with(TEMPORARY.as_bytes()) {
            note(remove_tree(&path));
        } else if is_snapshot(&name) && !owned.snapshots.contains(&name) {
            note(discard(&snapshots, &path, &name));
        }
    }
    failure.map(|()| removed)
}

/// Argentic reuses any copy that has its final name. Give it another one first, so
/// that a stop during the removal never leaves an incomplete copy to a later run.
fn discard(parent: &Path, path: &Path, name: &OsStr) -> io::Result<()> {
    let mut hidden = OsString::from(format!("{TEMPORARY}-"));
    hidden.push(name);
    let hidden = parent.join(hidden);
    fs::rename(path, &hidden)?;
    File::open(parent)?.sync_all()?;
    remove_tree(&hidden)
}

/// Real directories directly below `parent`, which may be missing but not a link.
fn directories(parent: &Path) -> io::Result<BTreeSet<OsString>> {
    match parent.symlink_metadata() {
        Ok(metadata) if metadata.is_dir() => {}
        Ok(_) => return Err(ErrorKind::InvalidInput.into()),
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(BTreeSet::new()),
        Err(error) => return Err(error),
    }
    let mut found = BTreeSet::new();
    for entry in fs::read_dir(parent)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            found.insert(entry.file_name());
        }
    }
    Ok(found)
}

fn is_snapshot(name: &OsStr) -> bool {
    name.len() == 64 && name.as_bytes().iter().all(u8::is_ascii_hexdigit)
}

impl<M, C> Launches<M, C>
where
    M: ModelAccess + 'static,
    C: Clock + Send + Sync + 'static,
{
    /// Remove the run folders and the copies of versions that no recorded run owns.
    /// Every recorded run keeps its own, finished or not. To call at regular
    /// intervals. Return the number of directories removed.
    pub async fn purge(self: &Arc<Self>) -> Result<usize> {
        let this = self.clone();
        // A caller that stops waiting must not release the lock during a removal.
        tokio::spawn(async move { this.purge_unowned().await })
            .await
            .map_err(|_| unavailable())?
    }

    async fn purge_unowned(&self) -> Result<usize> {
        // A start owns its folder and its copy before it has a row.
        let _starting = self.starting.lock().await;
        let mut db = self.store.pool().acquire().await?;
        let owned = Owned::read(&mut db).await?;
        drop(db);
        let data = self.space.root().as_path().to_owned();
        let engine = self.space.engine_root().as_path().to_owned();
        tokio::task::spawn_blocking(move || sweep(&data, &engine, &owned))
            .await
            .map_err(|_| unavailable())?
            .map_err(|_| unavailable())
    }

    /// Refuse a start that could fill the volume. Runs in progress go on, without
    /// writing in their folder any more.
    pub(super) fn check_room(&self) -> Result<()> {
        match has_room(self.space.root().as_path(), RESERVED_BYTES) {
            Ok(true) => Ok(()),
            Ok(false) => Err(refusal("resource_limit", "storage")),
            Err(_) => Err(unavailable()),
        }
    }
}

fn unavailable() -> argentic_runtime::persistence::dto::EngineFailure {
    refusal("unavailable", "storage")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    fn sparse(path: &Path, size: u64) {
        File::create(path).unwrap().set_len(size).unwrap();
    }

    #[test]
    fn a_folder_is_bounded_in_size_and_entries_without_following_links() {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("run-a");
        fs::create_dir_all(folder.join("nested")).unwrap();
        sparse(&root.path().join("outside"), 1000);
        symlink(root.path(), folder.join("link")).unwrap();
        let link = folder.join("link").symlink_metadata().unwrap().len();
        sparse(&folder.join("nested/report"), 100);
        assert!(fits(&folder, 100 + link, 4).unwrap());
        assert!(!fits(&folder, 99 + link, 4).unwrap());
        assert!(!fits(&folder, 100 + link, 3).unwrap());
        assert!(fits(&root.path().join("missing"), 100, 4).is_err());
    }

    #[test]
    fn the_volume_keeps_its_reserve() {
        let root = tempfile::tempdir().unwrap();
        assert!(has_room(root.path(), 0).unwrap());
        assert!(!has_room(root.path(), u64::MAX).unwrap());
        assert!(has_room(&root.path().join("missing"), 0).is_err());
    }

    #[test]
    fn only_what_no_run_owns_is_removed() {
        let root = tempfile::tempdir().unwrap();
        let (data, engine) = (root.path().join("data"), root.path().join("config"));
        let (kept, lost) = ("a".repeat(64), "b".repeat(64));
        let owned = Owned {
            folders: ["run-kept".into()].into(),
            snapshots: [OsString::from(&kept)].into(),
        };
        fs::create_dir_all(&data).unwrap();
        fs::create_dir_all(&engine).unwrap();
        assert_eq!(sweep(&data, &engine, &owned).unwrap(), 0);

        let folders = data.join(WORKING_FOLDERS);
        let snapshots = engine.join(SNAPSHOTS);
        let outside = root.path().join("outside");
        for path in [
            folders.join("run-kept"),
            folders.join("run-lost/nested"),
            folders.join("other"),
            snapshots.join(&kept),
            snapshots.join(&lost).join("project"),
            snapshots.join(format!(".tmp-{lost}")),
            snapshots.join(".tmpAbCdEf"),
            snapshots.join("unknown"),
            outside.clone(),
        ] {
            fs::create_dir_all(&path).unwrap();
            fs::write(path.join("file"), "content").unwrap();
        }
        symlink(&outside, folders.join("run-lost/link")).unwrap();
        symlink(&outside, folders.join("run-link")).unwrap();
        // Sealed, as the engine leaves them.
        for path in [snapshots.join(&lost).join("project"), snapshots.join(&lost)] {
            fs::set_permissions(path, fs::Permissions::from_mode(0o500)).unwrap();
        }

        assert_eq!(sweep(&data, &engine, &owned).unwrap(), 4);
        let names = |path: &Path| -> Vec<_> {
            let mut names: Vec<_> = fs::read_dir(path)
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect();
            names.sort();
            names
        };
        assert_eq!(names(&folders), ["other", "run-kept", "run-link"]);
        assert_eq!(names(&snapshots), [kept, "unknown".into()]);
        assert_eq!(names(&outside), ["file"]);
        assert_eq!(sweep(&data, &engine, &owned).unwrap(), 0);
    }

    #[test]
    fn a_linked_store_is_never_swept() {
        let root = tempfile::tempdir().unwrap();
        let outside = root.path().join("outside");
        fs::create_dir_all(outside.join("run-lost")).unwrap();
        symlink(&outside, root.path().join(WORKING_FOLDERS)).unwrap();
        let owned = Owned {
            folders: BTreeSet::new(),
            snapshots: BTreeSet::new(),
        };
        assert!(sweep(root.path(), root.path(), &owned).is_err());
        assert!(outside.join("run-lost").exists());
    }
}
