//! Mandate that lets a deployment start work while Connect is unreachable.
use super::{canonical::millis, ensure, Check, MANDATE_MS};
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
