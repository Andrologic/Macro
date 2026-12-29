//! Schedules, mandates and departures of one space, stored in its database for
//! [`macro_engine::schedule::Planner`].
//!
//! Uses migrations 57 and 58. Nothing here launches a run.
//! [`crate::deployment::Launches`] admits one in the transaction of the engine,
//! which it shares through [`Schedules::join`].
//!
//! A space on hold, after a restoration or before its association, has no
//! schedule transaction at all. Its deadlines are neither reserved nor refused.
use crate::{error::SpaceError, host::Kind, store::SpaceStore};
use argentic_runtime::persistence::{dto::EngineFailure, failure, Result};
use macro_engine::schedule::{
    Mandate, MandateScope, Occupancy, Occurrence, Outcome, Refusal, RefusedDepartures, Schedule,
    ScheduleStore, ScheduleTransaction, Timing,
};
use sqlx::{sqlite::SqliteRow, Connection, Row, Sqlite, SqliteConnection, Transaction};
use std::sync::Arc;

/// Durable schedules of one space.
#[derive(Debug, Clone)]
pub struct Schedules {
    store: Arc<SpaceStore>,
    kind: Kind,
}

impl Schedules {
    /// `kind` comes from the policy of the host and never changes for a space. A
    /// guest has a single run at a time.
    pub fn new(store: Arc<SpaceStore>, kind: Kind) -> Self {
        Self { store, kind }
    }

    /// Use the transaction that creates a run, for
    /// [`macro_engine::schedule::authorize_departure`]. Its owner commits it, or
    /// rolls it back after any error. Takes the write lock of SQLite, and refuses
    /// the database of another space.
    pub async fn join<'a>(&self, db: &'a mut SqliteConnection) -> Result<SqliteTransaction<'a>> {
        if !db.is_in_transaction() {
            return Err(failure(
                "CORRELATION",
                "schedule",
                "A launch transaction is required",
            ));
        }
        self.check(db).await?;
        Ok(SqliteTransaction {
            db: Db::Joined(db),
            kind: self.kind,
        })
    }

    /// Refuse a space on hold. The update changes nothing, but it excludes every
    /// other writer even if the transaction was not started as immediate.
    async fn check(&self, db: &mut SqliteConnection) -> Result<()> {
        let row: Option<(String, String)> = sqlx::query_as(
            "UPDATE server_space SET hold = hold WHERE singleton = 1 RETURNING space_id, hold",
        )
        .fetch_optional(db)
        .await
        .map_err(storage)?;
        match row {
            Some((space, hold)) if space == self.store.space().context().space_id().as_str() => {
                if hold == "none" {
                    Ok(())
                } else {
                    Err(failure(
                        "SPACE_ADMISSION_CLOSED",
                        "schedule",
                        "The space is on hold",
                    ))
                }
            }
            _ => Err(refused(SpaceError::ForeignDatabase)),
        }
    }
}

impl ScheduleStore for Schedules {
    type Transaction<'a> = SqliteTransaction<'a>;

    async fn begin(&self) -> Result<SqliteTransaction<'_>> {
        let mut tx = self
            .store
            .pool()
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        self.check(&mut tx).await?;
        Ok(SqliteTransaction {
            db: Db::Owned(tx),
            kind: self.kind,
        })
    }
}

/// Exclusive transaction on the schedules of a space.
#[derive(Debug)]
pub struct SqliteTransaction<'a> {
    db: Db<'a>,
    kind: Kind,
}

