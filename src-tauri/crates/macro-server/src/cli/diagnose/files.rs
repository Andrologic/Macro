//! Checks and reads of private files. Nothing is created or changed.
use macro_server::identity::effective_uid;
use std::{fs::Metadata, io::ErrorKind, os::unix::fs::MetadataExt, path::Path};

pub(super) enum ReadError {
    /// Not the expected kind of file, or too large.
    Refused,
    Io,
}

/// Regular file of this user, in mode 0600 and without another name.
pub(super) fn is_private(metadata: &Metadata) -> bool {
    metadata.is_file()
        && metadata.uid() == effective_uid()
        && metadata.mode() & 0o7777 == 0o600
        && metadata.nlink() == 1
}

/// Whether a directory of the space is private. `None` if it does not exist.
pub(super) fn private_directory(path: &Path) -> Option<bool> {
    match path.symlink_metadata() {
        Err(error) if error.kind() == ErrorKind::NotFound => None,
        // The root was accepted as canonical, so only this name can be a link.
        found => Some(found.is_ok_and(|metadata| {
            metadata.is_dir()
                && metadata.uid() == effective_uid()
                && metadata.mode() & 0o7777 == 0o700
        })),
    }
}

/// Size of a private file. `None` if it does not exist.
pub(super) fn private_size(path: &Path) -> Result<Option<u64>, ReadError> {
    match path.symlink_metadata() {
        Ok(metadata) if is_private(&metadata) => Ok(Some(metadata.len())),
        Ok(_) => Err(ReadError::Refused),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(_) => Err(ReadError::Io),
    }
}
