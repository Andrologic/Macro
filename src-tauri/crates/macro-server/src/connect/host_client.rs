//! Space side of the host socket. The service manager owns the listener.
//! Only public identity and association data cross the process boundary.
use super::{
    association::{Associated, PendingOffer},
    association_store::{record_association, AssociationError, Outcome},
    ensure,
    producer::{register_offer, Clock, OfferSession},
    session::{is_32_bytes, is_opaque_id, RelayOrigin, Secret, SigningKey},
    transport::RelayTransport,
    Check, Code,
};
use crate::{identity::ServerSpaceId, store::SpaceStore};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{path::Path, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
    time::timeout,
};

const LIMIT: u64 = 64 * 1024;
const INVALID: Code = Code("exchange_correlation");
const OFFLINE: Code = Code("unavailable");

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Response {
    v: u8,
    operation_id: String,
    result: Value,
}

async fn exchange(socket: &Path, uid: u32, mut request: Value) -> Check<Value> {
    let id = format!("local-{}", Secret::generate()?.expose());
    request["operationId"] = json!(id);
    request["v"] = json!(1);
    let mut bytes = serde_json::to_vec(&request).map_err(|_| INVALID)?;
    bytes.push(b'\n');
    ensure(bytes.len() <= LIMIT as usize, "resource_limit")?;
    timeout(Duration::from_secs(10), async {
        let mut stream = UnixStream::connect(socket).await.map_err(|_| OFFLINE)?;
        ensure(
            stream.peer_cred().map_err(|_| OFFLINE)?.uid() == uid,
            "unauthorized",
        )?;
        stream.write_all(&bytes).await.map_err(|_| OFFLINE)?;
        let mut line = Vec::new();
        BufReader::new(stream.take(LIMIT))
            .read_until(b'\n', &mut line)
            .await
            .map_err(|_| OFFLINE)?;
        ensure(line.ends_with(b"\n"), "exchange_correlation")?;
        let response: Response = serde_json::from_slice(&line).map_err(|_| {
            let Ok(error) = serde_json::from_slice::<Value>(&line) else {
                return INVALID;
            };
            if error["v"] != 1 || error.as_object().map(|o| o.len()) != Some(2) {
                return INVALID;
            }
            match error["code"].as_str() {
                Some("FORBIDDEN") => Code("forbidden"),
                Some("SPACE_IDENTITY_MISMATCH") => Code("identity_mismatch"),
                Some("HOST_BUSY" | "HOST_SYSTEM_FAILED" | "HOST_STORAGE_FAILED") => OFFLINE,
                _ => INVALID,
            }
        })?;
        ensure(
            response.v == 1 && response.operation_id == id,
            "exchange_correlation",
        )?;
        Ok(response.result)
    })
    .await
    .map_err(|_| OFFLINE)?
}

async fn call(request: Value) -> Check<Value> {
    exchange(Path::new("/run/macro-server/host.sock"), 0, request).await
}

/// Identity supplied by the host for one already associated personal space.
/// No value from the relay can select the host, origin or current instance.
#[derive(Clone, Debug)]
pub struct ActiveOwner {
    pub(super) origin: RelayOrigin,
    pub(super) space_id: ServerSpaceId,
    pub(super) instance_id: String,
    pub(super) machine_id: String,
    pub(super) public_key: String,
}

impl ActiveOwner {
    /// Call only after local readiness. The host can be waiting for this unit.
    pub async fn discover(space: &ServerSpaceId) -> Check<Self> {
        Self::from_host(space, call(json!({"op":"space.self"})).await?)
    }

    /// The same request to a host simulated by the user of the tests.
    #[cfg(test)]
    pub(super) async fn discover_at(space: &ServerSpaceId, socket: &Path) -> Check<Self> {
        let uid = crate::identity::effective_uid();
        Self::from_host(
            space,
            exchange(socket, uid, json!({"op":"space.self"})).await?,
        )
    }

    pub fn origin(&self) -> &RelayOrigin {
        &self.origin
    }