#[derive(Debug)]
enum Db<'a> {
    Owned(Transaction<'a, Sqlite>),
    Joined(&'a mut SqliteConnection),
}

impl SqliteTransaction<'_> {
    pub(crate) fn db(&mut self) -> &mut SqliteConnection {
        match &mut self.db {
            Db::Owned(tx) => tx,
            Db::Joined(db) => db,
        }
    }

    /// Link a run in the engine transaction after inserting server_runs.
    /// The caller must roll back both records on any error. The durable link
    /// survives removal of the user-visible schedule.
    pub async fn link_run(&mut self, occurrence: &Occurrence, system_id: &str) -> Result<()> {
        let written = sqlx::query(
            "UPDATE server_departures SET system_id = ?1
             WHERE schedule_id = ?2 AND due_at_ms = ?3 AND state = 'reserved'
               AND system_id IS NULL AND deployment_id = ?4 AND revision = ?5
               AND space_id = ?6 AND instance_id = ?7 AND account_id = ?8
               AND EXISTS (SELECT 1 FROM server_runs WHERE system_id = ?1
                           AND deployment_id = ?4 AND revision = ?5)",
        )
        .bind(system_id)
        .bind(&occurrence.schedule_id)
        .bind(occurrence.due_at_ms)
        .bind(&occurrence.scope.deployment_id)
        .bind(
            i64::try_from(occurrence.scope.deployment_revision)
                .map_err(|_| unreadable(&occurrence.schedule_id))?,
        )
        .bind(&occurrence.scope.space_id)
        .bind(&occurrence.scope.instance_id)
        .bind(&occurrence.scope.account_id)
        .execute(self.db())
        .await
        .map_err(storage)?;
        once(written.rows_affected(), &occurrence.schedule_id)?;
        sqlx::query("INSERT INTO architect_launch_schedule_runs (system_id, schedule_id, due_at_ms) VALUES (?, ?, ?)")
            .bind(system_id).bind(&occurrence.schedule_id).bind(occurrence.due_at_ms)
            .execute(self.db()).await.map_err(storage)?;
        Ok(())
    }

    /// Mark the deadlines from `first` to `last` handled, once.
    async fn handle(&mut self, id: &str, first: i64, last: i64) -> Result<()> {
        let timing: Option<String> = sqlx::query_scalar(
            "UPDATE server_schedules SET handled_through_ms = ?
             WHERE schedule_id = ? AND (handled_through_ms IS NULL OR handled_through_ms < ?)
             RETURNING (SELECT timing_json FROM architect_launch_schedules WHERE id = schedule_id)",
        )
        .bind(last)
        .bind(id)
        .bind(first)
        .fetch_optional(self.db())
        .await
        .map_err(storage)?;
        let timing = timing.ok_or_else(|| {
            failure(
                "SCHEDULE_ALREADY_HANDLED",
                id,
                "The deadline was already handled",
            )
        })?;
        // Only shown to the user. The planner computes it again.
        sqlx::query("UPDATE architect_launch_schedules SET next_at_ms = ? WHERE id = ?")
            .bind(read_timing(&timing, id)?.next_after(Some(last)))
            .bind(id)
            .execute(self.db())
            .await
            .map_err(storage)?;
        Ok(())
    }
}

