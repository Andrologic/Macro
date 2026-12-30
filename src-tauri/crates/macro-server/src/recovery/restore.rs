//! Replacement of the data of a space by a backup.
//!
//! The new state is prepared in `staging/restore`, then `data` is exchanged in
//! one step. Before it, the previous state is intact. After it, the new database
//! is on hold and records an unfinished restoration, which [`resume_restore`]
//! completes from any point.
use super::{
    backup::is_sound,
    files,
    hold::{known_instances, FormerInstance},
    last_restore,
    manifest::{blob, Kind, Manifest, FILES, ROOTS},
    now_ms, with_database, RecoveryError, Result, DATABASE, RESTORE,
};
use crate::{
    database, error::SpaceError, identity::check_private_directory, lock::LockedSpace,
    migrations::MIGRATIONS, store::SpaceStore, vault::SpaceKey,
};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{Connection, SqliteConnection};
use std::{
    collections::BTreeSet,
    io::ErrorKind,
    os::unix::fs::symlink,
    path::{Path, PathBuf},
    sync::Arc,
};

/// Not restored, and unusable with the restored data.
const SECRETS: [&str; 2] = ["vault", "connect"];

/// What a restoration changed. Its receipt keeps the same content.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreReport {
    pub source_space_id: String,
    /// Everything done after this instant is unknown to the restored space.
    pub backup_created_at_ms: i64,
    pub restored_at_ms: i64,
    /// Whether the replaced database could be read. If not, `former_instances`
    /// only lists what the backup knows.
    pub previous_state_read: bool,
    /// Each one must be revoked before the hold ends.
    pub former_instances: Vec<FormerInstance>,
    /// Runs in progress in the backup. None of them continues.
    pub interrupted_runs: Vec<String>,
    /// Operations without a receipt in the backup. Their effect must be checked
    /// before any new attempt.
    pub uncertain_operations: Vec<String>,
    /// Whether the replaced data could be erased. If not, the next call of
    /// `resume_restore` tries again.
    #[serde(skip)]
    pub previous_data_removed: bool,
}

/// Replace the data of a stopped space by a backup, and put it on hold.
///
/// The target is either the space that was saved, or a new space of another
/// server, never started and still empty. Until the hold ends, the new space also
/// accepts another backup of the same source. A retired space must not reach this
/// function: the host keeps its root, its policy and its key out of reach.
///
/// The backup is fully checked before the first change. The replaced data, the
/// vault and the Connect identity are then erased: take a backup first to keep
/// the former. The lock is released on return.
pub async fn restore(space: LockedSpace, backup: &Path) -> Result<RestoreReport> {
    let space = Arc::new(space);
    let root = space.context().root();
    let backup = backup
        .canonicalize()
        .ok()
        .filter(|backup| !backup.starts_with(root))
        .ok_or(RecoveryError::InvalidBackup)?;
    match finish(&space).await {
        // A damaged or partial state is a reason to restore.
        Ok(_) | Err(RecoveryError::Space(SpaceError::InvalidStorage)) => {}
        Err(RecoveryError::UnfinishedRestore) => {
            // The stop may have come between the two renames of `config`.
            let config = root.join("config");
            if !files::exists(&config)? {
                files::create_private_directory(&config)?;
            }
        }
        Err(error) => return Err(error),
    }
    space.engine_space()?;
    let (manifest, sha256) = Manifest::read(&backup)?;
    let previous = inspect_target(&space, &manifest).await?;

    let work = work_directory(root);
    create_work(&space, &work)?;
    let prepared = async {
        extract(&backup, &manifest, &work, root)?;
        let database = work.join(DATABASE);
        let operation_id = with_database(&space, &database, false, async |connection| {
            prepare(connection, &space, &manifest, &sha256, previous).await
        })
        .await?;
        // A retry can leave a new preparation beside an older, unfinished DB.
        files::create_private(&marker(&work, &operation_id))?.sync_all()?;
        for name in ROOTS {
            files::sync_directory(&work.join(name))?;
        }
        files::sync_directory(&work)?;
        reach("prepared")?;
        files::exchange(&work.join("data"), &root.join("data"))?;
        Ok(())
    }
    .await;
    if let Err(error) = prepared {
        // Nothing was replaced yet.
        let _ = files::remove(&work);
        return Err(error);
    }
    finish(&space)
        .await?
        .ok_or(RecoveryError::UnfinishedRestore)
}

