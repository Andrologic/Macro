//! Exclusive lock of a private root, held for the life of the process.
use crate::identity::{check_private_directory, ContextError, SpaceContext};
use macro_engine::{PrivateRoot, Space};
use std::{
    fs::{File, Metadata, OpenOptions, TryLockError},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    sync::Arc,
};

/// Never removed or replaced: a new inode would allow a second owner.
const LOCK_FILE: &str = "space.lock";

/// A space whose root belongs to this process until the value is dropped.
///
/// The engine directories are only reachable from here, so nothing below the
/// root is opened without the lock.
#[derive(Debug)]
pub struct LockedSpace {
    context: SpaceContext,
    /// The kernel releases the lock with this descriptor, even after a kill.
    /// The standard library opens it with `O_CLOEXEC`, so no tool inherits it.
    lock: Arc<File>,
}

impl SpaceContext {
    /// Take the lock without waiting, then check the root again.
    pub fn lock(self) -> Result<LockedSpace, ContextError> {
        let path = self.root().join(LOCK_FILE);
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            // `O_NONBLOCK` only matters if the path is a pipe or a device.
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&path)
            .map_err(|_| ContextError::InvalidLock)?;
        let locked = file.metadata().map_err(|_| ContextError::InvalidLock)?;
        if !is_private_file(&locked, self.uid()) {
            return Err(ContextError::InvalidLock);
        }
        file.try_lock().map_err(|error| match error {
            TryLockError::WouldBlock => ContextError::Locked,
            TryLockError::Error(_) => ContextError::InvalidLock,
        })?;
        // The root or the file may have been replaced before the lock was
        // held. The path must still lead to the locked inode.
        check_private_directory(self.root(), self.uid())?;
        let current = path
            .symlink_metadata()
            .map_err(|_| ContextError::InvalidLock)?;
        if (current.dev(), current.ino()) != (locked.dev(), locked.ino())
            || !is_private_file(&current, self.uid())
        {
            return Err(ContextError::InvalidLock);
        }
        Ok(LockedSpace {
            context: self,
            lock: Arc::new(file),
        })
    }
}

impl LockedSpace {
    /// Extend the lock lifetime without granting another right to open a store.
    #[must_use]
    pub fn retain_lock(&self) -> impl Send + Sync + 'static {
        Arc::clone(&self.lock)
    }

    /// Identity and root covered by the lock.
    pub fn context(&self) -> &SpaceContext {
        &self.context
    }

    /// Open the existing `data` and `config` directories as the shared engine
    /// type. The result must not outlive the lock.
    pub fn engine_space(&self) -> Result<Space, ContextError> {
        let open = |name| {
            let path = self.context.root().join(name);
            check_private_directory(&path, self.context.uid())?;
            PrivateRoot::open(path).map_err(|_| ContextError::InvalidRoot)
        };
        Ok(Space::new(self.context.space_id().into(), open("data")?)
            .with_engine_root(open("config")?))
    }
}