impl ScheduleTransaction for SqliteTransaction<'_> {
    /// The floor is shared with the publications, the rights and the restorations.
    async fn observe_clock(&mut self, now_ms: i64) -> Result<i64> {
        let previous = sqlx::query_scalar("SELECT clock_floor_ms FROM server_space")
            .fetch_one(self.db())
            .await
            .map_err(storage)?;
        sqlx::query("UPDATE server_space SET clock_floor_ms = max(clock_floor_ms, ?)")
            .bind(now_ms)
            .execute(self.db())
            .await
            .map_err(storage)?;
        Ok(previous)
    }

    async fn schedule_ids(&mut self) -> Result<Vec<String>> {
        sqlx::query_scalar("SELECT id FROM architect_launch_schedules ORDER BY id")
            .fetch_all(self.db())
            .await
            .map_err(storage)
    }

    /// The schedule of a removed deployment no longer exists for the planner.
    async fn schedule(&mut self, id: &str) -> Result<Option<Schedule>> {
        let row = sqlx::query(
            "SELECT s.timing_json, b.handled_through_ms, d.deployment_id, d.state,
                    s.suspended OR d.state = 'suspended' AS suspended,
                    s.blueprint_id = r.blueprint_id AND s.number = r.number AS current,
                    d.active_revision AS revision, r.plan_sha256,
                    p.account_id, p.instance_id, p.space_id
             FROM architect_launch_schedules s
             JOIN server_space p ON p.singleton = 1
             LEFT JOIN server_schedules b ON b.schedule_id = s.id
             LEFT JOIN server_deployments d ON d.deployment_id = b.deployment_id
             LEFT JOIN server_deployment_revisions r
                 ON r.deployment_id = d.deployment_id AND r.revision = d.active_revision
             WHERE s.id = ?",
        )
        .bind(id)
        .fetch_optional(self.db())
        .await
        .map_err(storage)?;
        let Some(row) = row else {
            return Ok(None);
        };
        let state: Option<&str> = row.try_get("state").map_err(storage)?;
        if state == Some("removed") {
            return Ok(None);
        }
        // Never attached to a deployment, or left behind by an update.
        if row.try_get::<Option<bool>, _>("current").map_err(storage)? != Some(true) {
            return Err(unreadable(id));
        }
        let schedule = Schedule {
            id: id.to_owned(),
            scope: scope(&row)?,
            timing: read_timing(row.try_get("timing_json").map_err(storage)?, id)?,
            handled_through_ms: row.try_get("handled_through_ms").map_err(storage)?,
            suspended: row.try_get("suspended").map_err(storage)?,
        };
        // The planner stops the whole pass if it cannot read a mandate. Found
        // here, the damage only affects this schedule.
        self.mandate(&schedule.scope.deployment_id).await?;
        Ok(Some(schedule))
    }

    async fn mandate(&mut self, deployment_id: &str) -> Result<Option<Mandate>> {
        let row = sqlx::query(
            "SELECT d.mandate, json_extract(r.configuration_json, '$.mandate') AS issued,
                    m.revision, m.deployment_revision, m.plan_sha256, m.validated_at, m.expires_at,
                    m.revoked_at, m.applied_through_sequence
             FROM server_deployments d
             JOIN server_deployment_revisions r
                 ON r.deployment_id = d.deployment_id AND r.revision = d.active_revision
             LEFT JOIN server_mandates m
                 ON m.instance_id = json_extract(r.configuration_json, '$.mandate.instance_id')
                AND m.mandate_id = json_extract(r.configuration_json, '$.mandate.mandate_id')
                AND m.deployment_id = d.deployment_id
             WHERE d.deployment_id = ? AND d.mandate <> 'none'",
        )
        .bind(deployment_id)
        .fetch_optional(self.db())
        .await
        .map_err(storage)?;
        let Some(row) = row else { return Ok(None) };
        let invalid = || unreadable(deployment_id);
        let mut mandate: Mandate =
            serde_json::from_str(row.try_get("issued").map_err(storage)?).map_err(|_| invalid())?;
        let state: &str = row.try_get("mandate").map_err(storage)?;
        let revision: Option<i64> = row.try_get("revision").map_err(storage)?;
        if let Some(revision) = revision {
            if u64::try_from(revision).ok() != Some(mandate.revision)
                || row
                    .try_get::<i64, _>("deployment_revision")
                    .map_err(storage)?
                    .try_into()
                    .ok()
                    != Some(mandate.deployment_revision)
                || row.try_get::<&str, _>("plan_sha256").map_err(storage)? != mandate.plan_sha256
            {
                return Err(invalid());
            }
            mandate.validated_at = row
                .try_get::<&str, _>("validated_at")
                .map_err(storage)?
                .parse()
                .map_err(|_| invalid())?;
            mandate.expires_at = row
                .try_get::<&str, _>("expires_at")
                .map_err(storage)?
                .parse()
                .map_err(|_| invalid())?;
            mandate.applied_through_sequence = row
                .try_get::<i64, _>("applied_through_sequence")
                .map_err(storage)?
                .try_into()
                .map_err(|_| invalid())?;
            if let Some(at) = row
                .try_get::<Option<&str>, _>("revoked_at")
                .map_err(storage)?
            {
                mandate.revoke(at.parse().map_err(|_| invalid())?);
            }
        } else if state != "revoked" {
            return Ok(None);
        }
        if state == "revoked" {
            // This column has no date. Any one makes the revocation consistent.
            mandate.revoke(mandate.validated_at);
        }
        Ok(Some(mandate))
    }

    /// A run is active until `server_runs` records its end.
    async fn occupancy(
        &mut self,
        deployment_id: &str,
        except: Option<&Occurrence>,
    ) -> Result<Occupancy> {
        let busy: Option<(bool, Option<String>)> = sqlx::query_as(
            "SELECT deployment_id = ? AS same, system_id FROM (
                 SELECT deployment_id, system_id FROM server_runs WHERE ended_at_ms IS NULL
                 UNION ALL
                 SELECT deployment_id, system_id FROM server_departures WHERE state = 'reserved'
                 AND NOT (schedule_id IS ? AND due_at_ms IS ?))
             ORDER BY same DESC, system_id IS NULL, system_id LIMIT 1",
        )
        .bind(deployment_id)
        .bind(except.map(|o| &o.schedule_id))
        .bind(except.map(|o| o.due_at_ms))
        .fetch_optional(self.db())
        .await
        .map_err(storage)?;
        Ok(match busy {
            Some((true, system_id)) => Occupancy::Deployment { system_id },
            Some((false, system_id)) if self.kind == Kind::Guest => Occupancy::Space { system_id },
            _ => Occupancy::Free,
        })
    }

    async fn refuse(&mut self, refused: &RefusedDepartures) -> Result<()> {
        let (id, first, last) = (
            &refused.schedule_id,
            refused.first_due_at_ms,
            refused.last_due_at_ms,
        );
        self.handle(id, first, last).await?;
        let blocking = match &refused.refusal {
            Refusal::DeploymentBusy { system_id } | Refusal::SpaceBusy { system_id } => {
                system_id.as_deref()
            }
            _ => None,
        };
        let written = sqlx::query(
            "INSERT INTO server_departures
                 (schedule_id, first_due_at_ms, due_at_ms, deployment_id, revision, state, code,
                  system_id)
             SELECT b.schedule_id, ?, ?, d.deployment_id, d.active_revision, 'refused', ?, ?
             FROM server_schedules b JOIN server_deployments d USING (deployment_id)
             WHERE b.schedule_id = ?",
        )
        .bind(first)
        .bind(last)
        .bind(refused.refusal.code())
        .bind(blocking)
        .bind(id)
        .execute(self.db())
        .await
        .map_err(storage)?;
        once(written.rows_affected(), id)
    }

    async fn reserve(&mut self, occurrence: &Occurrence) -> Result<()> {
        let (id, due, scope) = (
            &occurrence.schedule_id,
            occurrence.due_at_ms,
            &occurrence.scope,
        );
        self.handle(id, due, due).await?;
        // Only for the revision in force, so that its plan can be read back.
        let written = sqlx::query(
            "INSERT INTO server_departures
                 (schedule_id, first_due_at_ms, due_at_ms, deployment_id, revision,
                  account_id, instance_id, space_id, state)
             SELECT b.schedule_id, ?, ?, r.deployment_id, r.revision, ?, ?, ?, 'reserved'
             FROM server_schedules b JOIN server_deployments d USING (deployment_id)
             JOIN server_deployment_revisions r
                 ON r.deployment_id = d.deployment_id AND r.revision = d.active_revision
             WHERE b.schedule_id = ? AND r.deployment_id = ? AND r.revision = ?
               AND r.plan_sha256 = ?",
        )
        .bind(due)
        .bind(due)
        .bind(&scope.account_id)
        .bind(&scope.instance_id)
        .bind(&scope.space_id)
        .bind(id)
        .bind(&scope.deployment_id)
        .bind(i64::try_from(scope.deployment_revision).map_err(|_| unreadable(id))?)
        .bind(&scope.plan_sha256)
        .execute(self.db())
        .await
        .map_err(storage)?;
        once(written.rows_affected(), id)
    }

    async fn unsettled(&mut self) -> Result<Vec<Occurrence>> {
        let rows = sqlx::query(
            "SELECT o.*, r.plan_sha256 FROM server_departures o
             JOIN server_deployment_revisions r USING (deployment_id, revision)
             WHERE o.state = 'reserved' ORDER BY o.due_at_ms, o.schedule_id",
        )
        .fetch_all(self.db())
        .await
        .map_err(storage)?;
        rows.iter()
            .map(|row| {
                Ok(Occurrence {
                    schedule_id: row.try_get("schedule_id").map_err(storage)?,
                    due_at_ms: row.try_get("due_at_ms").map_err(storage)?,
                    scope: scope(row)?,
                })
            })
            .collect()
    }

    /// Read the durable link even if the schedule has since been deleted.
    async fn linked_run(&mut self, occurrence: &Occurrence) -> Result<Option<String>> {
        let run: Option<Option<String>> = sqlx::query_scalar(
            "SELECT system_id FROM server_departures
             WHERE schedule_id = ? AND due_at_ms = ? AND state IN ('reserved', 'started')",
        )
        .bind(&occurrence.schedule_id)
        .bind(occurrence.due_at_ms)
        .fetch_optional(self.db())
        .await
        .map_err(storage)?;
        Ok(run.flatten())
    }

    async fn settle(&mut self, occurrence: &Occurrence, outcome: Outcome) -> Result<Outcome> {
        let (state, code, system_id) = match &outcome {
            Outcome::Started { system_id } => ("started", None, Some(system_id)),
            Outcome::Failed { code } => ("failed", Some(code), None),
            Outcome::Interrupted => ("interrupted", None, None),
        };
        // The schema refuses a result that contradicts the linked run.
        let written = sqlx::query(
            "UPDATE server_departures SET state = ?, code = ?, system_id = ?
             WHERE schedule_id = ? AND due_at_ms = ? AND state = 'reserved'",
        )
        .bind(state)
        .bind(code)
        .bind(system_id)
        .bind(&occurrence.schedule_id)
        .bind(occurrence.due_at_ms)
        .execute(self.db())
        .await
        .map_err(storage)?;
        // Suspension can finalize an unlinked reservation while its launcher
        // is preparing. Only acknowledge that terminal cancellation on failure.
        if written.rows_affected() == 0 && matches!(outcome, Outcome::Failed { .. }) {
            let cancelled: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM server_departures
                 WHERE schedule_id = ? AND due_at_ms = ? AND deployment_id = ? AND revision = ?
                 AND state = 'failed' AND code = 'deployment_suspended' AND system_id IS NULL)",
            )
            .bind(&occurrence.schedule_id)
            .bind(occurrence.due_at_ms)
            .bind(&occurrence.scope.deployment_id)
            .bind(
                i64::try_from(occurrence.scope.deployment_revision)
                    .map_err(|_| unreadable(&occurrence.schedule_id))?,
            )
            .fetch_one(self.db())
            .await
            .map_err(storage)?;
            if cancelled {
                return Ok(Outcome::Failed {
                    code: Refusal::Suspended.code().into(),
                });
            }
        }
        once(written.rows_affected(), &occurrence.schedule_id)?;
        Ok(outcome)
    }

    async fn commit(self) -> Result<()> {
        match self.db {
            Db::Owned(tx) => tx.commit().await.map_err(storage),
            Db::Joined(_) => Err(failure(
                "CORRELATION",
                "schedule",
                "The owner of a shared transaction commits it",
            )),
        }
    }
}

