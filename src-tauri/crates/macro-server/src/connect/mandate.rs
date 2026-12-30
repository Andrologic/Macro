//! Mandate that lets a deployment start work while Connect is unreachable.
use super::{
    canonical::{date, millis, text, timestamp, typed},
    ensure,
    identity::Binding,
    message::Message,
    operation::Operation,
    Check, Code, MANDATE_MS,
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MandateState {
    Active,
    Revoked,
}

/// Mandate bound to one account, instance, space, deployment revision and plan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Mandate {
    pub mandate_id: String,
    pub revision: i64,
    pub account_id: String,
    pub instance_id: String,
    pub space_id: String,
    pub deployment_id: String,
    pub deployment_revision: i64,
    pub plan_sha256: String,
    pub state: MandateState,
    pub validated_at: String,
    pub expires_at: String,
    pub revoked_at: Option<String>,
    pub applied_through_sequence: i64,
}

impl Mandate {
    pub fn is_revoked(&self) -> bool {
        self.state == MandateState::Revoked
    }

    pub(super) fn validated_ms(&self) -> Check<i64> {
        millis(&self.validated_at)
    }

    pub(super) fn expires_ms(&self) -> Check<i64> {
        millis(&self.expires_at)
    }

    pub fn check(&self) -> Check {
        let lifetime = self.expires_ms()? - self.validated_ms()?;
        ensure(lifetime > 0 && lifetime <= MANDATE_MS, "mandate_lifetime")?;
        ensure(
            self.is_revoked() == self.revoked_at.is_some(),
            "mandate_state",
        )
    }
}

/// Work about to start, read from the durable state of the instance.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct DepartureScope {
    pub account_id: String,
    pub instance_id: String,
    pub space_id: String,
    pub deployment_id: String,
    pub deployment_revision: i64,
    pub plan_sha256: String,
}

/// Decide whether a departure is allowed. `last_observed` is the latest time the
/// instance ever recorded, so a clock set back never extends a mandate.
pub fn evaluate_departure(
    mandate: &Mandate,
    scope: &DepartureScope,
    now: i64,
    last_observed: i64,
) -> Check {
    mandate.check().map_err(|_| Code("mandate_invalid"))?;
    ensure(
        mandate.account_id == scope.account_id
            && mandate.instance_id == scope.instance_id
            && mandate.space_id == scope.space_id
            && mandate.deployment_id == scope.deployment_id
            && mandate.deployment_revision == scope.deployment_revision
            && mandate.plan_sha256 == scope.plan_sha256,
        "mandate_scope",
    )?;
    ensure(!mandate.is_revoked(), "mandate_revoked")?;
    ensure(
        now >= last_observed && now >= mandate.validated_ms()?,
        "clock_untrusted",
    )?;
    ensure(now < mandate.expires_ms()?, "mandate_expired")
}

/// Admit a validation answered by Connect. The delay counts from the moment the
/// request was sent, so a slow answer gives no extra time. `applied_through` is
/// read again after the answer: a revocation applied meanwhile cancels it.
pub fn admit_validation(
    mandate: &Mandate,
    request: &Message,
    response: &Message,
    started: i64,
    now: i64,
    applied_through: i64,
) -> Check<Mandate> {
    check_validation(request, response)?;
    let result = response.result();
    ensure(
        mandate.account_id == request.account_id()
            && request.instance_id() == Some(mandate.instance_id.as_str())
            && result["mandate_revision"] == mandate.revision
            && result["mandate_id"] == *mandate.mandate_id
            && result["deployment_id"] == *mandate.deployment_id
            && result["deployment_revision"] == mandate.deployment_revision
            && result["plan_sha256"] == *mandate.plan_sha256,
        "mandate_scope",
    )?;
    ensure(!mandate.is_revoked(), "mandate_revoked")?;
    ensure(
        result["applied_through_sequence"] == applied_through
            && applied_through >= mandate.applied_through_sequence,
        "revocations_pending",
    )?;
    let validated = date(&result["validated_at"])?;
    let expires = date(&result["expires_at"])?;
    ensure(validated >= mandate.validated_ms()?, "stale_revision")?;
    let deadline = expires.min(started + (expires - validated));
    ensure(
        now >= started && now < deadline && deadline > validated,
        "clock_untrusted",
    )?;
    Ok(Mandate {
        validated_at: text(&result["validated_at"]).to_owned(),
        expires_at: timestamp(deadline)?,
        applied_through_sequence: applied_through,
        ..mandate.clone()
    })
}

