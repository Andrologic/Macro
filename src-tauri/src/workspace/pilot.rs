use super::metadata::{ProjectDto, WorkspaceState};
use crate::core::error::{BackendError, Result};
use serde_json::Value;
use std::collections::HashSet;
use std::path::Path;

pub(crate) fn get_project_by_id_from_primary(
    metadata_root: &Path,
    project_id: &str,
) -> Result<Option<ProjectDto>> {
    let primary_path = super::workspace_state_path(metadata_root);
    let bytes = std::fs::read(&primary_path).map_err(|error| BackendError::Filesystem {
        message: format!(
            "Failed to read the existing workspace state {}: {}",
            primary_path.display(),
            error
        ),
    })?;
    let (_, state) = parse_primary_state(&primary_path, &bytes)?;
    Ok(super::find_project_by_id_in_state(&state, project_id).cloned())
}

pub(crate) fn parse_primary_state(path: &Path, bytes: &[u8]) -> Result<(Value, WorkspaceState)> {
    let raw_state: Value = serde_json::from_slice(bytes).map_err(|error| {
        BackendError::Validation(format!(
            "Invalid primary workspace state format in {}: {}",
            path.display(),
            error
        ))
    })?;
    if !raw_state.is_object() {
        return Err(BackendError::Validation(format!(
            "Invalid primary workspace state format in {}: expected a JSON object.",
            path.display()
        )));
    }
    let state: WorkspaceState = serde_json::from_value(raw_state.clone()).map_err(|error| {
        BackendError::Validation(format!(
            "Invalid primary workspace state format in {}: {}",
            path.display(),
            error
        ))
    })?;
    let mut task_ids = HashSet::with_capacity(state.manual_features.len());
    for feature in &state.manual_features {
        if !task_ids.insert(feature.id.clone()) {
            return Err(BackendError::Validation(format!(
                "Duplicate manual feature id in primary workspace state: {}",
                feature.id
            )));
        }
    }
    Ok((raw_state, state))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    fn write_state(metadata_root: &Path, state: &WorkspaceState) -> Value {
        let value = serde_json::to_value(state).expect("serialize state");
        super::super::write_workspace_state_durably_sync(
            metadata_root,
            serde_json::to_string_pretty(&value)
                .expect("serialize raw state")
                .as_bytes(),
        )
        .expect("write state");
        value
    }

    #[test]
    fn primary_project_lookup_refuses_backup_recovery() {
        let temp = TempDir::new().expect("temp dir");
        let metadata_root = temp.path().join(".macro");
        fs::create_dir_all(&metadata_root).expect("metadata root");
        let state = WorkspaceState {
            standalone_projects: vec![super::super::build_project(
                "Project A",
                "",
                Some("project-a"),
                temp.path(),
                None,
            )],
            ..WorkspaceState::default()
        };
        let raw = write_state(&metadata_root, &state);
        fs::write(
            super::super::workspace_state_backup_path(&metadata_root),
            serde_json::to_vec_pretty(&raw).expect("serialize backup"),
        )
        .expect("write backup");
        let backup =
            fs::read(super::super::workspace_state_backup_path(&metadata_root)).expect("backup");

        fs::remove_file(super::super::workspace_state_path(&metadata_root))
            .expect("remove primary");
        let error = get_project_by_id_from_primary(&metadata_root, "project-a")
            .expect_err("missing primary must fail");
        assert!(error.to_string().contains("existing workspace state"));
        assert!(!super::super::workspace_state_path(&metadata_root).exists());
        assert_eq!(
            fs::read(super::super::workspace_state_backup_path(&metadata_root)).unwrap(),
            backup
        );

        fs::write(
            super::super::workspace_state_path(&metadata_root),
            b"{corrupt",
        )
        .expect("corrupt primary");
        let error = get_project_by_id_from_primary(&metadata_root, "project-a")
            .expect_err("corrupt primary must fail");
        assert!(error.to_string().contains("Invalid primary"));
        assert_eq!(
            fs::read(super::super::workspace_state_path(&metadata_root)).unwrap(),
            b"{corrupt"
        );
        assert_eq!(
            fs::read(super::super::workspace_state_backup_path(&metadata_root)).unwrap(),
            backup
        );
    }

    #[test]
    fn primary_project_lookup_returns_the_requested_project_without_rewriting_json() {
        let temp = TempDir::new().expect("temp dir");
        let metadata_root = temp.path().join(".macro");
        fs::create_dir_all(&metadata_root).expect("metadata root");
        let mut project_a = super::super::build_project(
            "Project A",
            "projects/a",
            Some("project-a"),
            temp.path(),
            None,
        );
        project_a.id = "project-a".to_string();
        let mut project_b = super::super::build_project(
            "Project B",
            "projects/b",
            Some("project-b"),
            temp.path(),
            None,
        );
        project_b.id = "project-b".to_string();
        let state = WorkspaceState {
            standalone_projects: vec![project_a, project_b],
            ..WorkspaceState::default()
        };
        let before = write_state(&metadata_root, &state);
        let before_bytes = fs::read(super::super::workspace_state_path(&metadata_root)).unwrap();

        let project = get_project_by_id_from_primary(&metadata_root, "project-b")
            .expect("primary project lookup")
            .expect("project b");

        assert_eq!(project.id, "project-b");
        assert_eq!(project.name, "Project B");
        assert_eq!(
            fs::read(super::super::workspace_state_path(&metadata_root)).unwrap(),
            before_bytes
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&before_bytes).unwrap(),
            before
        );
    }
}
