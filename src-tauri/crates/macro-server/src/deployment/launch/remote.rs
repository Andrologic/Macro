//! `schedule.create` of the contract, with the receipt of its remote author.
use super::{Launches, ModelAccess, ScheduleRequest};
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

impl<M, C> Launches<M, C>
where
    M: ModelAccess + 'static,
    C: Clock + Send + Sync + 'static,
{
    /// Answer one opened request. The scope comes from verified state, never from
    /// the message. A refusal leaves neither a schedule nor a receipt, so the same
    /// operation may be sent again. Nothing starts here.
    pub async fn handle_schedule(
        &self,
        request: &Message,
        scope: Scope<'_>,
        gate: &impl Gate,
    ) -> Check<Message> {
        authorize(request, scope)?;
        check(
            request.operation() == Operation::ScheduleCreate,
            "capability_unavailable",
        )?;
        let (Actor::Session { device, .. }, Some(rights)) = (scope.actor, scope.rights) else {
            return Err(Code("forbidden"));
        };
        let caller = Caller {
            device,
            binding: scope.binding,
            generation: rights.generation,
        };
        let schedule = schedule_request(request, &caller)?;
        let mut db = self.store.pool().acquire().await?;
        store::check_space(&mut db, caller.binding).await?;
        // A repetition has no effect, so the relay has nothing to authorize.
        if let Some(answer) = replay(&mut db, Family::Schedule, request, device).await? {
            return Ok(answer);
        }
        // The relay answers while nothing is locked.
        drop(db);
        let permit = Permit::ask(&self.clock, gate).await?;
        let result = self
            .create_remote(request, &schedule, &caller, gate, &permit)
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
    async fn create_remote(
        &self,
        request: &Message,
        schedule: &ScheduleRequest,
        caller: &Caller<'_>,
        gate: &impl Gate,
        permit: &Permit,
    ) -> Check<Message> {
        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        permit.recheck(&mut tx, &self.clock, caller, gate).await?;
        // Another attempt may have finished during the authorization.
        if let Some(answer) = replay(&mut tx, Family::Schedule, request, caller.device).await? {
            return Ok(answer);
        }
        let inserted = self
            .insert_schedule(&mut tx, schedule)
            .await
            .map_err(refused)?;
        check(inserted.now < permit.deadline, "unavailable")?;
        let result = json!({
            "schedule_id": inserted.schedule_id,
            "deployment_id": schedule.deployment_id,
            "deployment_revision": schedule.revision,
            "first_at_ms": inserted.first_at_ms,
            "run_started": false,
        });
        let receipt = Receipt::applied(request, caller.device, inserted.now, result)?;
        commit(tx, request, &receipt, &schedule.deployment_id, inserted.now).await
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
