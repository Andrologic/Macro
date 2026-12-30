//! Read a published version without compiling it or observing a host.
use argentic_runtime::source::OpenedSource;

/// Same limit as the Desktop version importer and the publication contract.
pub const MAX_ARCHIVE_BYTES: usize = 512 * 1024 * 1024;

/// Archive refusals do not expose source paths or Argentic diagnostics.
#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum VersionError {
    /// The archive or its inventory could not be verified.
    #[error("Invalid version archive")]
    InvalidArchive,
    /// An import may contain history, a published version may not.
    #[error("Unexpected version history")]
    UnexpectedHistory,
}

/// Open the exact staged bytes, never a project path or standalone document.
/// The caller verifies the transfer digest separately. The compiler uses
/// `source_sha256()` on the returned source.
pub fn open_version(bytes: &[u8]) -> Result<OpenedSource, VersionError> {
    if bytes.len() > MAX_ARCHIVE_BYTES {
        return Err(VersionError::InvalidArchive);
    }
    let source =
        OpenedSource::open_archive_bytes(bytes).map_err(|_| VersionError::InvalidArchive)?;

    // Argentic verifies a comment-free ZIP32 with exactly archive.json, the
    // selected project files and optionally history.bundle. It discards the
    // history flag. Read only the already verified footer's member count.
    let footer = bytes
        .last_chunk::<22>()
        .ok_or(VersionError::InvalidArchive)?;
    let members = u16::from_le_bytes([footer[10], footer[11]]) as usize;
    let files = source
        .selected_files()
        .ok_or(VersionError::InvalidArchive)?
        .len();
    if members != files + 1 {
        return Err(VersionError::UnexpectedHistory);
    }
    Ok(source)
}

/// Encode the offline reference project for host inspection tests.
#[cfg(any(test, feature = "reference"))]
pub fn reference_archive() -> Vec<u8> {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/fixtures/macro-server/project");
    let mut bytes = Vec::new();
    OpenedSource::open_path(&path)
        .unwrap()
        .write_archive(&mut bytes)
        .unwrap();
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    #[test]
    fn version_identity_comes_from_the_assembled_source() {
        let bytes = reference_archive();
        let source = open_version(&bytes).unwrap();
        assert_eq!(
            source.source_sha256(),
            format!("{:x}", Sha256::digest(source.authored_json()))
        );
        assert_ne!(
            source.source_sha256(),
            format!("{:x}", Sha256::digest(&bytes))
        );
        assert_eq!(
            open_version(source.authored_json().as_bytes()).err(),
            Some(VersionError::InvalidArchive)
        );
    }

    #[test]
    fn rejects_damaged_archive() {
        let mut bytes = reference_archive();
        bytes.truncate(bytes.len() - 1);
        assert_eq!(
            open_version(&bytes).err(),
            Some(VersionError::InvalidArchive)
        );
    }
}