/// Complete a restoration that a stop interrupted, or clean up one that had not
/// replaced anything. Returns its report if there was one to complete.
///
/// Call it at every start, before `SpaceStore::open`. The lock is released on
/// return.
pub async fn resume_restore(space: LockedSpace) -> Result<Option<RestoreReport>> {
    finish(&Arc::new(space)).await
}

pub(super) fn work_directory(root: &Path) -> PathBuf {
    root.join("staging/restore")
}

/// Resume and open under the same exclusive lock, even between config renames.
pub async fn resume_and_open(space: LockedSpace, key: SpaceKey) -> Result<SpaceStore> {
    let space = Arc::new(space);
    finish(&space).await?;
    space.engine_space()?;
    let space = Arc::try_unwrap(space).map_err(|_| RecoveryError::UnfinishedRestore)?;
    Ok(SpaceStore::open(space, key).await?)
}

fn marker(work: &Path, operation_id: &str) -> PathBuf {
    work.join(files::sha256(operation_id.as_bytes()))
}

/// Everything after the exchange. Each step can be repeated.
async fn finish(space: &Arc<LockedSpace>) -> Result<Option<RestoreReport>> {
    let root = space.context().root();
    let work = work_directory(root);
    let database = root.join(DATABASE);
    let staging = root.join("staging");
    let uid = space.context().uid();
    for dir in [&staging, &work] {
        if files::exists(dir)? {
            check_private_directory(dir, uid)?;
        }
    }
    let found = database::inspect(space).await?;
    let last = if found.is_empty() {
        None
    } else {
        with_database(space, &database, true, async |db| last_restore(db).await).await?
    };
    let Some(last) = last.filter(|last| !last.finished) else {
        files::remove(&work)?;
        return Ok(None);
    };
    // Its absence means that something else removed the new configuration.
    if !files::exists(&marker(&work, &last.operation_id))? {
        return Err(RecoveryError::UnfinishedRestore);
    }
    let (config, new_config) = (root.join("config"), work.join("config"));
    if files::exists(&new_config)? {
        check_private_directory(&new_config, uid)?;
    } else {
        check_private_directory(&config, uid)?;
    }
    // The exchange may not be durable yet.
    files::sync_directory(&work)?;
    files::sync_directory(root)?;
    reach("exchanged")?;
    for name in SECRETS {
        files::remove(&root.join(name))?;
    }
    files::remove(&staging.join("publications"))?;
    files::sync_directory(&staging)?;
    reach("secrets")?;
    if files::exists(&new_config)? {
        if files::exists(&config)? {
            files::rename_new(&config, &work.join("previous-config"))?;
        }
        reach("config")?;
        files::rename_new(&new_config, &config)?;
    }
    files::sync_directory(&work)?;
    files::sync_directory(root)?;
    reach("installed")?;
    with_database(space, &database, false, async |connection| {
        sqlx::query("UPDATE server_operations SET state = 'succeeded' WHERE operation_id = ?")
            .bind(&last.operation_id)
            .execute(connection)
            .await?;
        Ok(())
    })
    .await?;
    reach("recorded")?;
    let mut report: RestoreReport =
        serde_json::from_value(last.receipt).map_err(|_| SpaceError::InvalidStorage)?;
    report.previous_data_removed = files::remove(&work).is_ok();
    Ok(Some(report))
}

/// What the replaced database knows, for the new one.
struct Previous {
    read: bool,
    held: bool,
    instances: Vec<FormerInstance>,
    clock_floor_ms: i64,
}