fn scope(row: &SqliteRow) -> Result<MandateScope> {
    let text = |name: &str| row.try_get::<String, _>(name).map_err(storage);
    let deployment_id = text("deployment_id")?;
    let revision: i64 = row.try_get("revision").map_err(storage)?;
    Ok(MandateScope {
        account_id: text("account_id")?,
        instance_id: text("instance_id")?,
        space_id: text("space_id")?,
        deployment_revision: u64::try_from(revision).map_err(|_| unreadable(&deployment_id))?,
        deployment_id,
        plan_sha256: text("plan_sha256")?,
    })
}

/// A Desktop timing has no time zone. It is refused, never guessed.
fn read_timing(text: &str, id: &str) -> Result<Timing> {
    serde_json::from_str(text).map_err(|_| unreadable(id))
}

fn once(rows: u64, id: &str) -> Result<()> {
    (rows == 1).then_some(()).ok_or_else(|| {
        failure(
            "SCHEDULE_CONFLICT",
            id,
            "The departure does not match the stored schedule",
        )
    })
}

fn unreadable(id: &str) -> EngineFailure {
    failure(
        "INVALID_SCHEDULE_DATA",
        id,
        "The stored schedule cannot be used",
    )
}

/// Keep the code of the space contract, without the text of SQLite.
fn storage(error: sqlx::Error) -> EngineFailure {
    refused(error.into())
}

fn refused(error: SpaceError) -> EngineFailure {
    failure(error.code(), "schedule", &error.to_string())
}
