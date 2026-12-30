//! Whether Connect revoked this instance for good, and the confirmation that the
//! space applied it.
//!
//! **Only a confirmed revocation over HTTPS from `/revocation` proves a withdrawal.** A refused
//! session, a missing route, an unreadable answer or an outage never does: the
//! caller keeps its current rights until they expire, and asks again.
//!
//! A revocation does not tell why: it also follows a transfer to another server. The
//! deletion of the account is a separate statement, asked only from a relay that
//! announces [`ACCOUNT_DELETION`]. Without it, the data is never removed.
use super::{
    canonical::millis,
    ensure,
    host_client::reassociation::FormerState,
    https::recovery::state,
    identity::Binding,
    producer::Clock,
    session::{Challenge, RelayOrigin, SigningKey},
    transport::{decode, negotiate, Credential, RelayRequest, RelayTransport, Route},
    Check, Code, ACCOUNT_DELETED, CONTRACT, INSTANCE_REVOKED,
};
use serde::{de::DeserializeOwned, Deserialize, Deserializer};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::sync::watch;

/// Extension of a relay that can state the deletion of an account.
pub(super) const ACCOUNT_DELETION: &str = "macro-server-account-deletion-1";

const RETRY: Duration = Duration::from_secs(1);
const LONGEST_RETRY: Duration = Duration::from_secs(30);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Revocation {
    contract: String,
    challenge_id: String,
    observed_at: String,
    instance_id: String,
    state: String,
    revoked_at: Value,
    acknowledged_at: Value,
    /// Present, even when null, exactly when the question asks for it.
    #[serde(default, deserialize_with = "present")]
    account_deleted_at: Option<Value>,
}

/// Tell null from a missing field.
fn present<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(deserializer).map(Some)
}

/// Extensions of the relay. The caller already checked its contracts.
#[derive(Deserialize)]
struct Announced {
    #[serde(default)]
    extensions: Vec<String>,
}

/// Whether the relay states the deletion of the account. A statement that was not
/// asked, is missing, comes from the future or concerns an active instance is
/// refused with the whole answer.
fn is_deleted(
    asked: bool,
    stated: Option<&Value>,
    state: FormerState,
    observed_at_ms: i64,
) -> Check<bool> {
    match (asked, stated) {
        (false, None) | (true, Some(Value::Null)) => Ok(false),
        (true, Some(Value::String(at))) => {
            ensure(
                (1..=observed_at_ms).contains(&millis(at)?) && state != FormerState::Active,
                "validation_failed",
            )?;
            Ok(true)
        }
        _ => Err(Code("validation_failed")),
    }
}

/// Refusals of a service session. An outage, an expired session or a revocation
/// can all cause them, so they only justify the question.
pub(super) fn is_session_refusal(code: Code) -> bool {
    matches!(code, Code("unauthorized" | "session_revoked"))
}

pub(super) async fn post<T: DeserializeOwned>(
    transport: &impl RelayTransport,
    origin: &RelayOrigin,
    route: Route<'_>,
    session: Option<Credential<'_>>,
    body: Value,
) -> Check<T> {
    let reply = transport
        .send(RelayRequest {
            origin,
            route,
            session,
            body: body.to_string().as_bytes(),
        })
        .await
        .map_err(|_| Code("unavailable"))?;
    if reply.status != 200 && reply.status != 201 {
        return decode(&reply);
    }
    // Decode directly so duplicate proof fields cannot mask one another.
    serde_json::from_slice(&reply.body).map_err(|_| Code("validation_failed"))
}

/// Questions of one instance to its relay, signed with its own key.
pub(super) struct Inquiry<'a, T, C> {
    pub transport: &'a T,
    pub origin: &'a RelayOrigin,
    pub key: &'a SigningKey,
    pub binding: &'a Binding,
    pub clock: &'a C,
}

