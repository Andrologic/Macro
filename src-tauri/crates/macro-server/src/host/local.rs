//! One local association request on an already accepted Linux socket.
//! The listener belongs to the service manager. No path, UID or origin is
//! selected by an incoming message.
//!
//! Reading and answering do not borrow the host, so that a slow client of
//! [`Host::serve_requests`] only delays itself.
use super::{is_opaque_id, Account, Host, HostError, HostedSpace, Peer, RelayVerifier, System};
use crate::connect::{
    canonical::decode_key,
    producer::Clock,
    session::{Challenge, OfferSubject, RelayOrigin},
};
use serde::{Deserialize, Deserializer};
use serde_json::{json, Value};
use std::{io, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
    time::timeout,
};

const MAX_LINE: u64 = 64 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Deserialize)]
#[serde(tag = "op", deny_unknown_fields, rename_all_fields = "camelCase")]
enum Request {
    #[serde(rename = "space.self")]
    Identity { v: u8, operation_id: String },
    #[serde(rename = "machine.sign")]
    Sign {
        v: u8,
        operation_id: String,
        subject: OfferSubject,
        challenge: Challenge,
    },
    #[serde(rename = "machine.signReplacement")]
    SignReplacement {
        v: u8,
        operation_id: String,
        subject: OfferSubject,
        challenge: Challenge,
        revoked_instance_id: String,
    },
    #[serde(rename = "space.replacementChallenge")]
    ReplacementChallenge { v: u8, operation_id: String },
    #[serde(rename = "space.bind")]
    Bind {
        v: u8,
        operation_id: String,
        account_id: String,
        instance_id: String,
    },
    /// Separate from `space.bind`: a missing proof is an invalid request, never
    /// a first association, and a binding cannot carry a proof that is ignored.
    /// The former instance comes from `host.db` only.
    #[serde(rename = "space.replace")]
    Replace {
        v: u8,
        operation_id: String,
        account_id: String,
        instance_id: String,
        #[serde(deserialize_with = "proof")]
        proof: Vec<u8>,
    },
    /// Only for the calling space, and only for the deletion of its account.
    #[serde(rename = "space.retire")]
    Retire {
        v: u8,
        operation_id: String,
        reason: RetirementReason,
        account_id: String,
        instance_id: String,
    },
}

/// A revocation, a transfer or an outage is not a reason: none has a name here.
#[derive(Deserialize)]
enum RetirementReason {
    #[serde(rename = "accountDeleted")]
    AccountDeleted,
}

/// Unpadded base64url. Only the [`RelayVerifier`] gives these bytes a meaning.
fn proof<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<u8>, D::Error> {
    decode_key(&String::deserialize(deserializer)?)
        .filter(|proof| !proof.is_empty())
        .ok_or_else(|| serde::de::Error::custom("invalid proof"))
}

fn parse(line: &[u8]) -> Result<Request, HostError> {
    if line.len() > MAX_LINE as usize || !line.ends_with(b"\n") {
        return Err(HostError::InvalidRequest);
    }
    let request = serde_json::from_slice(line).map_err(|_| HostError::InvalidRequest)?;
    match &request {
        Request::Identity { v: 1, operation_id }
        | Request::Sign {
            v: 1, operation_id, ..
        }
        | Request::SignReplacement {
            v: 1, operation_id, ..
        }
        | Request::ReplacementChallenge { v: 1, operation_id }
        | Request::Bind {
            v: 1, operation_id, ..
        }
        | Request::Replace {
            v: 1, operation_id, ..
        }
        | Request::Retire {
            v: 1, operation_id, ..
        } if is_opaque_id(operation_id) => Ok(request),
        _ => Err(HostError::InvalidRequest),
    }
}

/// Request read from a connection, with the identity that the kernel gives.
pub(super) struct Received {
    peer: Peer,
    request: Result<Request, HostError>,
}

/// Read one line. The deadline covers the whole request.
pub(super) async fn receive(stream: &mut UnixStream) -> io::Result<Received> {
    let peer = Peer(stream.peer_cred()?.uid());
    let mut line = Vec::new();
    let mut reader = BufReader::new(stream.take(MAX_LINE));
    timeout(IO_TIMEOUT, reader.read_until(b'\n', &mut line)).await??;
    Ok(Received {
        peer,
        request: parse(&line),
    })
}