    pub(super) fn from_host(space: &ServerSpaceId, result: Value) -> Check<Self> {
        let instance = result["instanceId"].as_str().ok_or(INVALID)?;
        let machine = result["machineId"].as_str().ok_or(INVALID)?;
        let key = result["publicKey"].as_str().ok_or(INVALID)?;
        ensure(
            result["spaceId"] == space.as_str()
                && result["kind"] == "owner"
                && result["state"] == "active"
                && is_opaque_id(instance)
                && is_opaque_id(machine)
                && is_32_bytes(key),
            "identity_mismatch",
        )?;
        Ok(Self {
            origin: RelayOrigin::parse(result["relayOrigin"].as_str().ok_or(INVALID)?)?,
            space_id: space.clone(),
            instance_id: instance.into(),
            machine_id: machine.into(),
            public_key: key.into(),
        })
    }
}

/// Public machine identity of the still unbound owner.
pub struct Owner {
    machine_id: String,
    public_key: String,
    origin: RelayOrigin,
    space_id: ServerSpaceId,
}

impl Owner {
    pub fn machine_id(&self) -> &str {
        &self.machine_id
    }
    pub fn public_key(&self) -> &str {
        &self.public_key
    }
    pub fn origin(&self) -> &RelayOrigin {
        &self.origin
    }

    pub async fn discover(space: &ServerSpaceId) -> Check<Self> {
        Self::from_host(space, call(json!({"op":"space.self"})).await?)
    }

    fn from_host(space: &ServerSpaceId, result: Value) -> Check<Self> {
        let machine = result["machineId"].as_str().ok_or(INVALID)?;
        let key = result["publicKey"].as_str().ok_or(INVALID)?;
        ensure(
            result["spaceId"] == space.as_str()
                && result["kind"] == "owner"
                && result["state"] == "associating"
                && result.get("instanceId") == Some(&Value::Null)
                && is_opaque_id(machine)
                && is_32_bytes(key),
            "identity_mismatch",
        )?;
        Ok(Self {
            machine_id: machine.into(),
            public_key: key.into(),
            origin: RelayOrigin::parse(result["relayOrigin"].as_str().ok_or(INVALID)?)?,
            space_id: space.clone(),
        })
    }

    /// The caller builds the offer from this public identity and the space keys.
    pub async fn register(
        &self,
        transport: &(impl RelayTransport + Sync),
        clock: &impl Clock,
        pending: &PendingOffer,
        signing: &SigningKey,
    ) -> Check<OfferSession> {
        let subject = pending.subject();
        ensure(
            subject.machine_id == self.machine_id
                && subject.space_id == self.space_id.as_str()
                && pending.public_offer()["machine"]["signing_public_key"] == self.public_key,
            "identity_mismatch",
        )?;
        register_offer(
            transport,
            &self.origin,
            clock,
            pending,
            signing,
            async |subject, challenge| {
                let result =
                    call(json!({"op":"machine.sign", "subject":subject, "challenge":challenge}))
                        .await?;
                result["signature"]
                    .as_str()
                    .map(str::to_owned)
                    .ok_or(INVALID)
            },
        )
        .await
    }

