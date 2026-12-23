//! One local association request on an already accepted Linux socket.
//! The listener belongs to the service manager. No path, UID or origin is
//! selected by an incoming message.
use super::{is_opaque_id, Account, Host, HostError, Peer, RelayVerifier, System};
use crate::connect::{
    producer::Clock,
    session::{Challenge, OfferSubject, RelayOrigin},
};
use serde::Deserialize;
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
    #[serde(rename = "space.bind")]
    Bind {
        v: u8,
        operation_id: String,
        account_id: String,
        instance_id: String,
    },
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
        | Request::Bind {
            v: 1, operation_id, ..
        } if is_opaque_id(operation_id) => Ok(request),
        _ => Err(HostError::InvalidRequest),
    }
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
        let peer = Peer(stream.peer_cred()?.uid());
        let mut line = Vec::new();
        let mut reader = BufReader::new((&mut stream).take(MAX_LINE));
        timeout(IO_TIMEOUT, reader.read_until(b'\n', &mut line)).await??;
        let result = match parse(&line) {
            Ok(request) => {
                self.association_request(peer, origin, request, clock.now())
                    .await
            }
            Err(error) => Err(error),
        };
        let response = match result {
            Ok(value) => value,
            Err(error) => json!({"v":1, "code":error.code()}),
        };
        let mut bytes = serde_json::to_vec(&response)?;
        bytes.push(b'\n');
        if bytes.len() > MAX_LINE as usize {
            return Err(io::ErrorKind::InvalidData.into());
        }
        timeout(IO_TIMEOUT, stream.write_all(&bytes)).await??;
        Ok(())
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
            Request::Bind {
                operation_id,
                account_id,
                instance_id,
                ..
            } => {
                let account = Account {
                    relay_origin: origin.as_str().to_owned(),
                    account_id,
                };
                let space = self.bind_space(peer, &account, &instance_id, now).await?;
                (
                    operation_id,
                    json!({"spaceId":space.space_id.as_str(), "instanceId":space.instance_id}),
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
}