fn check_validation(request: &Message, response: &Message) -> Check {
    ensure(
        request.operation() == Operation::MandateValidate
            && response.is_response()
            && request.validate_exchange(response).is_ok(),
        "validation_failed",
    )
}

/// Current Connect state, read alongside the mandate.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceRightsAuthority {
    pub authority: bool,
    pub account_active: bool,
    pub instance_active: bool,
    pub binding: Binding,
    pub rights_generation: i64,
    pub revocation_sequence: i64,
}

/// Check whether Connect can attest the requested rights.
pub fn inspect_space_rights(request: &Message, state: &SpaceRightsAuthority) -> Check {
    ensure(
        request.is_request() && request.operation() == Operation::MandateValidate,
        "validation_failed",
    )?;
    let body = request.body();
    let asked = body.get("space_rights").ok_or(Code("validation_failed"))?;
    let binding = &state.binding;
    ensure(
        request.account_id() == binding.account_id
            && request.instance_id() == Some(binding.instance_id.as_str())
            && asked["space_id"] == binding.space_id,
        "not_found",
    )?;
    ensure(
        state.authority && state.account_active && state.instance_active,
        "forbidden",
    )?;
    ensure(
        asked["rights_generation"] == state.rights_generation,
        "stale_rights",
    )?;
    ensure(
        body["applied_through_sequence"] == state.revocation_sequence,
        "revocations_pending",
    )
}

/// Space read again in the write transaction.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct SpaceRights {
    pub relay_origin: String,
    pub account_id: String,
    pub instance_id: String,
    pub space_id: String,
    pub rights_generation: i64,
    pub rights_validated_at_ms: i64,
}

pub struct SpaceRightsContext<'a> {
    /// Origin of the TLS connection, never taken from a message.
    pub relay_origin: &'a str,
    pub started: i64,
    pub now: i64,
    /// Persistent clock floor of the space.
    pub last_observed: i64,
    pub applied_through: i64,
}

/// Return the validation time to persist alongside the renewed mandate.
pub fn admit_space_rights(
    space: &SpaceRights,
    request: &Message,
    response: &Message,
    context: &SpaceRightsContext<'_>,
) -> Check<i64> {
    check_validation(request, response)?;
    let proof = response
        .result()
        .get("space_rights")
        .ok_or(Code("space_rights_missing"))?;
    admit_space_proof(space, &typed(proof)?, context)
}

/// The same proof, with a mandate or alone.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SpaceRightsProof {
    pub account_id: String,
    pub instance_id: String,
    pub space_id: String,
    pub rights_generation: i64,
    pub validated_at: String,
    pub applied_through_sequence: i64,
}

/// Return the validation time to persist, never later than the question.
pub fn admit_space_proof(
    space: &SpaceRights,
    proof: &SpaceRightsProof,
    context: &SpaceRightsContext<'_>,
) -> Check<i64> {
    ensure(
        context.relay_origin == space.relay_origin,
        "relay_untrusted",
    )?;
    ensure(
        proof.account_id == space.account_id
            && proof.instance_id == space.instance_id
            && proof.space_id == space.space_id,
        "space_rights_scope",
    )?;
    ensure(
        proof.rights_generation == space.rights_generation,
        "stale_rights",
    )?;
    ensure(
        proof.applied_through_sequence == context.applied_through,
        "revocations_pending",
    )?;
    let validated = millis(&proof.validated_at)?.min(context.started);
    ensure(
        context.now >= context.started
            && context.now >= context.last_observed
            && context.now < validated + MANDATE_MS,
        "clock_untrusted",
    )?;
    ensure(validated >= space.rights_validated_at_ms, "stale_revision")?;
    Ok(validated)
}
