//! `deployment.suspend`, `deployment.resume` and `schedule.clear` of the contract.
//!
//! None of them starts, stops or repeats a run. A deployment already in the
//! requested state gives `stale_revision`, so that its author reads it again.
use super::{
    admission, check_installed, check_mandate, check_rights, refusal, refused, rows, store,
    InstalledVersion, Launches, ModelAccess,
};
use crate::{
    connect::{message::Message, operation::Operation, producer::Clock, Check, Code},
    connections::providers::ProviderCatalog,
    host::Kind,
    policy::Policy,
    schedule::{Schedules, SqliteTransaction},
};
use argentic_runtime::persistence::Result;
use macro_engine::schedule::{Refusal, RefusedDepartures, ScheduleTransaction};
use serde_json::{json, Value};
use sqlx::SqliteConnection;

/// Change of the departures of a deployment.
pub(super) struct Change {
    pub operation: Operation,
    pub deployment_id: String,
    /// Revision that the author has read.
    pub revision: i64,
}

impl Change {
    /// Fields of a request whose shape is already checked.
    pub fn read(request: &Message) -> Check<Self> {
        let operation = request.operation();
        if !matches!(
            operation,
            Operation::DeploymentSuspend | Operation::DeploymentResume | Operation::ScheduleClear
        ) {
            return Err(Code("capability_unavailable"));
        }
        let body = &request.value()["body"];
        let invalid = || Code("validation_failed");
        Ok(Self {
            operation,
            deployment_id: body["deployment_id"]
                .as_str()
                .ok_or_else(invalid)?
                .to_owned(),
            revision: body["expected_revision"].as_i64().ok_or_else(invalid)?,
        })
    }

    /// Deployment in service at this revision, suspended or not.
    async fn target(&self, db: &mut SqliteConnection) -> Result<store::Deployment> {
        let deployment = store::deployment(db, &self.deployment_id)
            .await
            .map_err(refused)?
            .ok_or_else(|| refusal("not_found", "deployment"))?;
        current(deployment.revision == self.revision)?;
        Ok(deployment)
    }
}

/// Version whose accesses are checked again in the transaction of the resumption.
pub(super) struct Resumption {
    catalog: ProviderCatalog,
    version: InstalledVersion,
}

impl<M, C> Launches<M, C>
where
    M: ModelAccess + 'static,
    C: Clock + Send + Sync + 'static,
{
    /// Read the installed version as a departure would. Writes nothing.
    pub(super) async fn read_resumption(&self, change: &Change) -> Result<Resumption> {
        owned(&self.gate.storage().map_err(admission)?)?;
        let deployment = {
            let mut db = self.store.pool().acquire().await?;
            change.target(&mut db).await?
        };
        current(deployment.suspended)?;
        let catalog = self.catalog().await?;
        let version = self.read_version(deployment, &catalog).await?;
        Ok(Resumption { catalog, version })
    }

    /// Apply the change in the write transaction of the caller, which has checked
    /// the author and records the receipt. Return the result of the contract.
    pub(super) async fn change(
        &self,
        db: &mut SqliteConnection,
        change: &Change,
        ready: Option<&Resumption>,
        now: i64,
    ) -> Result<Value> {
        let id = change.deployment_id.as_str();
        let mut result = json!({ "deployment_id": id, "deployment_revision": change.revision });
        if change.operation == Operation::DeploymentResume {
            let ready = ready.ok_or_else(|| refusal("unavailable", "version"))?;
            self.resume(db, change, ready, now).await?;
            result["state"] = "active".into();
            result["run_started"] = false.into();
            return Ok(result);
        }
        // Both only remove departures. They stay possible when the host closed the
        // space, or when a mandate or the rights of the space have expired.
        owned(&self.gate.storage().map_err(admission)?)?;
        change.target(db).await?;
        if change.operation == Operation::DeploymentSuspend {
            current(rows::set_suspended(db, id, true).await?)?;
            result["state"] = "suspended".into();
        } else {
            current(rows::clear_schedules(db, id).await?)?;
            result["schedule"] = "none".into();
        }
        store::advance_clock(db, now).await.map_err(refused)?;
        Ok(result)
    }

    /// Everything that a departure requires, except a free deployment: the runs in
    /// progress go on.
    async fn resume(
        &self,
        db: &mut SqliteConnection,
        change: &Change,
        ready: &Resumption,
        now: i64,
    ) -> Result<()> {
        let id = change.deployment_id.as_str();
        let policy = self
            .gate
            .admit(db)
            .await
            .map_err(admission)?
            .policy()
            .clone();
        owned(&policy)?;
        let deployment = change.target(db).await?;
        current(deployment.suspended)?;
        check_installed(&deployment.installed)?;
        let (scope, rights_validated) =
            rows::scope(db, id, change.revision, &ready.version.plan_sha256).await?;
        let schedules = Schedules::new(self.store.clone(), policy.kind());
        check_mandate(&mut schedules.join(db).await?, &scope, now).await?;
        check_rights(rights_validated, now)?;
        self.check_access(db, &ready.catalog, &ready.version)
            .await?;

        let ids = rows::schedule_ids(db, id).await?;
        let mut tx = schedules.join(db).await?;
        for schedule in ids {
            skip_due(&mut tx, &schedule, now).await?;
        }
        drop(tx);
        current(rows::set_suspended(db, id, false).await?)
    }
}

/// Refuse the deadlines reached during the suspension, as the planner would have.
/// Otherwise the latest one could still be within its tolerance and start now.
async fn skip_due(tx: &mut SqliteTransaction<'_>, id: &str, now: i64) -> Result<()> {
    let schedule = tx
        .schedule(id)
        .await?
        .ok_or_else(|| refusal("integrity_failed", "schedule"))?;
    let timing = &schedule.timing;
    let Some(first) = timing
        .next_after(schedule.handled_through_ms)
        .filter(|first| *first <= now)
    else {
        return Ok(());
    };
    let last = timing
        .latest_through(now)
        .map_or(first, |last| last.max(first));
    tx.refuse(&RefusedDepartures {
        schedule_id: schedule.id,
        first_due_at_ms: first,
        last_due_at_ms: last,
        refusal: Refusal::Suspended,
    })
    .await
}

fn owned(policy: &Policy) -> Result<()> {
    if policy.kind() == Kind::Owner {
        Ok(())
    } else {
        Err(refusal("capability_unavailable", "usage"))
    }
}

/// The author must read the deployment again when it is not as expected.
fn current(expected: bool) -> Result<()> {
    if expected {
        Ok(())
    } else {
        Err(refusal("stale_revision", "deployment"))
    }
}