/// Check that the backup may enter this space, then read what must survive.
async fn inspect_target(space: &Arc<LockedSpace>, manifest: &Manifest) -> Result<Previous> {
    let context = space.context();
    let root = context.root();
    // A database of another space is refused here.
    let state = match database::inspect(space).await {
        Ok(found) => Some(found.is_empty()),
        Err(SpaceError::InvalidStorage) => None,
        Err(error) => return Err(error.into()),
    };
    let mut previous = Previous {
        held: false,
        read: state == Some(true),
        instances: Vec::new(),
        clock_floor_ms: 0,
    };
    let mut held_source = None;
    if state != Some(true) && super::has_private_database(space) {
        // Also after `InvalidStorage`: a version unknown to this binary, before
        // a return to the previous one, is still readable.
        let read = with_database(space, &root.join(DATABASE), true, async |connection| {
            let (owner, floor, held): (String, i64, bool) = sqlx::query_as(
                "SELECT space_id, clock_floor_ms, hold = 'restore' FROM server_space",
            )
            .fetch_one(&mut *connection)
            .await?;
            if owner != context.space_id().as_str() {
                return Err(SpaceError::ForeignDatabase.into());
            }
            let instances = known_instances(connection, false).await?;
            let last = last_restore(connection).await?.filter(|_| held);
            Ok((instances, floor, last))
        })
        .await;
        match read {
            Ok((instances, clock_floor_ms, last)) => {
                previous = Previous {
                    read: true,
                    held: last.is_some(),
                    instances,
                    clock_floor_ms,
                };
                held_source =
                    last.and_then(|last| Some(last.receipt["sourceSpaceId"].as_str()?.to_owned()));
            }
            // A sound database must be readable. Losing its instances would
            // allow a release without their revocation.
            Err(error) if state.is_some() => return Err(error),
            Err(RecoveryError::Space(SpaceError::ForeignDatabase)) => {
                return Err(SpaceError::ForeignDatabase.into())
            }
            Err(_) => {}
        }
    }
    let same_space = manifest.space_id() == context.space_id().as_str();
    // Until its hold ends, a restored space did no work of its own. It accepts
    // another backup of the same source.
    if !same_space && held_source.as_deref() != Some(manifest.space_id()) {
        for name in ROOTS.iter().chain(&SECRETS) {
            if !files::is_vacant(&root.join(name))? {
                return Err(RecoveryError::TargetNotEmpty);
            }
        }
    }
    Ok(previous)
}

fn create_work(space: &LockedSpace, work: &Path) -> Result<()> {
    let context = space.context();
    let staging = context.root().join("staging");
    match files::create_private_directory(&staging) {
        Err(error) if error.kind() != ErrorKind::AlreadyExists => return Err(error.into()),
        _ => check_private_directory(&staging, context.uid())?,
    }
    // Left by a restoration that could not be completed.
    files::remove(work)?;
    files::create_private_directory(work)?;
    files::sync_directory(&staging)?;
    Ok(files::sync_directory(context.root())?)
}

/// Write the files of a backup below `work`, and compare each with the manifest.
fn extract(backup: &Path, manifest: &Manifest, work: &Path, root: &Path) -> Result<()> {
    for name in ROOTS {
        files::create_private_directory(&work.join(name))?;
    }
    let mut directories = Vec::new();
    for (index, entry) in manifest.entries.iter().enumerate() {
        let target = work.join(&entry.path.0);
        match &entry.kind {
            Kind::Directory { mode } => {
                files::create_private_directory(&target)?;
                directories.push((target, *mode));
            }
            Kind::Link { target: link } => {
                // An absolute link to the previous root follows the space.
                let moved = link.0.strip_prefix(manifest.root()).ok();
                let link = moved.map_or_else(|| link.0.clone(), |path| root.join(path));
                symlink(link, target)?;
            }
            Kind::File { mode, size, sha256 } => {
                let content = backup.join(FILES).join(blob(index));
                let content =
                    files::open_regular(&content).map_err(|_| RecoveryError::InvalidBackup)?;
                // Read before the copy, which would otherwise be unbounded.
                if content.metadata()?.len() != *size {
                    return Err(RecoveryError::InvalidBackup);
                }
                let copied = files::copy(content, &target, *mode)?;
                if copied.size != *size || copied.sha256 != *sha256 {
                    return Err(RecoveryError::InvalidBackup);
                }
            }
        }
    }
    // The content first: a read-only directory accepts no new entry.
    for (path, mode) in directories.iter().rev() {
        files::seal_directory(path, *mode)?;
    }
    Ok(())
}