/// Answer without the host. The client may already be gone.
pub(super) async fn respond(stream: &mut UnixStream, response: &Value) -> io::Result<()> {
    let mut bytes = serde_json::to_vec(response)?;
    bytes.push(b'\n');
    if bytes.len() > MAX_LINE as usize {
        return Err(io::ErrorKind::InvalidData.into());
    }
    timeout(IO_TIMEOUT, stream.write_all(&bytes)).await??;
    Ok(())
}

pub(super) fn refusal(code: &str) -> Value {
    json!({"v":1, "code":code})
}

/// The relay is the one of the configuration, whatever the caller believes.
fn configured_account(origin: &RelayOrigin, account_id: String) -> Account {
    Account {
        relay_origin: origin.as_str().to_owned(),
        account_id,
    }
}

fn bound(space: &HostedSpace) -> Value {
    json!({"spaceId":space.space_id.as_str(), "instanceId":space.instance_id})
}

impl<S: System, V: RelayVerifier> Host<S, V> {
    /// One request and one response per connection. Never cancel a mutation
    /// because the peer went away. Only socket IO has a deadline.
    pub async fn serve_association(
        &mut self,
        mut stream: UnixStream,
        origin: &RelayOrigin,
        clock: &impl Clock,
    ) -> io::Result<()> {
        let received = receive(&mut stream).await?;
        let response = self.answer(received, origin, clock).await;
        respond(&mut stream, &response).await
    }

    pub(super) async fn answer(
        &mut self,
        received: Received,
        origin: &RelayOrigin,
        clock: &impl Clock,
    ) -> Value {
        let result = match received.request {
            Ok(request) => {
                self.association_request(received.peer, origin, request, clock.now())
                    .await
            }
            Err(error) => Err(error),
        };
        result.unwrap_or_else(|error| refusal(error.code()))
    }

