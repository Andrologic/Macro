//! Whether Connect revoked this instance for good, and the confirmation that the
//! space applied it.
//!
//! **Only a confirmed revocation over HTTPS from `/revocation` proves a withdrawal.** A refused
//! session, a missing route, an unreadable answer or an outage never does: the
//! caller keeps its current rights until they expire, and asks again.
use super::{
    canonical::millis,
    ensure,
    host_client::reassociation::FormerState,
    https::recovery::state,
    identity::Binding,
    producer::Clock,
    session::{Challenge, RelayOrigin, SigningKey},
    transport::{decode, negotiate, Credential, RelayRequest, RelayTransport, Route},
    Check, Code, CONTRACT, INSTANCE_REVOKED,
};
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::sync::watch;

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
        let instance = self.binding.instance_id.as_str();
        let route = Route::RevocationChallenge { instance };
        let body = json!({ "contract": CONTRACT });
        let challenge: Challenge = post(self.transport, self.origin, route, None, body).await?;
        let body = self.key.prove_revocation(
            self.binding,
            applied,
            self.origin,
            &challenge,
            self.clock.now(),
        )?;
        let route = Route::Revocation { instance };
        let reply: Revocation = post(self.transport, self.origin, route, None, body).await?;
        ensure(
            reply.contract == CONTRACT
                && reply.challenge_id == challenge.challenge_id
                && reply.instance_id == instance,
            "exchange_correlation",
        )?;
        state(
            &reply.state,
            &reply.revoked_at,
            &reply.acknowledged_at,
            millis(&reply.observed_at)?,
        )
    }

    /// `Ok(false)` only when the relay states that the instance is active.
    pub async fn is_revoked(&self) -> Check<bool> {
        Ok(self.ask(false).await? != FormerState::Active)
    }

    /// Confirm the stop until the relay records it, then give
    /// [`INSTANCE_REVOKED`]. Call it **only once the space is closed for good**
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
                let known = self.ask(true).await?;
                ensure(
                    matches!(known, FormerState::Acknowledged { .. }),
                    "proof_refused",
                )
            };
            let outcome = tokio::select! {
                biased;
                _ = stop.wait_for(|done| *done) => return Ok(()),
                outcome = attempt => outcome,
            };
            report(outcome);
            if outcome.is_ok() {
                return Err(INSTANCE_REVOKED);
            }
            let stopped = tokio::time::timeout(delay, stop.wait_for(|done| *done));
            if stopped.await.is_ok() {
                return Ok(());
            }
            delay = (delay * 2).min(LONGEST_RETRY);
        }
    }
}