/// Regular file of `uid` with mode 0600 and no other name.
pub(crate) fn is_private_file(metadata: &Metadata, uid: u32) -> bool {
    metadata.is_file()
        && metadata.uid() == uid
        && metadata.mode() & 0o7777 == 0o600
        && metadata.nlink() == 1
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::{identity::*, support::*};
    use std::{
        fs,
        os::unix::fs::symlink,
        path::{Path, PathBuf},
        time::{Duration, Instant},
    };

    fn context(id: &str, root: impl Into<PathBuf>) -> SpaceContext {
        SpaceContext::open(
            ServerSpaceId::parse(id).unwrap(),
            root.into(),
            effective_uid(),
        )
        .unwrap()
    }

    #[track_caller]
    pub(crate) fn lock(id: &str, root: &Path) -> LockedSpace {
        lock_context(&context(id, root))
    }

    /// Only for fixtures with no live owner. Between fork and exec a child
    /// started by a parallel test can still hold the just-closed descriptor.
    /// Contention tests use SpaceContext::lock directly for immediate refusal.
    #[track_caller]
    pub(crate) fn lock_context(context: &SpaceContext) -> LockedSpace {
        let started = Instant::now();
        loop {
            match context.clone().lock() {
                Err(ContextError::Locked) if started.elapsed() < Duration::from_secs(1) => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                result => return result.unwrap(),
            }
        }
    }

    fn refusal(id: &str, root: &Path) -> ContextError {
        context(id, root).lock().unwrap_err()
    }

    #[test]
    fn the_context_gives_the_engine_only_its_own_directories() {
        let spaces = Spaces::new();
        let (a, b) = (spaces.create(A), spaces.create(B));
        fs::write(a.join("data/own.txt"), "a").unwrap();
        fs::write(b.join("data/private.txt"), "b").unwrap();
        symlink(b.join("data/private.txt"), a.join("data/link")).unwrap();

        let locked = context(A, &a).lock().unwrap();
        let space = locked.engine_space().unwrap();
        assert_eq!(space.id().as_str(), A);
        assert_eq!(space.root().as_path(), a.join("data"));
        assert_eq!(space.engine_root().as_path(), a.join("config"));

        assert!(space.root().resolve_existing("own.txt").is_ok());
        let missing = space.root().resolve_existing("missing").unwrap_err();
        let outside = format!("../../{B}/data/private.txt");
        for foreign in ["link", outside.as_str()] {
            assert_eq!(space.root().resolve_existing(foreign), Err(missing));
        }
    }

    #[test]
    fn engine_directories_are_checked_and_never_created() {
        for name in ["data", "config"] {
            let spaces = Spaces::new();
            let a = spaces.create(A);
            let directory = a.join(name);
            let locked = context(A, &a).lock().unwrap();
            assert!(locked.engine_space().is_ok());

            set_mode(&directory, 0o755);
            assert_eq!(locked.engine_space(), Err(ContextError::InvalidRoot));
            fs::remove_dir(&directory).unwrap();
            assert_eq!(locked.engine_space(), Err(ContextError::InvalidRoot));
            assert!(!directory.exists());
            symlink(spaces.create(B).join(name), &directory).unwrap();
            assert_eq!(locked.engine_space(), Err(ContextError::InvalidRoot));
        }
    }

    #[test]
    fn a_root_has_one_owner_at_a_time_and_spaces_are_independent() {
        let spaces = Spaces::new();
        let (a, b) = (spaces.create(A), spaces.create(B));
        let first = context(A, &a).lock().unwrap();
        let inode = fs::metadata(a.join(LOCK_FILE)).unwrap().ino();
        assert_eq!(refusal(A, &a), ContextError::Locked);
        assert!(context(B, &b).lock().is_ok());

        drop(first);
        // The file stays, and is locked again rather than recreated.
        let again = context(A, &a).lock().unwrap();
        assert_eq!(fs::metadata(a.join(LOCK_FILE)).unwrap().ino(), inode);
        assert_eq!(again.context().root(), a);
    }

    #[test]
    fn only_a_private_regular_lock_file_is_accepted() {
        let spaces = Spaces::new();
        let a = spaces.create(A);
        let lock = a.join(LOCK_FILE);
        let target = spaces.path().join("target");

        // A link must not create or lock its target.
        symlink(&target, &lock).unwrap();
        assert_eq!(refusal(A, &a), ContextError::InvalidLock);
        assert!(!target.exists());
        fs::remove_file(&lock).unwrap();

        fs::create_dir(&lock).unwrap();
        assert_eq!(refusal(A, &a), ContextError::InvalidLock);
        fs::remove_dir(&lock).unwrap();

        fs::write(&lock, "").unwrap();
        set_mode(&lock, 0o644);
        assert_eq!(refusal(A, &a), ContextError::InvalidLock);
        set_mode(&lock, 0o600);
        fs::hard_link(&lock, &target).unwrap();
        assert_eq!(refusal(A, &a), ContextError::InvalidLock);
        fs::remove_file(&target).unwrap();
        assert!(context(A, &a).lock().is_ok());
    }

    #[test]
    fn a_root_changed_after_the_first_check_is_refused() {
        let spaces = Spaces::new();
        let a = spaces.create(A);
        let moved = spaces.path().join("moved");

        let checked = context(A, &a);
        set_mode(&a, 0o750);
        assert_eq!(checked.lock().unwrap_err(), ContextError::InvalidRoot);
        set_mode(&a, 0o700);

        let checked = context(A, &a);
        fs::rename(&a, &moved).unwrap();
        symlink(&moved, &a).unwrap();
        assert_eq!(checked.lock().unwrap_err(), ContextError::InvalidRoot);
    }
}