/// Detach a restored database from its former server, in one transaction.
async fn prepare(
    connection: &mut SqliteConnection,
    space: &LockedSpace,
    manifest: &Manifest,
    manifest_sha256: &str,
    previous: Previous,
) -> Result<String> {
    check_database(connection, manifest).await?;
    let mut former_instances = previous.instances;
    if previous.held || former_instances.is_empty() {
        // Even with the same identifier, nothing shows that this root is the one
        // the saved instance was using.
        for saved in known_instances(connection, true).await? {
            if let Some(existing) = former_instances.iter_mut().find(|item| {
                item.instance_id == saved.instance_id
                    && item.account_id == saved.account_id
                    && item.relay_origin == saved.relay_origin
            }) {
                existing.may_still_run |= saved.may_still_run;
            } else {
                former_instances.push(saved);
            }
        }
    }
    let mut tx = connection.begin_with("BEGIN IMMEDIATE").await?;
    let floor: i64 = sqlx::query_scalar("SELECT clock_floor_ms FROM server_space")
        .fetch_one(&mut *tx)
        .await?;
    // Going back in time must not extend a right or a mandate.
    let now = now_ms()
        .max(floor)
        .max(previous.clock_floor_ms)
        .max(manifest.created_at_ms);
    sqlx::query(
        "UPDATE server_space
         SET space_id = ?, hold = 'restore', relay_origin = NULL, account_id = NULL,
             instance_id = NULL, rights_validated_at_ms = NULL, clock_floor_ms = ?",
    )
    .bind(space.context().space_id().as_str())
    .bind(now)
    .execute(&mut *tx)
    .await?;

    // The vault is not restored, so a reserved secret is lost.
    sqlx::query(
        "UPDATE server_operations SET state = 'failed', receipt_json = ?
         WHERE state = 'accepted' AND operation_id IN
             (SELECT pending_operation_id FROM server_connections)",
    )
    .bind(json!({ "code": SpaceError::VaultUnavailable.code() }).to_string())
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE server_connections
         SET state = iif(state = 'revoked', 'revoked', 'reauth_required'),
             pending_generation = NULL, pending_operation_id = NULL",
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query("UPDATE server_deployments SET mandate = 'revoked' WHERE mandate = 'active'")
        .execute(&mut *tx)
        .await?;

    // A backup may predate the Connect migration. The old instance must
    // retain neither a renewable mandate nor a device key after restoration.
    let connect: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = 57)")
            .fetch_one(&mut *tx)
            .await?;
    if connect {
        let revoked =
            crate::connect::canonical::timestamp(now).map_err(|_| SpaceError::InvalidStorage)?;
        sqlx::query("UPDATE server_mandates SET revoked_at = ? WHERE revoked_at IS NULL")
            .bind(revoked)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE server_devices SET generation = generation + 1,
                     permissions_json = '[]', encryption_key = NULL WHERE encryption_key IS NOT NULL")
            .execute(&mut *tx).await?;
    }
    let interrupted_runs = interrupt_runs(&mut tx, now).await?;
    let uncertain_operations = super::startup::mark_uncertain(&mut tx, true).await?;
    move_working_folders(&mut tx, manifest.root(), space.context().root()).await?;

    let report = RestoreReport {
        source_space_id: manifest.space_id().to_owned(),
        backup_created_at_ms: manifest.created_at_ms,
        restored_at_ms: now,
        previous_state_read: previous.read,
        former_instances,
        interrupted_runs,
        uncertain_operations,
        previous_data_removed: false,
    };
    let receipt = serde_json::to_string(&report).map_err(std::io::Error::from)?;
    let operation_id = new_operation_id()?;
    // `unknown` until every file is in place. A final receipt cannot change.
    sqlx::query(
        "INSERT INTO server_operations
             (operation_id, actor_id, kind, target_id, params_sha256, state, receipt_json,
              created_at_ms)
         VALUES (?, 'local', ?, ?, ?, 'unknown', ?, ?)",
    )
    .bind(&operation_id)
    .bind(RESTORE)
    .bind(space.context().space_id().as_str())
    .bind(manifest_sha256)
    .bind(receipt)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(operation_id)
}