impl<T: RelayTransport, C: Clock> Inquiry<'_, T, C> {
    /// Each call uses a new challenge. `applied` also confirms the stop.
    pub async fn ask(&self, applied: bool) -> Check<FormerState> {
        Ok(self.answer(applied).await?.0)
    }

    /// State of the instance, and whether its account was deleted.
    async fn answer(&self, applied: bool) -> Check<(FormerState, bool)> {
        let support = self
            .transport
            .send(RelayRequest {
                origin: self.origin,
                route: Route::Support,
                session: None,
                body: &[],
            })
            .await
            .map_err(|_| Code("unavailable"))?;
        negotiate(&support)?;
        let announced: Announced =
            serde_json::from_slice(&support.body).map_err(|_| Code("unsupported_version"))?;
        let asked = announced
            .extensions
            .iter()
            .any(|name| name == ACCOUNT_DELETION);
        let instance = self.binding.instance_id.as_str();
        let route = Route::RevocationChallenge { instance };
        let body = json!({ "contract": CONTRACT });
        let challenge: Challenge = post(self.transport, self.origin, route, None, body).await?;
        let mut body = self.key.prove_revocation(
            self.binding,
            applied,
            self.origin,
            &challenge,
            self.clock.now(),
        )?;
        if asked {
            body["include"] = json!(["account_deletion"]);
        }
        let route = Route::Revocation { instance };
        let reply: Revocation = post(self.transport, self.origin, route, None, body).await?;
        ensure(
            reply.contract == CONTRACT
                && reply.challenge_id == challenge.challenge_id
                && reply.instance_id == instance,
            "exchange_correlation",
        )?;
        let observed_at_ms = millis(&reply.observed_at)?;
        let known = state(
            &reply.state,
            &reply.revoked_at,
            &reply.acknowledged_at,
            observed_at_ms,
        )?;
        let deleted = is_deleted(
            asked,
            reply.account_deleted_at.as_ref(),
            known,
            observed_at_ms,
        )?;
        Ok((known, deleted))
    }

    /// `Ok(false)` only when the relay states that the instance is active.
    pub async fn is_revoked(&self) -> Check<bool> {
        Ok(self.ask(false).await? != FormerState::Active)
    }

    /// Confirm the stop until the relay records it, then give
    /// [`INSTANCE_REVOKED`], or [`ACCOUNT_DELETED`] if the same answer states it.
    /// Call it **only once the space is closed for good**
    /// and its work has ended. `Ok` means that `stop` came first: the next start
    /// confirms again, which changes nothing at the relay.
    pub async fn confirm(
        &self,
        stop: &mut watch::Receiver<bool>,
        mut report: impl FnMut(Check),
    ) -> Check {
        let mut delay = RETRY;
        loop {
            let attempt = async {
                let (known, deleted) = self.answer(true).await?;
                ensure(
                    matches!(known, FormerState::Acknowledged { .. }),
                    "proof_refused",
                )?;
                Ok(deleted)
            };
            let outcome = tokio::select! {
                biased;
                _ = stop.wait_for(|done| *done) => return Ok(()),
                outcome = attempt => outcome,
            };
            report(outcome.map(drop));
            if let Ok(deleted) = outcome {
                return Err(if deleted {
                    ACCOUNT_DELETED
                } else {
                    INSTANCE_REVOKED
                });
            }
            let stopped = tokio::time::timeout(delay, stop.wait_for(|done| *done));
            if stopped.await.is_ok() {
                return Ok(());
            }
            delay = (delay * 2).min(LONGEST_RETRY);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_dated_statement_that_was_asked_means_a_deletion() {
        let at = |text: &str| json!(text);
        let observed = millis("2026-12-25T12:00:00.000Z").unwrap();
        let past = at("2026-12-25T11:59:59.999Z");
        let revoked = FormerState::Revoked { at_ms: 1 };
        assert_eq!(is_deleted(true, Some(&past), revoked, observed), Ok(true));
        assert_eq!(
            is_deleted(true, Some(&Value::Null), revoked, observed),
            Ok(false)
        );
        assert_eq!(is_deleted(false, None, revoked, observed), Ok(false));
        for (asked, stated, state) in [
            (false, Some(past.clone()), revoked),
            (false, Some(Value::Null), revoked),
            (true, None, revoked),
            (true, Some(past), FormerState::Active),
            (true, Some(at("2026-12-25T12:00:00.001Z")), revoked),
            (true, Some(at("")), revoked),
            (true, Some(json!(true)), revoked),
        ] {
            assert!(is_deleted(asked, stated.as_ref(), state, observed).is_err());
        }
        let mut reply = json!({ "contract": CONTRACT, "challenge_id": "challenge-0001",
            "observed_at": "", "instance_id": "instance-0001", "state": "revoked",
            "revoked_at": null, "acknowledged_at": null });
        let read = |reply: &Value| serde_json::from_value::<Revocation>(reply.clone()).unwrap();
        assert_eq!(read(&reply).account_deleted_at, None);
        reply["account_deleted_at"] = Value::Null;
        assert_eq!(read(&reply).account_deleted_at, Some(Value::Null));
    }
}
