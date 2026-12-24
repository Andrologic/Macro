//! Fresh evidence for a transfer. Only the server holding the old space lock
//! may acknowledge its withdrawal. The new server has a separate session.
use super::HttpsRelay;
use crate::{
    connect::{
        canonical::{decode_key, millis},
        ensure,
        host_client::reassociation::{FormerState, RecoveryRelay, RelayState},
        identity::Binding,
        producer::{open_session, Clock},
        service::SystemClock,
        session::{Challenge, Secret, ServiceSession, SigningKey},
        transport::{decode, negotiate, Credential, RelayRequest, RelayTransport, Route},
        Check, Code, CONTRACT,
    },
    recovery::FormerInstance,
};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Recovery {
    contract: String,
    observed_at: String,
    association: CurrentAssociation,
    former: Vec<Instance>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CurrentAssociation {
    account_id: String,
    instance_id: String,
    rights_generation: i64,
    rights_validated_at: String,
}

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

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Instance {
    instance_id: String,
    state: String,
    // Required even when null.
    revoked_at: Value,
    acknowledged_at: Value,
}

fn state(name: &str, revoked: &Value, acknowledged: &Value, observed: i64) -> Check<FormerState> {
    let invalid = Code("validation_failed");
    match (name, revoked, acknowledged) {
        ("active", Value::Null, Value::Null) => Ok(FormerState::Active),
        ("revoked", Value::String(at), ack) => {
            let revoked_at_ms = millis(at)?;
            ensure(
                revoked_at_ms > 0 && revoked_at_ms <= observed,
                "validation_failed",
            )?;
            if ack.is_null() {
                return Ok(FormerState::Revoked {
                    at_ms: revoked_at_ms,
                });
            }
            let at_ms = millis(ack.as_str().ok_or(invalid)?)?;
            ensure(
                (revoked_at_ms..=observed).contains(&at_ms),
                "validation_failed",
            )?;
            Ok(FormerState::Acknowledged {
                revoked_at_ms,
                at_ms,
            })
        }
        _ => Err(invalid),
    }
}

impl HttpsRelay {
    async fn post<T: serde::de::DeserializeOwned>(
        &self,
        route: Route<'_>,
        session: Option<&ServiceSession>,
        body: Value,
    ) -> Check<T> {
        let reply = self
            .send(RelayRequest {
                origin: &self.origin,
                route,
                session: session.map(Credential::Instance),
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

    pub(in crate::connect) async fn revocation(
        &self,
        key: &SigningKey,
        binding: &Binding,
        applied: bool,
    ) -> Check<FormerState> {
        let support = self
            .send(RelayRequest {
                origin: &self.origin,
                route: Route::Support,
                session: None,
                body: &[],
            })
            .await
            .map_err(|_| Code("unavailable"))?;
        negotiate(&support)?;
        let instance = &binding.instance_id;
        let challenge: Challenge = self
            .post(
                Route::RevocationChallenge { instance },
                None,
                json!({"contract": CONTRACT}),
            )
            .await?;
        let body = key.prove_revocation(
            binding,
            applied,
            &self.origin,
            &challenge,
            SystemClock.now(),
        )?;
        let reply: Revocation = self
            .post(Route::Revocation { instance }, None, body)
            .await?;
        ensure(
            reply.contract == CONTRACT
                && reply.challenge_id == challenge.challenge_id
                && reply.instance_id == *instance,
            "exchange_correlation",
        )?;
        state(
            &reply.state,
            &reply.revoked_at,
            &reply.acknowledged_at,
            millis(&reply.observed_at)?,
        )
    }

    async fn recovery(
        &self,
        binding: &Binding,
        session: &ServiceSession,
        former: &[FormerInstance],
    ) -> Check<RelayState> {
        let instance = &binding.instance_id;
        let asked: Vec<_> = former.iter().map(|item| &item.instance_id).collect();
        let reply: Recovery = self
            .post(
                Route::Recovery { instance },
                Some(session),
                json!({"contract": CONTRACT, "former_instance_ids": asked}),
            )
            .await?;
        ensure(reply.contract == CONTRACT, "unsupported_version")?;
        let observed_at_ms = millis(&reply.observed_at)?;
        let association = reply.association;
        let former = reply
            .former
            .into_iter()
            .map(|item| {
                let known = state(
                    &item.state,
                    &item.revoked_at,
                    &item.acknowledged_at,
                    observed_at_ms,
                )?;
                Ok((item.instance_id, known))
            })
            .collect::<Check<_>>()?;
        Ok(RelayState {
            observed_at_ms,
            account_id: association.account_id,
            instance_id: association.instance_id,
            rights_generation: association.rights_generation,
            rights_validated_at_ms: millis(&association.rights_validated_at)?,
            former,
        })
    }
}

impl RecoveryRelay for HttpsRelay {
    async fn state(
        &self,
        key: &SigningKey,
        new: &Binding,
        former: &[FormerInstance],
    ) -> Check<RelayState> {
        ensure(
            key.public_key() == new.instance_signing_public_key
                && former.iter().all(|item| {
                    item.relay_origin == self.origin.as_str() && item.account_id == new.account_id
                }),
            "identity_mismatch",
        )?;
        ensure(
            former.len() <= 32
                && former.iter().enumerate().all(|(i, item)| {
                    item.instance_id != new.instance_id
                        && !former[..i]
                            .iter()
                            .any(|other| other.instance_id == item.instance_id)
                }),
            "validation_failed",
        )?;
        let generation = format!("generation-{}", Secret::generate()?.expose());
        let session = open_session(self, &self.origin, &SystemClock, new, key, &generation).await?;
        self.recovery(new, &session, former).await
    }

    async fn replacement(&self, key: &SigningKey, new: &Binding, former: &str) -> Check<Vec<u8>> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Proof {
            contract: String,
            signature: String,
        }
        ensure(
            new.instance_id != former && key.public_key() == new.instance_signing_public_key,
            "identity_mismatch",
        )?;
        let generation = format!("generation-{}", Secret::generate()?.expose());
        let session = open_session(self, &self.origin, &SystemClock, new, key, &generation).await?;
        let challenge =
            crate::connect::host_client::call(json!({"op":"space.replacementChallenge"})).await?;
        let nonce = challenge["nonce"].as_str().ok_or(Code("proof_refused"))?;
        ensure(crate::connect::session::is_32_bytes(nonce), "proof_refused")?;
        let proof: Proof = self
            .post(
                Route::Replacement {
                    instance: &new.instance_id,
                },
                Some(&session),
                json!({"contract":CONTRACT, "nonce":nonce, "revoked_instance_id":former}),
            )
            .await?;
        ensure(proof.contract == CONTRACT, "unsupported_version")?;
        decode_key(&proof.signature)
            .filter(|bytes| bytes.len() == 64)
            .ok_or(Code("proof_refused"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ambiguous_or_incomplete_states_are_never_stop_proofs() {
        let at = json!("2026-12-23T12:00:00.000Z");
        let later = json!("2026-12-23T12:00:00.001Z");
        let observed = millis(at.as_str().unwrap()).unwrap();
        let null = Value::Null;
        for (name, revoked, ack) in [
            ("active", &at, &null),
            ("revoked", &null, &at),
            ("revoked", &later, &null),
            ("revoked", &at, &later),
            ("expired", &at, &at),
        ] {
            assert!(state(name, revoked, ack, observed).is_err());
        }
        let mut item = json!({"instance_id":"instance-old", "state":"revoked", "revoked_at":at});
        assert!(serde_json::from_value::<Instance>(item.clone()).is_err());
        item["acknowledged_at"] = Value::Null;
        assert!(serde_json::from_value::<Instance>(item.clone()).is_ok());
        item["extra"] = json!(true);
        assert!(serde_json::from_value::<Instance>(item).is_err());
    }
}