/// The database must be sound, of a known version and of the announced space.
async fn check_database(connection: &mut SqliteConnection, manifest: &Manifest) -> Result<()> {
    let damaged = |error: RecoveryError| match error {
        RecoveryError::Space(SpaceError::InvalidStorage) => RecoveryError::InvalidBackup,
        error => error,
    };
    if !is_sound(connection).await.map_err(damaged)? {
        return Err(RecoveryError::InvalidBackup);
    }
    let tables: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM sqlite_schema
         WHERE type = 'table' AND name IN ('schema_migrations', 'server_space')",
    )
    .fetch_one(&mut *connection)
    .await?;
    if tables != 2 {
        return Err(RecoveryError::InvalidBackup);
    }
    let versions: Vec<(i64, String)> =
        sqlx::query_as("SELECT version, name FROM schema_migrations ORDER BY version")
            .fetch_all(&mut *connection)
            .await?;
    let known = versions
        .iter()
        .zip(MIGRATIONS)
        .all(|((version, name), known)| *version == known.version && name == known.name);
    if !known || versions.len() > MIGRATIONS.len() {
        return Err(RecoveryError::IncompatibleBackup);
    }
    let owner: Option<String> = sqlx::query_scalar("SELECT space_id FROM server_space")
        .fetch_optional(connection)
        .await?;
    if owner.as_deref() != Some(manifest.space_id()) {
        return Err(RecoveryError::InvalidBackup);
    }
    Ok(())
}

/// Close every run in progress. Its process, its secrets and perhaps its
/// external effects belong to another moment or another machine.
///
/// The engine neither adopts a quarantined run nor resumes its cleanup, and
/// shows its end as uncertain. It records the interruption itself at startup.
async fn interrupt_runs(connection: &mut SqliteConnection, now: i64) -> Result<Vec<String>> {
    let mut runs: BTreeSet<String> = sqlx::query_scalar(
        "INSERT INTO engine_stop_quarantine (system_id, invocation_id)
         SELECT o.system_id, o.invocation_id FROM engine_flow030_owners o
         JOIN engine_flow030_runs r USING (system_id, invocation_id)
         WHERE json_extract(r.state_json, '$.verdict') IS NULL
           AND (o.status = 'live' OR json_extract(r.state_json, '$.stopping'))
           AND NOT EXISTS (SELECT 1 FROM engine_flow030_stop_resolutions s
                           WHERE s.system_id = o.system_id)
         ON CONFLICT DO NOTHING
         RETURNING system_id",
    )
    .fetch_all(&mut *connection)
    .await?
    .into_iter()
    .collect();
    let open: Vec<String> = sqlx::query_scalar(
        "UPDATE server_runs SET ended_at_ms = max(started_at_ms, ?) WHERE ended_at_ms IS NULL
         RETURNING system_id",
    )
    .bind(now)
    .fetch_all(connection)
    .await?;
    runs.extend(open);
    Ok(runs.into_iter().collect())
}

/// Folders below the previous root moved with the space. A folder chosen
/// elsewhere by the user keeps its path.
async fn move_working_folders(
    connection: &mut SqliteConnection,
    from: &Path,
    to: &Path,
) -> Result<()> {
    if from == to {
        return Ok(());
    }
    let prefix = |path: &Path| path.to_str().map(|path| format!("{path}/"));
    // SQLite only stores text paths, so another root has none.
    let Some(from) = prefix(from) else {
        return Ok(());
    };
    let to = prefix(to).ok_or(RecoveryError::InvalidRequest)?;
    sqlx::query(
        "UPDATE architect_launch_runs
         SET working_folder = ?1 || substr(working_folder, length(?2) + 1)
         WHERE substr(working_folder, 1, length(?2)) = ?2",
    )
    .bind(to)
    .bind(from)
    .execute(connection)
    .await?;
    Ok(())
}

fn new_operation_id() -> Result<String> {
    let mut bytes = [0; 16];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| std::io::Error::from(ErrorKind::Other))?;
    Ok(format!("restore-{}", files::hex(&bytes)))
}

/// Point where the tests stop the process.
#[cfg(not(test))]
fn reach(_: &str) -> Result<()> {
    Ok(())
}
#[cfg(test)]
use super::tests::reach;
