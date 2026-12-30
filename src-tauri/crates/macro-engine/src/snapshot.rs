use argentic_runtime::persistence::{dto::EngineFailure, failure, Result};
use std::{fs, path::Path};
use walkdir::WalkDir;
fn storage_failure() -> EngineFailure {
    failure(
        "STORAGE",
        "launchResources",
        "The archive launch storage is unavailable",
    )
}

/// Reject overlap with the workspace before making the snapshot read-only.
pub fn seal_snapshot(project: &Path, workspace: &Path) -> Result<()> {
    let snapshot = project.parent().ok_or_else(storage_failure)?;
    if workspace.starts_with(snapshot) || snapshot.starts_with(workspace) {
        return Err(failure(
            "PERMISSION",
            "workingFolder",
            "Workspace overlaps private archive storage",
        ));
    }
    seal_snapshot_tree(snapshot)
}

/// Make an isolated snapshot tree read-only, rejecting links.
pub fn seal_snapshot_tree(snapshot: &Path) -> Result<()> {
    for item in WalkDir::new(snapshot)
        .contents_first(true)
        .follow_root_links(false)
    {
        let item = item.map_err(|_| storage_failure())?;
        let metadata = item
            .path()
            .symlink_metadata()
            .map_err(|_| storage_failure())?;
        if !metadata.is_file() && !metadata.is_dir() {
            return Err(storage_failure());
        }
        #[cfg(unix)]
        let permissions = {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            if metadata.is_file() && metadata.nlink() != 1 {
                return Err(storage_failure());
            }
            let executable = metadata.is_dir() || metadata.permissions().mode() & 0o111 != 0;
            fs::Permissions::from_mode(if executable { 0o500 } else { 0o400 })
        };
        #[cfg(not(unix))]
        let permissions = {
            let mut permissions = metadata.permissions();
            permissions.set_readonly(true);
            permissions
        };
        fs::set_permissions(item.path(), permissions).map_err(|_| storage_failure())?;
    }
    Ok(())
}
