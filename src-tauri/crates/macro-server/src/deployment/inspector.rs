//! Offline inspection of a staged publication.
use super::{Inspection, ReceivedVersion, VersionInspector};
use crate::connect::{Check, Code};
use macro_engine::inspection::{open_version, VersionError, MAX_ARCHIVE_BYTES};
use std::{fs::OpenOptions, io::Read, os::unix::fs::OpenOptionsExt, path::Path};

const INTEGRITY: Code = Code("integrity_failed");
const VALIDATION: Code = Code("validation_failed");

/// Checks version archives. Publication remains unavailable until the shared
/// settings and launch checks can establish the complete requirements.
pub struct ArchiveInspector;

impl VersionInspector for ArchiveInspector {
    async fn inspect(&self, version: ReceivedVersion<'_>) -> Check<Inspection> {
        let archive = version.archive.to_owned();
        tokio::task::spawn_blocking(move || {
            let bytes = read_archive(&archive)?;
            open_version(&bytes).map_err(|error| match error {
                VersionError::InvalidArchive => INTEGRITY,
                VersionError::UnexpectedHistory => VALIDATION,
            })?;
            // Desktop owns MacroSettings and LaunchFields. Without those checks
            // we cannot interpret the inputs or prove an empty set of needs.
            Err(VALIDATION)
        })
        .await
        .map_err(|_| Code("unavailable"))?
    }
}

fn read_error(error: std::io::Error) -> Code {
    use std::io::ErrorKind;
    match error.kind() {
        ErrorKind::NotFound | ErrorKind::UnexpectedEof => INTEGRITY,
        _ if error.raw_os_error() == Some(libc::ELOOP) => INTEGRITY,
        _ => Code("unavailable"),
    }
}

fn read_archive(path: &Path) -> Check<Vec<u8>> {
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(read_error)?;
    let metadata = file.metadata().map_err(read_error)?;
    if !metadata.is_file() || metadata.len() > MAX_ARCHIVE_BYTES as u64 {
        return Err(INTEGRITY);
    }
    let mut bytes = vec![0; metadata.len() as usize];
    file.read_exact(&mut bytes).map_err(read_error)?;
    if file.read(&mut [0]).map_err(read_error)? != 0 {
        return Err(INTEGRITY);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connect::identity::Usage;
    use serde_json::json;
    use std::{fs, os::unix::fs::symlink};

    async fn refusal(archive: &Path, settings: &Path) -> Code {
        ArchiveInspector
            .inspect(ReceivedVersion {
                archive,
                settings,
                configuration: &json!({"inputs": [], "connections": [], "start_message": null}),
                usage: Usage::Personal,
            })
            .await
            .unwrap_err()
    }

    #[tokio::test]
    async fn rejects_invalid_archives_and_non_regular_files() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("archive");
        let settings = dir.path().join("settings");
        assert_eq!(
            read_error(std::io::Error::from_raw_os_error(libc::EMFILE)),
            Code("unavailable")
        );
        fs::write(&archive, b"{}").unwrap();
        assert_eq!(refusal(&archive, &settings).await, INTEGRITY);
        assert_eq!(read_archive(dir.path()), Err(INTEGRITY));
        symlink(&archive, &settings).unwrap();
        assert_eq!(read_archive(&settings), Err(INTEGRITY));
        fs::File::create(&archive)
            .unwrap()
            .set_len(MAX_ARCHIVE_BYTES as u64 + 1)
            .unwrap();
        assert_eq!(read_archive(&archive), Err(INTEGRITY));
    }

    #[cfg(feature = "reference")]
    #[tokio::test]
    async fn valid_archive_alone_cannot_authorize_a_plan() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("archive");
        let settings = dir.path().join("settings");
        fs::write(&archive, macro_engine::inspection::reference_archive()).unwrap();
        fs::write(
            &settings,
            br#"{"schemaVersion":1,"hiddenAgentIds":[],"workingFolderMode":"perExecution"}"#,
        )
        .unwrap();
        assert_eq!(refusal(&archive, &settings).await, VALIDATION);
    }
}
