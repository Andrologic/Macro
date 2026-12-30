use chrono::{DateTime, TimeDelta, Utc};
use serde::{Deserialize, Serialize};

/// Longest time a mandate stays usable after Connect last validated it.
const MAX_LIFETIME: TimeDelta = TimeDelta::hours(24);

/// Why a mandate does not allow a departure or a renewal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum MandateRefusal {
    /// The deployment has no mandate.
    #[error("The deployment has no mandate")]
    Missing,
    /// The stored mandate contradicts itself or lasts more than 24 hours.
    #[error("The mandate is invalid")]
    Invalid,
    /// The mandate covers another account, space, deployment, revision or plan.
    #[error("The mandate does not cover this deployment")]
    Scope,
    /// The mandate was revoked. This is permanent.
    #[error("The mandate was revoked")]
    Revoked,
    /// The clock is behind an instant this instance has already seen.
    #[error("The clock moved backwards")]
    ClockUntrusted,
    /// Connect has not validated the mandate for 24 hours.
    #[error("The mandate expired")]
    Expired,
    /// Known revocations must be applied before the mandate is renewed.
    #[error("Revocations must be applied before renewing the mandate")]
    RevocationsPending,
    /// The validation is older than the one already stored.
    #[error("The validation is older than the current one")]
    StaleValidation,
}

impl MandateRefusal {
    /// Stable code. All but `mandate_missing` come from the `macro-server-1` rules.
    pub fn code(self) -> &'static str {
        match self {
            Self::Missing => "mandate_missing",
            Self::Invalid => "mandate_invalid",
            Self::Scope => "mandate_scope",
            Self::Revoked => "mandate_revoked",
            Self::ClockUntrusted => "clock_untrusted",
            Self::Expired => "mandate_expired",
            Self::RevocationsPending => "revocations_pending",
            Self::StaleValidation => "stale_revision",
        }
    }
}

/// Everything a mandate must match exactly before a departure.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MandateScope {
    /// Account that owns the space.
    pub account_id: String,
    /// Connect instance paired with the space.
    pub instance_id: String,
    /// Private space.
    pub space_id: String,
    /// Deployment to start.
    pub deployment_id: String,
    /// Revision in force at departure.
    pub deployment_revision: u64,
    /// Fingerprint of the approved plan.
    pub plan_sha256: String,
}

/// Whether the user still authorizes departures.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MandateState {
    /// Usable until it expires.
    Active,
    /// Permanently withdrawn.
    Revoked,
}

/// Durable authorization for scheduled departures, as defined by `macro-server-1`.
///
/// Reading one proves nothing: call [`Mandate::check_departure`] each time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[allow(missing_docs)] // The contract documents these fields.
pub struct Mandate {
    pub mandate_id: String,
    pub revision: u64,
    pub account_id: String,
    pub instance_id: String,
    pub space_id: String,
    pub deployment_id: String,
    pub deployment_revision: u64,
    pub plan_sha256: String,
    pub state: MandateState,
    pub validated_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
    pub revoked_at: Option<DateTime<Utc>>,
    pub applied_through_sequence: u64,
}

/// Authenticated context in which this instance sent `mandate.validate`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MandateValidationRequest {
    /// Account named by the request.
    pub account_id: String,
    /// Instance that sent the request.
    pub instance_id: String,
    /// Instant just before sending, in milliseconds since the Unix epoch.
    pub started_at_ms: i64,
}

/// Result of `mandate.validate`, already authenticated and matched to its request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[allow(missing_docs)] // The contract documents these fields.
pub struct MandateValidation {
    pub mandate_id: String,
    pub mandate_revision: u64,
    pub deployment_id: String,
    pub deployment_revision: u64,
    pub plan_sha256: String,
    pub applied_through_sequence: u64,
    pub validated_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
}

fn valid_lifetime(validated_at: DateTime<Utc>, expires_at: DateTime<Utc>) -> bool {
    let lifetime = expires_at - validated_at;
    lifetime > TimeDelta::zero() && lifetime <= MAX_LIFETIME
}

