//! Mandate that lets a deployment start work while Connect is unreachable.
use super::{
    canonical::{date, millis, text, timestamp},
    ensure,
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
    ensure(
        request.operation() == Operation::MandateValidate
            && response.is_response()
            && request.validate_exchange(response).is_ok(),
        "validation_failed",
    )?;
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
