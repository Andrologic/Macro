//! Scheduled departures of a space, admitted by [`Launches`].
use super::{admission, rows, Cause, Launches, ModelAccess};
use crate::{
    connect::producer::Clock,
    schedule::{Schedules, SqliteTransaction},
};
use argentic_runtime::persistence::Result;
use macro_engine::schedule::{self, DepartureLauncher, ObservedClock, Occurrence, ScheduleStore};
use std::sync::Arc;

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