    async fn association_request(
        &mut self,
        peer: Peer,
        origin: &RelayOrigin,
        request: Request,
        now: i64,
    ) -> Result<Value, HostError> {
        let (id, result) = match request {
            Request::Identity { operation_id, .. } => {
                let space = self.own_space(peer).await?;
                let key = self.machine_public_key().await?;
                (
                    operation_id,
                    json!({
                        "machineId":self.machine_id(), "publicKey":key,
                        "spaceId":space.space_id.as_str(), "kind":space.kind, "state":space.state,
                        "instanceId":space.instance_id, "relayOrigin":origin.as_str()
                    }),
                )
            }
            Request::Sign {
                operation_id,
                subject,
                challenge,
                ..
            } => {
                let signature = self
                    .sign_offer(peer, origin, &subject, &challenge, now)
                    .await?;
                (operation_id, json!({"signature":signature}))
            }
            Request::SignReplacement {
                operation_id,
                subject,
                challenge,
                revoked_instance_id,
                ..
            } => {
                let signature = self
                    .sign_for(
                        peer,
                        origin,
                        &subject,
                        &challenge,
                        now,
                        Some(&revoked_instance_id),
                    )
                    .await?;
                (operation_id, json!({"signature":signature}))
            }
            Request::ReplacementChallenge { operation_id, .. } => {
                let space = self.own_space(peer).await?;
                if space.kind != super::Kind::Owner || space.state != super::State::Active {
                    return Err(HostError::Forbidden);
                }
                (
                    operation_id,
                    json!({"nonce":self.relay.replacement_challenge()?}),
                )
            }
            Request::Bind {
                operation_id,
                account_id,
                instance_id,
                ..
            } => {
                let account = configured_account(origin, account_id);
                let space = self.bind_space(peer, &account, &instance_id, now).await?;
                (operation_id, bound(&space))
            }
            Request::Replace {
                operation_id,
                account_id,
                instance_id,
                proof,
                ..
            } => {
                let account = configured_account(origin, account_id);
                let space = self
                    .replace_instance(peer, &account, &instance_id, &proof, now)
                    .await?;
                (operation_id, bound(&space))
            }
            Request::Retire {
                operation_id,
                reason: RetirementReason::AccountDeleted,
                account_id,
                instance_id,
                ..
            } => {
                let account = configured_account(origin, account_id);
                let space = self
                    .retire_deleted_account(peer, &account, &instance_id, now)
                    .await?;
                (
                    operation_id,
                    json!({"spaceId":space.space_id.as_str(), "state":space.state,
                        "purgeAfterMs":space.purge_after_ms}),
                )
            }
        };
        Ok(json!({"v":1, "operationId":id, "result":result}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_bounded_typed_request_can_reach_the_host() {
        let request = json!({"v":1,"operationId":"operation-local","op":"space.self"});
        let line = |value: &Value| format!("{value}\n").into_bytes();
        assert!(parse(&line(&request)).is_ok());
        assert!(parse(request.to_string().as_bytes()).is_err());
        for (field, value) in [
            ("uid", json!(70000)),
            ("v", json!(2)),
            ("op", json!("shell")),
            ("operationId", json!("")),
            ("relayOrigin", json!("https://example.test")),
        ] {
            let mut changed = request.clone();
            changed[field] = value;
            assert!(parse(&line(&changed)).is_err());
        }
        let mut large = vec![b' '; MAX_LINE as usize];
        large.extend(line(&request));
        assert!(parse(&large).is_err());
    }

    #[test]
    fn a_retirement_names_the_deleted_account_and_no_other_reason() {
        let line = |value: &Value| format!("{value}\n").into_bytes();
        let retire = json!({"v":1,"op":"space.retire","operationId":"operation-local",
            "reason":"accountDeleted","accountId":"account-local","instanceId":"instance-local"});
        assert!(matches!(parse(&line(&retire)), Ok(Request::Retire { .. })));
        for (field, value) in [
            ("reason", json!("instanceRevoked")),
            ("reason", json!("transferred")),
            ("reason", json!("unavailable")),
            ("reason", Value::Null),
            ("spaceId", json!("another-space")),
            ("retentionDays", json!(1)),
            ("v", json!(2)),
        ] {
            let mut changed = retire.clone();
            changed[field] = value;
            assert!(parse(&line(&changed)).is_err(), "{changed}");
        }
        for field in ["reason", "accountId", "instanceId"] {
            let mut changed = retire.clone();
            changed.as_object_mut().unwrap().remove(field);
            assert!(parse(&line(&changed)).is_err(), "{changed}");
        }
    }

    #[test]
    fn a_proof_belongs_to_a_replacement_and_is_never_optional() {
        let line = |value: &Value| format!("{value}\n").into_bytes();
        let bind = json!({"v":1,"op":"space.bind","operationId":"operation-local",
            "accountId":"account-local","instanceId":"instance-local"});
        assert!(matches!(parse(&line(&bind)), Ok(Request::Bind { .. })));
        let mut replace = bind.clone();
        replace["op"] = json!("space.replace");
        assert!(parse(&line(&replace)).is_err());
        replace["proof"] = json!("_-8");
        assert!(matches!(
            parse(&line(&replace)),
            Ok(Request::Replace { proof, .. }) if proof == [0xff, 0xef]
        ));
        // Not even ignored: the caller would believe that it was checked.
        let mut proven = bind;
        proven["proof"] = json!("_-8");
        assert!(parse(&line(&proven)).is_err());
        for (field, value) in [
            ("proof", Value::Null),
            ("proof", json!("")),
            ("proof", json!(true)),
            ("proof", json!([255, 239])),
            ("proof", json!("_-8=")),
            ("proof", json!("/+8")),
            ("proof", json!("_-9")),
            ("v", json!(2)),
            ("revokedInstanceId", json!("instance-former")),
            ("relayOrigin", json!("https://example.test")),
            ("spaceId", json!("another-space")),
        ] {
            let mut changed = replace.clone();
            changed[field] = value;
            assert!(parse(&line(&changed)).is_err(), "{changed}");
        }
    }
}