    /// Only call after authenticating the confirmation from this relay. Persist
    /// the device and receipt before binding. Retrying uses the same instance.
    pub async fn bind(
        &self,
        store: &SpaceStore,
        associated: &Associated,
        clock: &impl Clock,
    ) -> Result<Outcome, AssociationError> {
        let binding = associated.binding();
        ensure(
            binding.machine_id == self.machine_id
                && binding.space_id == self.space_id.as_str()
                && binding.machine_signing_public_key == self.public_key,
            "identity_mismatch",
        )?;
        let outcome = record_association(store, &self.origin, associated, clock.now()).await?;
        let result = call(json!({"op":"space.bind", "instanceId":binding.instance_id, "accountId":binding.account_id})).await?;
        ensure(
            result == json!({"spaceId":binding.space_id,"instanceId":binding.instance_id}),
            "identity_mismatch",
        )?;
        Ok(outcome)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{identity::effective_uid, support::A};
    use tokio::net::UnixListener;

    #[test]
    fn only_a_matching_unbound_owner_can_start_an_offer() {
        let space = ServerSpaceId::parse(A).unwrap();
        let valid = json!({"machineId":"machine-test", "publicKey":SigningKey::generate().unwrap().0.public_key(),
            "spaceId":A, "kind":"owner", "state":"associating", "instanceId":null,
            "relayOrigin":"https://connect.example.test"});
        let owner = Owner::from_host(&space, valid.clone()).unwrap();
        assert_eq!(owner.origin().as_str(), "https://connect.example.test");
        for (field, value) in [
            ("kind", "guest"),
            ("state", "active"),
            ("publicKey", "AA"),
            ("instanceId", "old-instance"),
            ("spaceId", "other-space"),
            ("relayOrigin", "http://connect.example.test"),
        ] {
            let mut changed = valid.clone();
            changed[field] = json!(value);
            assert!(Owner::from_host(&space, changed).is_err());
        }
    }

    #[test]
    fn only_a_matching_active_owner_may_resume() {
        let space = ServerSpaceId::parse(A).unwrap();
        let valid = json!({"machineId":"machine-test", "publicKey":SigningKey::generate().unwrap().0.public_key(),
            "spaceId":A, "kind":"owner", "state":"active", "instanceId":"instance-test",
            "relayOrigin":"https://connect.example.test"});
        let active = ActiveOwner::from_host(&space, valid.clone()).unwrap();
        assert_eq!(active.origin().as_str(), "https://connect.example.test");
        assert_eq!(active.instance_id, "instance-test");
        for (field, value) in [
            ("kind", json!("guest")),
            ("state", json!("associating")),
            ("state", json!("suspended")),
            ("state", json!("retired")),
            ("spaceId", json!("other-space")),
            ("instanceId", Value::Null),
            ("machineId", json!("bad")),
            ("publicKey", json!("bad")),
            ("relayOrigin", json!("http://connect.example.test")),
        ] {
            let mut changed = valid.clone();
            changed[field] = value;
            assert!(ActiveOwner::from_host(&space, changed).is_err());
        }
    }

    #[tokio::test]
    async fn only_the_expected_peer_receives_a_request_and_the_reply_must_match() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("host.sock");
        let listener = UnixListener::bind(&path).unwrap();
        let request = || json!({"op":"space.self"});
        let uid = effective_uid();
        assert_eq!(
            exchange(&path, uid ^ 1, request()).await,
            Err(Code("unauthorized"))
        );
        let (mut rejected, _) = listener.accept().await.unwrap();
        assert_eq!(rejected.read(&mut [0]).await.unwrap(), 0);

        for expected in [
            Ok(json!({"ok":true})),
            Err(INVALID),
            Err(OFFLINE),
            Err(Code("forbidden")),
        ] {
            let serve = async {
                let (stream, _) = listener.accept().await.unwrap();
                let mut reader = BufReader::new(stream);
                let mut line = String::new();
                reader.read_line(&mut line).await.unwrap();
                let message: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(message["op"], "space.self");
                assert!(is_opaque_id(message["operationId"].as_str().unwrap()));
                let response = match &expected {
                    Ok(value) => json!({"v":1,"operationId":message["operationId"],"result":value}),
                    Err(INVALID) => json!({"v":1,"operationId":"other-one","result":{}}),
                    Err(OFFLINE) => json!({"v":1,"code":"HOST_BUSY"}),
                    _ => json!({"v":1,"code":"FORBIDDEN"}),
                };
                reader
                    .get_mut()
                    .write_all(format!("{response}\n").as_bytes())
                    .await
                    .unwrap();
            };
            let (result, ()) = tokio::join!(exchange(&path, uid, request()), serve);
            assert_eq!(result, expected);
        }
    }
}
