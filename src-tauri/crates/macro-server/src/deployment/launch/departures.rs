//! Schedules of a space and their departures, admitted by [`Launches`].
use super::{
    admission, check_installed, check_mandate, check_rights, in_force, refusal, refused, rows,
    store, Cause, Launches, ModelAccess,
};
use crate::{
    connect::{canonical::plan_digest, producer::Clock},
    deployment::staging,
    host::Kind,
    schedule::{Schedules, SqliteTransaction},
};
use argentic_runtime::persistence::{failure, Result};
use macro_engine::schedule::{
    self, DepartureLauncher, ObservedClock, Occurrence, ScheduleStore, ScheduleTransaction,
    TimingInput,
};
use std::sync::Arc;

/// Command of a local caller, which checked the right of the author to manage
/// schedules.
#[derive(Debug, Clone)]
pub struct ScheduleRequest {
    /// A repetition with the same content gives the same schedule.
    pub operation_id: String,
    pub actor_id: String,
    pub deployment_id: String,
    /// Revision that the author expects to schedule.
    pub revision: i64,
    /// First departure and recurrence, in the IANA time zone of the author.
    pub timing: TimingInput,
}

/// Schedule created for an operation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Scheduled {
    pub schedule_id: String,
    pub replayed: bool,
}

/// Schedule written in a transaction that is not committed yet.
pub(super) struct Inserted {
    pub schedule_id: String,
    /// First departure agreed, after the choice between two repeated hours.
    pub first_at_ms: i64,
    /// Time of the checks.
    pub now: i64,
}

/// The three services of the planner. They share the clock, the database and
/// the policy of the launches, so that both sides of a departure agree.
struct Departures<M, C> {
    launches: Arc<Launches<M, C>>,
    schedules: Schedules,
}

impl<M, C> Clone for Departures<M, C> {
    fn clone(&self) -> Self {
        Self {
            launches: self.launches.clone(),
            schedules: self.schedules.clone(),
        }
    }
}

impl<M, C> Launches<M, C>
where
    M: ModelAccess + 'static,
    C: Clock + Send + Sync + 'static,
{
    /// Create one schedule for the revision in force, or return the one that this
    /// operation already created. Starts nothing: each departure checks the space
    /// again, with its models and connections. A refusal leaves no receipt. A
    /// caller that stops waiting does not stop the creation.
    pub async fn schedule(self: &Arc<Self>, request: ScheduleRequest) -> Result<Scheduled> {
        let this = self.clone();
        tokio::spawn(async move { this.schedule_once(&request).await })
            .await
            .map_err(|_| refusal("unavailable", "schedule"))?
            .map_err(|error| {
                failure(
                    &error.code,
                    &error.pointer,
                    "The schedule could not be created",
                )
            })
    }

    async fn schedule_once(&self, request: &ScheduleRequest) -> Result<Scheduled> {
        let result = self.create_schedule(request).await;
        if result.is_err() {
            // As for a launch, the refusal rolled back the time it was based on.
            let mut db = self.store.pool().acquire().await?;
            store::advance_clock(&mut db, self.clock.now())
                .await
                .map_err(refused)?;
        }
        result
    }

    /// The write lock covers the replay, every check, the rows and the receipt.
    async fn create_schedule(&self, request: &ScheduleRequest) -> Result<Scheduled> {
        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        // Before the checks: the first departure of a repetition may have passed.
        if let Some(scheduled) = rows::replay_schedule(&mut tx, request).await? {
            return Ok(scheduled);
        }
        let inserted = self.insert_schedule(&mut tx, request).await?;
        let schedule_id = inserted.schedule_id;
        rows::record_schedule(&mut tx, request, &schedule_id, inserted.now).await?;
        tx.commit().await?;
        Ok(Scheduled {
            schedule_id,
            replayed: false,
        })
    }

    /// Insert and read back the schedule within the caller's write transaction.
    /// The caller checks replay first and records its receipt before committing.
    pub(super) async fn insert_schedule(
        &self,
        db: &mut sqlx::SqliteConnection,
        request: &ScheduleRequest,
    ) -> Result<Inserted> {
        // Not confirmed after the commit, because no work starts here.
        let kind = self
            .gate
            .admit(db)
            .await
            .map_err(admission)?
            .policy()
            .kind();
        if kind != Kind::Owner {
            return Err(refusal("capability_unavailable", "usage"));
        }
        let now = self.clock.now();
        let deployment = in_force(db, &request.deployment_id, request.revision).await?;
        check_installed(&deployment.installed)?;
        let plan_sha256 = plan_digest(&deployment.installed.plan).map_err(refused)?;
        let (scope, rights_validated) =
            rows::scope(db, &request.deployment_id, request.revision, &plan_sha256).await?;
        let schedules = Schedules::new(self.store.clone(), kind);
        check_mandate(&mut schedules.join(db).await?, &scope, now).await?;
        check_rights(rights_validated, now)?;
        let timing = request
            .timing
            .clone()
            .validate(now)
            .map_err(|error| refusal(error.code(), "timing"))?;
        let first_at_ms = timing
            .next_after(None)
            .ok_or_else(|| refusal("validation_failed", "timing"))?;

        let schedule_id = staging::uuid().map_err(refused)?;
        rows::insert_schedule(db, request, &schedule_id, &timing).await?;
        // The planner must read exactly what was agreed.
        let stored = schedules.join(db).await?.schedule(&schedule_id).await?;
        if stored.is_none_or(|stored| stored.scope != scope || stored.timing != timing) {
            return Err(refusal("integrity_failed", "schedule"));
        }
        Ok(Inserted {
            schedule_id,
            first_at_ms,
            now,
        })
    }

    /// Planner that starts the scheduled departures of this space. Create it
    /// once per process, when the space can start work: the deadlines before
    /// this call count as missed. The caller runs it and stops it.
    pub fn planner(
        self: &Arc<Self>,
    ) -> Result<schedule::Planner<impl ScheduleStore, impl DepartureLauncher>> {
        let kind = self.gate.storage().map_err(admission)?.kind();
        let departures = Departures {
            launches: self.clone(),
            schedules: Schedules::new(self.store.clone(), kind),
        };
        Ok(schedule::Planner::new(
            departures.clone(),
            departures.clone(),
            departures,
        ))
    }
}

impl<M, C> schedule::Clock for Departures<M, C>
where
    M: ModelAccess,
    C: Clock + Send + Sync,
{
    fn now_ms(&self) -> i64 {
        self.launches.clock.now()
    }
}

impl<M, C> ScheduleStore for Departures<M, C>
where
    M: ModelAccess,
    C: Clock + Send + Sync,
{
    type Transaction<'a>
        = SqliteTransaction<'a>
    where
        Self: 'a;

    /// Also record the end of finished runs. Otherwise the run of the day before
    /// would still occupy its deployment.
    async fn begin(&self) -> Result<SqliteTransaction<'_>> {
        let mut tx = self.schedules.begin().await?;
        rows::end_finished(tx.db(), self.launches.clock.now()).await?;
        Ok(tx)
    }
}

impl<M, C> DepartureLauncher for Departures<M, C>
where
    M: ModelAccess + 'static,
    C: Clock + Send + Sync + 'static,
{
    async fn launch(&self, occurrence: &Occurrence, clock: &ObservedClock) -> Result<()> {
        let cause = Cause::Deadline {
            occurrence: occurrence.clone(),
            clock: clock.clone(),
        };
        self.launches.admit(cause).await.map(|_| ())
    }
}
