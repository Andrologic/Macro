//! Linux identity of a space and checks of its private root, as specified in
//! `docs/macro-server/spaces.md`. Nothing here creates, changes or locks a file.
use macro_engine::SpaceId;
use std::{
    fmt,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

/// Why a space cannot be opened. Messages never contain a path or an argument.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContextError {
    /// The identifier is not a server space identifier.
    InvalidId,
    /// The process runs as root.
    RootUser,
    /// The root is not named after the space.
    WrongSpace,
    /// The root or an engine directory has a wrong path, type, owner or mode.
    /// These cases look the same, so a refusal reveals nothing about the path.
    InvalidRoot,
    /// Another process owns the root.
    Locked,
    /// The lock file is not a private regular file, or was replaced.
    InvalidLock,
}

impl ContextError {
    /// Stable code from the space contract.
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidId | Self::RootUser | Self::WrongSpace => "SPACE_IDENTITY_MISMATCH",
            Self::InvalidRoot | Self::InvalidLock => "SPACE_ROOT_INVALID",
            Self::Locked => "SPACE_LOCKED",
        }
    }
}

impl fmt::Display for ContextError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidId => "the space identifier is invalid",
            Self::RootUser => "a space must not run as root",
            Self::WrongSpace => "the private root does not belong to this space",
            Self::InvalidRoot => {
                "the private root and its engine directories must be existing directories with \
                 a canonical path, owned by the current user, with mode 0700"
            }
            Self::Locked => "another process owns this space",
            Self::InvalidLock => {
                "the lock of the private root must be a regular file with a single name, owned \
                 by the current user, with mode 0600"
            }
        })
    }
}

impl std::error::Error for ContextError {}

/// Server identity of a space: exactly 26 characters from `[a-z2-7]`.
///
/// Unlike the engine's wider `SpaceId`, it is safe in a directory, account or
/// unit name. It is opaque and grants no right.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerSpaceId(String);

impl ServerSpaceId {
    /// Accept the exact format only, without trimming or changing case.
    pub fn parse(value: &str) -> Result<Self, ContextError> {
        let valid = value.len() == 26
            && value
                .bytes()
                .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'));
        valid
            .then(|| Self(value.to_owned()))
            .ok_or(ContextError::InvalidId)
    }

    /// Borrow the identifier.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl From<&ServerSpaceId> for SpaceId {
    fn from(id: &ServerSpaceId) -> Self {
        id.as_str()
            .parse()
            .expect("the engine format includes every server identifier")
    }
}

/// Effective user of this process, in the same user namespace as file owners.
pub fn effective_uid() -> u32 {
    extern "C" {
        fn geteuid() -> u32;
    }
    // SAFETY: POSIX `geteuid` takes no argument, touches no memory and cannot
    // fail. `uid_t` is `u32` on every Linux target.
    unsafe { geteuid() }
}

/// Identity and private root that passed the first startup step.
///
/// The checks describe one moment. [`SpaceContext::lock`] repeats them once it
/// holds the lock.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpaceContext {
    space_id: ServerSpaceId,
    root: PathBuf,
    uid: u32,
}

impl SpaceContext {
    /// Check the root of `space_id` for a process running as `uid`.
    pub fn open(space_id: ServerSpaceId, root: PathBuf, uid: u32) -> Result<Self, ContextError> {
        if uid == 0 {
            return Err(ContextError::RootUser);
        }
        // Compared before any access, so another space's root is never probed.
        if root.file_name() != Some(space_id.as_str().as_ref()) {
            return Err(ContextError::WrongSpace);
        }
        check_private_directory(&root, uid)?;
        Ok(Self {
            space_id,
            root,
            uid,
        })
    }

    /// Identity given to the process.
    pub fn space_id(&self) -> &ServerSpaceId {
        &self.space_id
    }

    /// Private root. Open nothing below it before [`Self::lock`].
    pub fn root(&self) -> &Path {
        &self.root
    }

    pub(crate) fn uid(&self) -> u32 {
        self.uid
    }
}

