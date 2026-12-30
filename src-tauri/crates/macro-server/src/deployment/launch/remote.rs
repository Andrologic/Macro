//! `schedule.create` of the contract, and the operations of [`super::lifecycle`],
//! with the receipt of their remote author.
use super::{
    lifecycle::{Change, Resumption},
    Launches, ModelAccess, ScheduleRequest,
};
use crate::{
    connect::{
        canonical::canonical_json,
        message::Message,
        operation::Operation,
        producer::Clock,
        receipt::Receipt,
        rights::{authorize, Actor, Scope},
        Check, Code,
    },
    deployment::{
        check, commit, replay,
        store::{self, Family},
        Caller, Gate, Permit,
    },
};
use argentic_runtime::persistence::dto::EngineFailure;
use macro_engine::schedule::{Repeat, TimingInput};
use serde::Deserialize;
use serde_json::json;

/// Effect of an opened request.
enum Command {
    Create(ScheduleRequest),
    Change(Change),
}

impl Command {
    fn read(request: &Message, caller: &Caller<'_>) -> Check<Self> {
        match request.operation() {
            Operation::ScheduleCreate => schedule_request(request, caller).map(Self::Create),
            _ => Change::read(request).map(Self::Change),
        }
    }

    fn deployment_id(&self) -> &str {
        match self {
            Self::Create(schedule) => &schedule.deployment_id,
            Self::Change(change) => &change.deployment_id,
        }
    }
}

impl<M, C> Launches<M, C>
where
    M: ModelAccess + 'static,
    C: Clock + Send + Sync + 'static,
{
    /// Answer one opened request. The scope comes from verified state, never from
    /// the message. A refusal leaves neither an effect nor a receipt, so the same
    /// operation may be sent again. Nothing starts here.
    pub async fn handle_schedule(
        &self,
        request: &Message,
        scope: Scope<'_>,
        gate: &impl Gate,
    ) -> Check<Message> {
        authorize(request, scope)?;
        let (Actor::Session { device, .. }, Some(rights)) = (scope.actor, scope.rights) else {
            return Err(Code("forbidden"));
        };
        let caller = Caller {
            device,
            binding: scope.binding,
            generation: rights.generation,
        };
        let command = Command::read(request, &caller)?;
        let mut db = self.store.pool().acquire().await?;
        store::check_space(&mut db, caller.binding).await?;
        // A repetition has no effect, so the relay has nothing to authorize.
        if let Some(answer) = replay(&mut db, Family::Schedule, request, device).await? {
            return Ok(answer);
        }
        // The relay answers while nothing is locked.
        drop(db);
        // Reading the version takes time that the authorization would not leave.
        let ready = match &command {
            Command::Change(change) if change.operation == Operation::DeploymentResume => {
                Some(self.read_resumption(change).await.map_err(refused)?)
            }
            _ => None,
        };
        let permit = Permit::ask(&self.clock, gate).await?;
        let result = self
            .apply_remote(request, &command, ready.as_ref(), &caller, gate, &permit)
            .await;
        if result.is_err() {
            // As for a local command, the refusal rolled back the time it was
            // based on.
            let mut db = self.store.pool().acquire().await?;
            store::advance_clock(&mut db, self.clock.now()).await?;
        }
        result
    }

    /// The write lock covers the rights, the replay, every check, the rows and the
    /// receipt.
    async fn apply_remote(
        &self,
        request: &Message,
        command: &Command,
        ready: Option<&Resumption>,
        caller: &Caller<'_>,
        gate: &impl Gate,
        permit: &Permit,
    ) -> Check<Message> {
        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        let (now, _) = permit.recheck(&mut tx, &self.clock, caller, gate).await?;
        // Another attempt may have finished during the authorization.
        if let Some(answer) = replay(&mut tx, Family::Schedule, request, caller.device).await? {
            return Ok(answer);
        }
        // A missing field keeps legacy semantics. Explicit null requires no
        // pending departure. Replacement, revision check, cancellation of a
        // reservation and receipt share this transaction or all roll back.
        if let Some(expected) = request.value()["body"].get("expected_schedule_id") {
            let id = command.deployment_id();
            super::super::inventory::expect_schedule(&mut tx, id, expected.as_str()).await?;
            if matches!(command, Command::Create(_)) && expected.is_string() {
                check(
                    super::rows::clear_schedules(&mut tx, id)
                        .await
                        .map_err(refused)?,
                    "stale_revision",
                )?;
            }
        }
        let (now, result) = match command {
            Command::Create(schedule) => {
                let inserted = self
                    .insert_schedule(&mut tx, schedule)
                    .await
                    .map_err(refused)?;
                let result = json!({
                    "schedule_id": inserted.schedule_id,
                    "deployment_id": schedule.deployment_id,
                    "deployment_revision": schedule.revision,
                    "first_at_ms": inserted.first_at_ms,
                    "run_started": false,
                });
                (inserted.now, result)
            }
            Command::Change(change) => {
                let changed = self.change(&mut tx, change, ready, now).await;
                (now, changed.map_err(refused)?)
            }
        };
        check(self.clock.now() < permit.deadline, "unavailable")?;
        let receipt = Receipt::applied(request, caller.device, now, result)?;
        commit(tx, request, &receipt, command.deployment_id(), now).await
    }
}

/// Fields of a request whose shape is already checked.
fn schedule_request(request: &Message, caller: &Caller<'_>) -> Check<ScheduleRequest> {
    let invalid = || Code("validation_failed");
    let body = &request.value()["body"];
    let text = |value: &serde_json::Value| value.as_str().map(str::to_owned).ok_or_else(invalid);
    let timing = &body["timing"];
    Ok(ScheduleRequest {
        operation_id: text(&body["operation_id"])?,
        actor_id: canonical_json(&json!(caller.device))?,
        deployment_id: text(&body["deployment_id"])?,
        revision: body["expected_revision"].as_i64().ok_or_else(invalid)?,
        timing: TimingInput {
            first_at_ms: timing["first_at_ms"].as_i64().ok_or_else(invalid)?,
            time_zone: text(&timing["time_zone"])?,
            repeat: Repeat::deserialize(&timing["repeat"]).map_err(|_| invalid())?,
        },
    })
}

/// Code for the author. The storage and the admission of the space may recover;
/// any other internal reason is final and not detailed.
fn refused(error: EngineFailure) -> Code {
    let code = error.code.as_str();
    Code::known(code).unwrap_or(if code == "STORAGE" || code.starts_with("SPACE_") {
        Code("unavailable")
    } else {
        Code("validation_failed")
    })
}
