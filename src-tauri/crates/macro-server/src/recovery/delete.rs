//! Delete one finished run of a stopped space: its history, its folder and the copy
//! of its version, unless another run still uses that copy.
//!
//! What outlives a run stays: the receipts of its operations, the result of its
//! deadline, its deployment and the published version. Repeating the operation that
//! launched it therefore gives the same answer and starts nothing.
use super::{last_restore, with_database, RecoveryError, Result, DATABASE};
use crate::{
    database,
    deployment::{sweep, Owned},
    lock::LockedSpace,
};
use macro_engine::{delete_run_journal, FINISHED_RUN_SQL};
use sqlx::{Connection, SqliteConnection};
use std::{io, sync::Arc};

/// The rows go first, in one transaction. A stop after it leaves files that no run
/// owns: the next opening of the space removes them, and so does repeating the call,
/// which then ends with [`RecoveryError::RunNotFound`].
pub async fn delete_run(
    space: LockedSpace,
    account: &crate::host::Account,
    run: &str,
) -> Result<()> {
    let space = Arc::new(space);
    let engine = space.engine_space()?;
    if database::inspect(&space).await?.is_empty() {
        return Err(RecoveryError::InvalidRequest);
    }
    let path = space.context().root().join(DATABASE);
    let (found, owned) = with_database(&space, &path, false, async |db| {
        // Overwrites the deleted rows. Older versions of a row that the engine
        // rewrote may remain in free pages, until SQLite uses them again.
        sqlx::query("PRAGMA secure_delete = ON")
            .execute(&mut *db)
            .await?;
        let found = delete_rows(db, account, run).await?;
        Ok((found, Owned::read(db).await?))
    })
    .await?;
    // The lock of the space excludes a start that would own a folder without a row.
    sweep(
        engine.root().as_path(),
        engine.engine_root().as_path(),
        &owned,
    )?;
    found.then_some(()).ok_or(RecoveryError::RunNotFound)
}

/// Return false for an unknown run, which includes one already deleted.
async fn delete_rows(
    db: &mut SqliteConnection,
    account: &crate::host::Account,
    run: &str,
) -> Result<bool> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    if last_restore(&mut tx)
        .await?
        .is_some_and(|last| !last.finished)
    {
        return Err(RecoveryError::UnfinishedRestore);
    }
    let open: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM server_space WHERE singleton = 1 AND hold = 'none'
                        AND relay_origin = ? AND account_id = ?)",
    )
    .bind(&account.relay_origin)
    .bind(&account.account_id)
    .fetch_one(&mut *tx)
    .await?;
    if !open {
        return Err(RecoveryError::AdmissionClosed);
    }
    // The engine and the server must both have closed the run. An operation or a
    // deadline without its result still needs the journal to be settled.
    let row: Option<(String, bool)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT r.invocation_id, s.ended_at_ms IS NOT NULL AND ({FINISHED_RUN_SQL}) IS TRUE
             AND NOT EXISTS (SELECT 1 FROM engine_flow030_owners o
                             WHERE o.system_id = r.system_id AND o.status = 'live')
             AND NOT EXISTS (SELECT 1 FROM server_departures d
                             WHERE d.system_id = r.system_id AND d.state = 'reserved')
             AND NOT EXISTS (SELECT 1 FROM server_operations o
                             WHERE o.state = 'accepted' AND (o.operation_id = s.operation_id
                                 OR CASE WHEN json_valid(o.target_id)
                                         THEN o.target_id ->> '$.run_id' END = r.system_id))
         FROM server_runs s
         JOIN engine_start030_requests q ON q.system_id = s.system_id
         JOIN engine_flow030_runs r
             ON r.system_id = q.system_id AND r.invocation_id = q.invocation_id
         WHERE s.system_id = ?"
    )))
    .bind(run)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((invocation, finished)) = row else {
        return Ok(false);
    };
    if !finished {
        return Err(RecoveryError::RunNotFinished);
    }
    // Lifts the retention of the journal for this run only, until it is gone.
    sqlx::query("INSERT INTO operate_run_deletions (system_id, invocation_id) VALUES (?, ?)")
        .bind(run)
        .bind(&invocation)
        .execute(&mut *tx)
        .await?;
    for statement in [
        "DELETE FROM server_runs WHERE system_id = ?",
        "DELETE FROM architect_launch_runs WHERE system_id = ?",
        "DELETE FROM architect_version_uses WHERE kind = 'execution' AND owner_id = ?",
    ] {
        sqlx::query(statement).bind(run).execute(&mut *tx).await?;
    }
    delete_run_journal(&mut tx, run, &invocation)
        .await
        .map_err(|_| io::Error::other("the journal of the run could not be deleted"))?;
    tx.commit().await?;
    Ok(true)
}
