use super::{Mandate, MandateRefusal, MandateScope, Timing};
use argentic_runtime::persistence::Result;
use std::future::Future;

/// Schedule of one deployment, with the revision currently in force.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Schedule {
    /// Identifier of the schedule.
    pub id: String,
    /// Deployment to start and everything its mandate must cover.
    pub scope: MandateScope,
    /// Recurrence in the user's time zone.
    pub timing: Timing,
    /// Last deadline reserved or refused.
    pub handled_through_ms: Option<i64>,
    /// Whether the user or an administrator suspended the deployment.
    pub suspended: bool,
}

/// One deadline reserved for a departure, identified by `schedule_id` and `due_at_ms`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Occurrence {
    /// Schedule that produced the deadline.
    pub schedule_id: String,
    /// Agreed instant, in milliseconds since the Unix epoch.
    pub due_at_ms: i64,
    /// Deployment and revision in force when the deadline was reserved.
    pub scope: MandateScope,
}

/// Why a deadline passed without a departure.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    /// The deployment was suspended.
    Suspended,
    /// The server was stopped or unable to act at that time.
    Missed,
    /// The mandate did not allow the departure.
    Mandate(MandateRefusal),
    /// The deployment was still running, or waiting for a decision.
    DeploymentBusy {
        /// Active run, once it is known.
        system_id: Option<String>,
    },
    /// Another system used the only run allowed in an invited space.
    SpaceBusy {
        /// Active run, once it is known.
        system_id: Option<String>,
    },
}

impl Refusal {
    /// Stable code to store and to show in Operate.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Suspended => "deployment_suspended",
            Self::Missed => "schedule_missed",
            Self::Mandate(refusal) => refusal.code(),
            Self::DeploymentBusy { .. } => "deployment_busy",
            Self::SpaceBusy { .. } => "space_busy",
        }
    }
}

/// Consecutive deadlines refused for the same reason.
///
/// A long outage gives one record, not one per deadline.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefusedDepartures {
    /// Schedule that produced the deadlines.
    pub schedule_id: String,
    /// First refused deadline.
    pub first_due_at_ms: i64,
    /// Last refused deadline, equal to the first when there is only one.
    pub last_due_at_ms: i64,
    /// Common reason.
    pub refusal: Refusal,
}

/// Final result of a reserved deadline.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// The run exists. Its own state then belongs to the engine's journal.
    Started {
        /// Identifier of the run.
        system_id: String,
    },
    /// No run was created.
    Failed {
        /// Stable code of the failure.
        code: String,
    },
    /// The server stopped before creating a run. The departure is not retried.
    Interrupted,
}

/// What currently prevents a deployment from starting.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Occupancy {
    /// Nothing.
    Free,
    /// The same deployment already has an unfinished run or reservation.
    Deployment {
        /// Active run, once it is known.
        system_id: Option<String>,
    },
    /// An invited space already uses its only run for another deployment.
    Space {
        /// Active run, once it is known.
        system_id: Option<String>,
    },
}

/// Durable schedules, mandates and results of a single space.
pub trait ScheduleStore: Send + Sync {
    /// Exclusive write transaction.
    type Transaction<'a>: ScheduleTransaction
    where
        Self: 'a;

    /// Begin a transaction that excludes every other writer, including those
    /// applying a revocation, a suspension or an update. With SQLite, use
    /// `BEGIN IMMEDIATE`.
    fn begin(&self) -> impl Future<Output = Result<Self::Transaction<'_>>> + Send;
}

/// Operations that share one transaction. Dropping it must undo all of them.
pub trait ScheduleTransaction: Send {
    /// Record `now_ms` if it is the latest instant ever seen by the instance,
    /// and return the latest one recorded before this call.
    fn observe_clock(&mut self, now_ms: i64) -> impl Future<Output = Result<i64>> + Send;

    /// List the schedules, including suspended ones.
    fn schedule_ids(&mut self) -> impl Future<Output = Result<Vec<String>>> + Send;

    /// Read one schedule. Unreadable data is an error limited to this schedule.
    fn schedule(&mut self, id: &str) -> impl Future<Output = Result<Option<Schedule>>> + Send;

    /// Read the current mandate of a deployment, even when revoked or expired.
    fn mandate(
        &mut self,
        deployment_id: &str,
    ) -> impl Future<Output = Result<Option<Mandate>>> + Send;

    /// Tell what prevents the deployment from starting, counting reservations
    /// not yet settled and runs waiting for a decision.
    /// At launch, exclude only the reservation being admitted.
    fn occupancy(
        &mut self,
        deployment_id: &str,
        except: Option<&Occurrence>,
    ) -> impl Future<Output = Result<Occupancy>> + Send;

    /// Record refused deadlines and mark them handled through the last one.
    fn refuse(&mut self, refused: &RefusedDepartures) -> impl Future<Output = Result<()>> + Send;

    /// Reserve a deadline and mark it handled. Fail if it was already reserved.
    fn reserve(&mut self, occurrence: &Occurrence) -> impl Future<Output = Result<()>> + Send;

    /// List reservations without a result.
    fn unsettled(&mut self) -> impl Future<Output = Result<Vec<Occurrence>>> + Send;

    /// Find the run linked to a reservation by the launch transaction.
    fn linked_run(
        &mut self,
        occurrence: &Occurrence,
    ) -> impl Future<Output = Result<Option<String>>> + Send;

    /// Return the durable result. A suspension during preparation can have
    /// finalized the reservation before the launcher reported its failure.
    fn settle(
        &mut self,
        occurrence: &Occurrence,
        outcome: Outcome,
    ) -> impl Future<Output = Result<Outcome>> + Send;

    /// Make every change durable.
    fn commit(self) -> impl Future<Output = Result<()>> + Send;
}