impl Mandate {
    /// Allow or refuse a departure at `now_ms`.
    ///
    /// `last_observed_ms` is the latest instant this instance ever recorded,
    /// including before a restart, so moving the clock back gains no time.
    /// Expiry is exclusive: a departure exactly 24 hours later is refused.
    pub fn check_departure(
        &self,
        scope: &MandateScope,
        now_ms: i64,
        last_observed_ms: i64,
    ) -> Result<(), MandateRefusal> {
        if !valid_lifetime(self.validated_at, self.expires_at)
            || (self.state == MandateState::Revoked) != self.revoked_at.is_some()
        {
            return Err(MandateRefusal::Invalid);
        }
        if self.account_id != scope.account_id
            || self.instance_id != scope.instance_id
            || self.space_id != scope.space_id
            || self.deployment_id != scope.deployment_id
            || self.deployment_revision != scope.deployment_revision
            || self.plan_sha256 != scope.plan_sha256
        {
            return Err(MandateRefusal::Scope);
        }
        if self.state == MandateState::Revoked {
            return Err(MandateRefusal::Revoked);
        }
        if now_ms < last_observed_ms || now_ms < self.validated_at.timestamp_millis() {
            return Err(MandateRefusal::ClockUntrusted);
        }
        if now_ms >= self.expires_at.timestamp_millis() {
            return Err(MandateRefusal::Expired);
        }
        Ok(())
    }

    /// Withdraw the mandate. The first revocation date is kept.
    pub fn revoke(&mut self, revoked_at: DateTime<Utc>) {
        self.state = MandateState::Revoked;
        self.revoked_at.get_or_insert(revoked_at);
    }