/// Require an absolute canonical directory owned by `uid` with mode 0700.
pub(crate) fn check_private_directory(path: &Path, uid: u32) -> Result<(), ContextError> {
    let check = || {
        // `Path` equality ignores `.` and repeated or trailing slashes, so the
        // raw strings are compared. This also refuses links in any component.
        let canonical = path.canonicalize().ok()?;
        let metadata = path.symlink_metadata().ok()?;
        (canonical.as_os_str() == path.as_os_str()
            && metadata.is_dir()
            && metadata.uid() == uid
            && metadata.mode() & 0o7777 == 0o700)
            .then_some(())
    };
    check().ok_or(ContextError::InvalidRoot)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::support::*;
    use std::{fs, os::unix::fs::symlink};

    fn open(id: &str, root: impl Into<PathBuf>) -> Result<SpaceContext, ContextError> {
        SpaceContext::open(ServerSpaceId::parse(id)?, root.into(), effective_uid())
    }

    #[test]
    fn only_the_exact_identifier_format_is_accepted() {
        for id in [A, B, "abcdefghijklmnopqrstuvwxyz", &"2".repeat(26)] {
            let id = ServerSpaceId::parse(id).unwrap();
            assert_eq!(SpaceId::from(&id).as_str(), id.as_str());
        }
        for id in [
            "",
            &A[1..],
            &format!("{A}a"),
            &A.to_uppercase(),
            &format!("{A}\n"),
            &format!("{}1", &A[1..]),
            &format!("{}8", &A[1..]),
            &format!("{}/", &A[1..]),
            &format!("{}.", &A[1..]),
            // 26 bytes, but not 26 ASCII characters.
            &format!("{}é", &A[2..]),
            // Valid for the engine only.
            "instance-demo",
        ] {
            assert_eq!(
                ServerSpaceId::parse(id),
                Err(ContextError::InvalidId),
                "{id:?}"
            );
        }
    }

    #[test]
    fn root_and_foreign_owners_are_refused() {
        let spaces = Spaces::new();
        let root = spaces.create(A);
        let id = ServerSpaceId::parse(A).unwrap();
        assert_eq!(
            SpaceContext::open(id.clone(), root.clone(), 0),
            Err(ContextError::RootUser)
        );
        assert_eq!(
            SpaceContext::open(id, root, effective_uid() + 1),
            Err(ContextError::InvalidRoot)
        );
    }

    #[test]
    fn the_root_must_be_named_after_the_space() {
        let spaces = Spaces::new();
        let b = spaces.create(B);
        for root in [b, spaces.path().join("missing"), "/".into(), "".into()] {
            assert_eq!(open(A, root), Err(ContextError::WrongSpace));
        }
    }

    #[test]
    fn the_root_must_be_an_absolute_canonical_path() {
        let spaces = Spaces::new();
        let a = spaces.create(A);
        let parent = spaces.path();
        symlink(parent, parent.join("alias")).unwrap();
        symlink(&a, parent.join(B)).unwrap();
        let text = a.to_str().unwrap();
        for root in [
            A.into(),
            format!("{text}/"),
            format!("{text}/."),
            format!("{}/./{A}", parent.display()),
            format!("{}//{A}", parent.display()),
            format!("{text}/../{A}"),
            format!("{}/alias/{A}", parent.display()),
        ] {
            assert_eq!(open(A, &root), Err(ContextError::InvalidRoot), "{root}");
        }
        assert_eq!(open(B, parent.join(B)), Err(ContextError::InvalidRoot));
    }

    #[test]
    fn the_root_must_be_an_existing_directory_with_the_exact_mode() {
        let spaces = Spaces::new();
        let a = spaces.create(A);
        for mode in [0o500, 0o701, 0o710, 0o750, 0o755, 0o777, 0o1700, 0o2700] {
            set_mode(&a, mode);
            assert_eq!(open(A, &a), Err(ContextError::InvalidRoot), "{mode:o}");
        }
        set_mode(&a, 0o700);
        assert!(open(A, &a).is_ok());

        let b = spaces.path().join(B);
        assert_eq!(open(B, &b), Err(ContextError::InvalidRoot));
        fs::write(&b, "").unwrap();
        set_mode(&b, 0o700);
        assert_eq!(open(B, &b), Err(ContextError::InvalidRoot));
    }
}
