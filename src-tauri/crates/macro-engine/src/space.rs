use serde::{Deserialize, Serialize};
use std::{
    fmt,
    path::{Component, Path, PathBuf},
    str::FromStr,
};

/// Why a space identity or path was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SpaceError {
    /// The identifier does not follow the opaque format shared with Connect.
    #[error("The space identifier is invalid")]
    InvalidId,
    /// The private root is not an absolute path to an existing directory.
    #[error("The private root must be an absolute path to an existing directory")]
    InvalidRoot,
    /// The resource is missing or outside the space. Both cases look the same
    /// so that a refusal never reveals what exists in another space.
    #[error("The resource is unavailable in this space")]
    Unavailable,
}

/// Opaque identity of a private space, paired with exactly one Connect instance.
///
/// It follows Connect's `opaqueId` format. Compare it only for equality. It is
/// neither a permission nor a safe directory name.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct SpaceId(String);

impl SpaceId {
    /// Borrow the identifier exactly as it was supplied.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for SpaceId {
    type Error = SpaceError;

    fn try_from(value: String) -> Result<Self, SpaceError> {
        let valid = (8..=128).contains(&value.len())
            && value.starts_with(|first: char| first.is_ascii_alphanumeric())
            && value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte));
        valid.then_some(Self(value)).ok_or(SpaceError::InvalidId)
    }
}

impl FromStr for SpaceId {
    type Err = SpaceError;

    fn from_str(value: &str) -> Result<Self, SpaceError> {
        value.to_owned().try_into()
    }
}

impl From<SpaceId> for String {
    fn from(id: SpaceId) -> Self {
        id.0
    }
}

impl fmt::Display for SpaceId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Existing directory chosen explicitly by the host, with no default location.
///
/// Ownership, permissions and exclusive locking belong to the storage contract.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrivateRoot {
    path: PathBuf,
    canonical: PathBuf,
}

impl PrivateRoot {
    /// Open an existing directory without creating or changing anything.
    pub fn open(path: impl Into<PathBuf>) -> Result<Self, SpaceError> {
        let path = path.into();
        if !path.is_absolute() {
            return Err(SpaceError::InvalidRoot);
        }
        let canonical = path.canonicalize().map_err(|_| SpaceError::InvalidRoot)?;
        if !canonical.is_dir() {
            return Err(SpaceError::InvalidRoot);
        }
        Ok(Self { path, canonical })
    }

    /// Borrow the path as supplied, so existing Desktop paths stay unchanged.
    pub fn as_path(&self) -> &Path {
        &self.path
    }

    /// Resolve an existing relative path and refuse anything outside the root,
    /// including through symbolic links.
    ///
    /// This checks one path at one moment. It does not confine processes.
    pub fn resolve_existing(&self, relative: impl AsRef<Path>) -> Result<PathBuf, SpaceError> {
        let relative = relative.as_ref();
        let mut components = relative.components().peekable();
        if components.peek().is_none()
            || !components.all(|part| matches!(part, Component::Normal(_)))
        {
            return Err(SpaceError::Unavailable);
        }
        let target = self
            .path
            .join(relative)
            .canonicalize()
            .map_err(|_| SpaceError::Unavailable)?;
        target
            .starts_with(&self.canonical)
            .then_some(target)
            .ok_or(SpaceError::Unavailable)
    }
}

/// Identity and storage locations of the only space served by a host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Space {
    id: SpaceId,
    root: PrivateRoot,
    engine_root: PrivateRoot,
}

impl Space {
    /// Create a space whose engine files share its private root.
    pub fn new(id: SpaceId, root: PrivateRoot) -> Self {
        Self {
            id,
            engine_root: root.clone(),
            root,
        }
    }

    /// Keep engine files in a separate directory. Desktop needs this because
    /// its configuration and application data already have distinct locations.
    pub fn with_engine_root(mut self, root: PrivateRoot) -> Self {
        self.engine_root = root;
        self
    }

    /// Borrow the opaque identity of the space.
    pub fn id(&self) -> &SpaceId {
        &self.id
    }

    /// Borrow the root holding versions and execution folders.
    pub fn root(&self) -> &PrivateRoot {
        &self.root
    }

    /// Borrow the root passed to Argentic.
    pub fn engine_root(&self) -> &PrivateRoot {
        &self.engine_root
    }
}
