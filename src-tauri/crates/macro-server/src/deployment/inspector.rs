//! Offline inspection of a staged publication.
use super::{AgentCapability, Blocker, Inspection, ReceivedVersion, VersionInspector};
use crate::connect::{Check, Code};
use argentic_runtime::source::OpenedSource;
use macro_engine::inspection::{open_version, VersionError, MAX_ARCHIVE_BYTES};
use macro_engine::{
    requirements::{self, SourceRequirements, Usage as SourceUsage},
    settings::{DeploymentInput, DeploymentSettings, MAX_SETTINGS_BYTES},
};
use std::{fs::OpenOptions, io::Read, os::unix::fs::OpenOptionsExt, path::Path};

mod host;
pub use host::{HostInspector, HostModel};

const INTEGRITY: Code = Code("integrity_failed");
const VALIDATION: Code = Code("validation_failed");

/// Validate the version and its inputs offline, then block the plan. A valid
/// input does not imply that the host can supply a model, connection or
/// permission. [`HostInspector`] qualifies a version when the host can.
pub struct ArchiveInspector;

impl VersionInspector for ArchiveInspector {
    async fn inspect(&self, version: ReceivedVersion<'_>) -> Check<Inspection> {
        read_version(version, |OpenedVersion { needs, .. }| {
            // Without host capabilities, no inspected version can produce an
            // executable plan. Keep source diagnostics private.
            let (code, capability) = if needs.warnings.iter().any(|w| w.launch_blocker) {
                ("source_dependency", None)
            } else if needs
                .agents
                .values()
                .any(|a| a.usage == SourceUsage::Reachable)
            {
                ("model_unavailable", Some(AgentCapability::Models))
            } else {
                ("capability_unavailable", None)
            };
            Ok(Inspection::Blocked(vec![Blocker {
                code,
                capability,
                component: None,
                connection_id: None,
            }]))
        })
        .await
    }
}

/// Version whose archive, settings and inputs are valid.
struct OpenedVersion {
    source: OpenedSource,
    needs: SourceRequirements,
    settings: DeploymentSettings,
}

/// Open the received files and check the inputs before `decide` reads the needs.
async fn read_version(
    version: ReceivedVersion<'_>,
    decide: impl FnOnce(OpenedVersion) -> Check<Inspection> + Send + 'static,
) -> Check<Inspection> {
    let archive = version.archive.to_owned();
    let settings = version.settings.to_owned();
    let configuration = version.configuration.clone();
    tokio::task::spawn_blocking(move || {
        let bytes = read_file(&archive, MAX_ARCHIVE_BYTES)?;
        let source = open_version(&bytes).map_err(|error| match error {
            VersionError::InvalidArchive => INTEGRITY,
            VersionError::UnexpectedHistory => VALIDATION,
        })?;
        drop(bytes);
        let settings = DeploymentSettings::parse(&read_file(&settings, MAX_SETTINGS_BYTES)?)
            .map_err(|_| VALIDATION)?;
        let needs = requirements::inspect(&source).map_err(|_| VALIDATION)?;
        let schema =
            requirements::run_input_schema(&source, &needs.contract).map_err(|_| VALIDATION)?;
        let message = match configuration.get("start_message") {
            Some(serde_json::Value::Null) => None,
            Some(serde_json::Value::String(text)) => Some(text.as_str()),
            _ => return Err(VALIDATION),
        };
        let inputs: Vec<DeploymentInput> =
            serde_json::from_value(configuration["inputs"].clone()).map_err(|_| VALIDATION)?;
        settings
            .validate_entry(
                needs.entry_point.is_some(),
                schema.as_ref(),
                message,
                &inputs,
            )
            .map_err(|_| VALIDATION)?;
        decide(OpenedVersion {
            source,
            needs,
            settings,
        })
    })
    .await
    .map_err(|_| Code("unavailable"))?
}

fn read_error(error: std::io::Error) -> Code {
    use std::io::ErrorKind;
    match error.kind() {
        ErrorKind::NotFound | ErrorKind::UnexpectedEof => INTEGRITY,
        _ if error.raw_os_error() == Some(libc::ELOOP) => INTEGRITY,
        _ => Code("unavailable"),
    }
}

pub(super) fn read_file(path: &Path, limit: usize) -> Check<Vec<u8>> {
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(read_error)?;
    let metadata = file.metadata().map_err(read_error)?;
    if !metadata.is_file() || metadata.len() > limit as u64 {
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
                source: &json!({}),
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
        assert_eq!(read_file(dir.path(), MAX_ARCHIVE_BYTES), Err(INTEGRITY));
        symlink(&archive, &settings).unwrap();
        assert_eq!(read_file(&settings, MAX_SETTINGS_BYTES), Err(INTEGRITY));
        fs::File::create(&archive)
            .unwrap()
            .set_len(MAX_ARCHIVE_BYTES as u64 + 1)
            .unwrap();
        assert_eq!(read_file(&archive, MAX_ARCHIVE_BYTES), Err(INTEGRITY));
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
        let configuration = json!({"start_message":null,"connections":[],
            "inputs":[{"type":"number","key":"orders","value":"3"}]});
        let source = json!({});
        let inspect = || {
            ArchiveInspector.inspect(ReceivedVersion {
                archive: &archive,
                settings: &settings,
                configuration: &configuration,
                source: &source,
                usage: Usage::Invited,
            })
        };
        let Inspection::Blocked(blockers) = inspect().await.unwrap() else {
            panic!("a model has not been resolved");
        };
        assert_eq!(blockers[0].code, "model_unavailable");
        fs::write(&settings, b"{}").unwrap();
        assert_eq!(inspect().await.unwrap_err(), VALIDATION);
    }
}