    /// Return the mandate renewed by Connect, leaving this one unchanged.
    ///
    /// `applied_through_sequence` is the last revocation applied in storage.
    /// Read it, the mandate and the clock in the transaction that saves the
    /// result. The delay counts from the start of the request, so a slow response
    /// gives no extra time.
    pub fn renewed(
        &self,
        request: &MandateValidationRequest,
        validation: &MandateValidation,
        now_ms: i64,
        applied_through_sequence: u64,
    ) -> Result<Self, MandateRefusal> {
        if !valid_lifetime(validation.validated_at, validation.expires_at) {
            return Err(MandateRefusal::Invalid);
        }
        if self.account_id != request.account_id
            || self.instance_id != request.instance_id
            || self.mandate_id != validation.mandate_id
            || self.revision != validation.mandate_revision
            || self.deployment_id != validation.deployment_id
            || self.deployment_revision != validation.deployment_revision
            || self.plan_sha256 != validation.plan_sha256
        {
            return Err(MandateRefusal::Scope);
        }
        if self.state == MandateState::Revoked {
            return Err(MandateRefusal::Revoked);
        }
        if validation.applied_through_sequence != applied_through_sequence
            || applied_through_sequence < self.applied_through_sequence
        {
            return Err(MandateRefusal::RevocationsPending);
        }
        if validation.validated_at < self.validated_at {
            return Err(MandateRefusal::StaleValidation);
        }
        let expires_at = DateTime::from_timestamp_millis(request.started_at_ms)
            .and_then(|start| {
                start.checked_add_signed(validation.expires_at - validation.validated_at)
            })
            .ok_or(MandateRefusal::ClockUntrusted)?
            .min(validation.expires_at);
        if now_ms < request.started_at_ms
            || now_ms >= expires_at.timestamp_millis()
            || expires_at <= validation.validated_at
        {
            return Err(MandateRefusal::ClockUntrusted);
        }
        Ok(Self {
            validated_at: validation.validated_at,
            expires_at,
            applied_through_sequence,
            ..self.clone()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json, Value};

    const HOUR: i64 = 3_600_000;

    /// Replays the decisions of the shared contract, so Rust and Desktop agree.
    #[test]
    fn follows_every_mandate_scenario_of_the_connect_contract() {
        let scenarios: Vec<Value> = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../contracts/macro-pilot/v2/macro-server/fixtures/scenarios.json"
        )))
        .unwrap();
        let (mut departures, mut renewals) = (0, 0);
        for scenario in scenarios {
            let name = scenario["name"].as_str().unwrap();
            let args = &scenario["args"];
            let millis = |value: &Value| value.as_i64().unwrap();
            let mandate = || from_value::<Mandate>(args[0].clone()).unwrap();
            let (refusal, renewed) = match scenario["check"].as_str().unwrap() {
                "evaluateDeparture" => {
                    departures += 1;
                    let context = &args[1];
                    let scope: MandateScope = from_value(context["scope"].clone()).unwrap();
                    let result = mandate().check_departure(
                        &scope,
                        millis(&context["now"]),
                        millis(&context["lastObservedAt"]),
                    );
                    (result.err(), None)
                }
                "admitMandateValidation" => {
                    renewals += 1;
                    let context = &args[3];
                    let validation = from_value(args[2]["result"].clone()).unwrap();
                    let result = mandate().renewed(
                        &MandateValidationRequest {
                            account_id: from_value(args[1]["account_id"].clone()).unwrap(),
                            instance_id: from_value(args[1]["instance_id"].clone()).unwrap(),
                            started_at_ms: millis(&context["requestStartedAt"]),
                        },
                        &validation,
                        millis(&context["now"]),
                        context["appliedThroughSequence"].as_u64().unwrap(),
                    );
                    (result.as_ref().err().copied(), result.ok())
                }
                _ => continue,
            };
            let expected = &scenario["expected"];
            assert_eq!(
                json!(refusal.map(|code| code.code())),
                expected["code"],
                "{name}"
            );
            if let (Some(renewed), Some(expected)) = (renewed, expected.get("mandate")) {
                assert_eq!(renewed, from_value(expected.clone()).unwrap(), "{name}");
            }
        }
        assert!(departures >= 5 && renewals >= 4, "{departures} {renewals}");
    }

    fn active() -> (Mandate, MandateScope, i64) {
        let response: Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-mandate-read-active.json"
        )))
        .unwrap();
        let mandate: Mandate = from_value(response["result"]["mandate"].clone()).unwrap();
        let scope = MandateScope {
            account_id: mandate.account_id.clone(),
            instance_id: mandate.instance_id.clone(),
            space_id: mandate.space_id.clone(),
            deployment_id: mandate.deployment_id.clone(),
            deployment_revision: mandate.deployment_revision,
            plan_sha256: mandate.plan_sha256.clone(),
        };
        let start = mandate.validated_at.timestamp_millis();
        (mandate, scope, start)
    }

    #[test]
    fn contradictory_or_overlong_mandates_never_allow_a_departure() {
        let (mandate, scope, start) = active();
        let mut overlong = mandate.clone();
        overlong.expires_at += TimeDelta::milliseconds(1);
        let mut undated = mandate.clone();
        undated.state = MandateState::Revoked;
        let mut contradictory = mandate;
        contradictory.revoked_at = Some(contradictory.validated_at);
        for invalid in [overlong, undated, contradictory] {
            assert_eq!(
                invalid.check_departure(&scope, start, start),
                Err(MandateRefusal::Invalid)
            );
        }
    }

    #[test]
    fn every_part_of_the_scope_must_match() {
        let (mandate, scope, start) = active();
        assert_eq!(mandate.check_departure(&scope, start, start), Ok(()));
        let changes: [fn(&mut MandateScope); 6] = [
            |scope| scope.account_id.push('x'),
            |scope| scope.instance_id.push('x'),
            |scope| scope.space_id.push('x'),
            |scope| scope.deployment_id.push('x'),
            |scope| scope.deployment_revision += 1,
            |scope| scope.plan_sha256.push('x'),
        ];
        for change in changes {
            let mut other = scope.clone();
            change(&mut other);
            assert_eq!(
                mandate.check_departure(&other, start, start),
                Err(MandateRefusal::Scope)
            );
        }
    }

    #[test]
    fn a_revocation_is_applied_before_renewal_and_is_final() {
        let (mut mandate, scope, start) = active();
        let now = start + 25 * HOUR;
        let at = |millis| DateTime::from_timestamp_millis(millis).unwrap();
        let mut validation = MandateValidation {
            mandate_id: mandate.mandate_id.clone(),
            mandate_revision: mandate.revision,
            deployment_id: mandate.deployment_id.clone(),
            deployment_revision: mandate.deployment_revision,
            plan_sha256: mandate.plan_sha256.clone(),
            applied_through_sequence: 0,
            validated_at: at(now),
            expires_at: at(now + 24 * HOUR),
        };
        let request = MandateValidationRequest {
            account_id: mandate.account_id.clone(),
            instance_id: mandate.instance_id.clone(),
            started_at_ms: now,
        };
        for change in [
            |request: &mut MandateValidationRequest| request.account_id.push('x'),
            |request: &mut MandateValidationRequest| request.instance_id.push('x'),
        ] {
            let mut other = request.clone();
            change(&mut other);
            assert_eq!(
                mandate.renewed(&other, &validation, now, 0),
                Err(MandateRefusal::Scope)
            );
        }
        // Reconnected after expiry, with one revocation applied since the request.
        assert_eq!(
            mandate.renewed(&request, &validation, now, 1),
            Err(MandateRefusal::RevocationsPending)
        );
        let renewed = mandate.renewed(&request, &validation, now, 0).unwrap();
        assert_eq!(renewed.check_departure(&scope, now, now), Ok(()));

        mandate.revoke(at(start + HOUR));
        mandate.revoke(at(start + 2 * HOUR));
        assert_eq!(mandate.revoked_at, Some(at(start + HOUR)));
        validation.applied_through_sequence = 1;
        assert_eq!(
            mandate.renewed(&request, &validation, now, 1),
            Err(MandateRefusal::Revoked)
        );
        assert_eq!(
            mandate.check_departure(&scope, start + HOUR, start + HOUR),
            Err(MandateRefusal::Revoked)
        );
    }
}
