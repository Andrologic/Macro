//! Move one completed run's private folder out of a stopped space. Keep the
//! original launch record, receipt and retained version. Never walk its contents.
use super::{
    backup::check_destination, files, last_restore, with_database, RecoveryError, Result, DATABASE,
};
use crate::{
    database, deployment::WORKING_FOLDERS, identity::check_private_directory, lock::LockedSpace,
};
use std::{path::Path, sync::Arc};

pub async fn archive_run(
    space: LockedSpace,
    account: &crate::host::Account,
    run: &str,
    destination: &Path,
) -> Result<()> {
    let space = Arc::new(space);
    let context = space.context();
    let root = context.root();
    let target = check_destination(root, destination)?;
    if target.as_os_str() != destination.as_os_str() {
        return Err(RecoveryError::InvalidDestination);
    }
    let parent = destination
        .parent()
        .ok_or(RecoveryError::InvalidDestination)?;
    check_private_directory(parent, context.uid())
        .map_err(|_| RecoveryError::InvalidDestination)?;
    if database::inspect(&space).await?.is_empty() {
        return Err(RecoveryError::InvalidRequest);
    }
    let folder = with_database(&space, &root.join(DATABASE), true, async |db| {
        if last_restore(db).await?.is_some_and(|last| !last.finished) {
            return Err(RecoveryError::UnfinishedRestore);
        }
        let folder: Option<String> = sqlx::query_scalar(
            "SELECT l.working_folder FROM architect_launch_runs l
             JOIN server_runs s ON s.system_id = l.system_id
             WHERE l.system_id = ? AND s.ended_at_ms IS NOT NULL AND l.owns_working_folder = 1
               AND EXISTS (SELECT 1 FROM server_space WHERE singleton = 1 AND hold = 'none'
                           AND relay_origin = ? AND account_id = ?)
               AND NOT EXISTS (SELECT 1 FROM engine_flow030_owners o
                               WHERE o.system_id = l.system_id AND o.status = 'live')
               AND NOT EXISTS (SELECT 1 FROM architect_launch_runs other
                               WHERE other.working_folder = l.working_folder AND other.system_id <> l.system_id)"
        ).bind(run).bind(&account.relay_origin).bind(&account.account_id).fetch_optional(db).await?;
        folder.ok_or(RecoveryError::InvalidRequest)
    }).await?;
    let folders = root.join("data").join(WORKING_FOLDERS);
    let source = Path::new(&folder);
    if source.parent() != Some(&folders)
        || !source
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("run-"))
    {
        return Err(RecoveryError::InvalidRequest);
    }
    check_private_directory(&folders, context.uid())?;
    check_private_directory(source, context.uid())?;
    files::rename_new(source, destination)?;
    files::sync_directory(parent)?;
    files::sync_directory(&folders)?;
    Ok(())
}
