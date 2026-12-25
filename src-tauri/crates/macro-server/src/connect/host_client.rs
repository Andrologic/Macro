//! Space side of the host socket. The service manager owns the listener.
//! Only public identity and association data cross the process boundary.
use super::{
    association::{Associated, PendingOffer},
    association_store::{record_association, AssociationError, Outcome},
    canonical::encode_key,
    ensure,
    identity::{Binding, Usage},
    producer::{register_for, Clock, OfferSession},
    session::{is_32_bytes, is_opaque_id, RelayOrigin, Secret, SigningKey},
    transport::RelayTransport,
    Check, Code,
};
use crate::{
    identity::{ContextError, ServerSpaceId},
    store::SpaceStore,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{path::Path, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
    time::timeout,
};

pub mod association;
pub mod reassociation;

const LIMIT: u64 = 64 * 1024;
const SOCKET: &str = "/run/macro-server/host.sock";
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
                Some("PROOF_REFUSED") => Code("proof_refused"),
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

pub(super) async fn call(request: Value) -> Check<Value> {
    #[cfg(test)]
    if let Some(socket) = association::tests::HOST.get() {
        return exchange(socket, crate::identity::effective_uid(), request).await;
    }
    exchange(Path::new(SOCKET), 0, request).await
}

fn bind_request(binding: &Binding) -> Value {
    json!({"op":"space.bind", "instanceId":binding.instance_id, "accountId":binding.account_id})
}

/// The host must name the space and the instance of the request that it accepted.
fn check_bound(result: &Value, binding: &Binding) -> Check {
    ensure(
        *result == json!({"spaceId":binding.space_id,"instanceId":binding.instance_id}),
        "identity_mismatch",
    )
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

    /// Whether the host and the space name the same personal instance and machine.
    pub(super) fn check(&self, binding: &Binding) -> Check {
        ensure(
            binding.usage == Usage::Personal
                && binding.space_id == self.space_id.as_str()
                && binding.instance_id == self.instance_id
                && binding.machine_id == self.machine_id
                && binding.machine_signing_public_key == self.public_key,
            "identity_mismatch",
        )
    }

    /// Ask the host to replace the revoked instance of this space, after
    /// authenticating the confirmation of the new one from this relay. `proof`
    /// holds the bytes of the relay, which only the host interprets.
    ///
    /// The host answers `proof_refused` if they do not attest this replacement.
    /// This never falls back to [`Owner::bind`] and writes nothing in the space:
    /// a restored space stays on hold until [`reassociation::resume`] ends it.
    ///
    /// The request is sent once. After `unavailable` or `exchange_correlation`,
    /// the host may have replaced the instance: the caller decides whether to
    /// repeat the same call, which then changes nothing. After a success, this
    /// identity is outdated: discover it again.
    pub async fn replace(&self, associated: &Associated, proof: &[u8]) -> Check {
        self.replace_at(Path::new(SOCKET), 0, associated.binding(), proof)
            .await
    }

    /// Tell the host that Connect confirmed the deletion of this account. The host
    /// withdraws the space and removes its data at the announced date. **Call it only
    /// with that confirmation**, once the space is closed and its work has ended.
    ///
    /// The host records the decision before it stops this process, which may thus
    /// never read the answer. Repeating the call never moves the date.
    pub async fn retire(&self, account_id: &str) -> Check {
        let request = self.retirement(account_id);
        self.check_retired(&call(request).await?)
    }

    /// The same request to a host simulated by the user of the tests.
    #[cfg(test)]
    pub(super) async fn retire_at(&self, account_id: &str, socket: &Path) -> Check {
        let uid = crate::identity::effective_uid();
        self.check_retired(&exchange(socket, uid, self.retirement(account_id)).await?)
    }

    fn retirement(&self, account_id: &str) -> Value {
        json!({"op":"space.retire", "reason":"accountDeleted",
            "accountId":account_id, "instanceId":self.instance_id})
    }

    fn check_retired(&self, result: &Value) -> Check {
        ensure(
            result["spaceId"] == self.space_id.as_str() && result["state"] == "retired",
            "identity_mismatch",
        )
    }

    async fn replace_at(&self, socket: &Path, uid: u32, binding: &Binding, proof: &[u8]) -> Check {
        ensure(
            binding.machine_id == self.machine_id
                && binding.space_id == self.space_id.as_str()
                && binding.machine_signing_public_key == self.public_key
                && binding.usage == Usage::Personal,
            "identity_mismatch",
        )?;
        ensure(!proof.is_empty(), "validation_failed")?;
        let request = json!({"op":"space.replace", "instanceId":binding.instance_id,
            "accountId":binding.account_id, "proof":encode_key(proof)});
        check_bound(&exchange(socket, uid, request).await?, binding)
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
        self.register_for(transport, clock, pending, signing, None)
            .await
    }

    async fn register_for(
        &self,
        transport: &(impl RelayTransport + Sync),
        clock: &impl Clock,
        pending: &PendingOffer,
        signing: &SigningKey,
        previous: Option<&str>,
    ) -> Check<OfferSession> {
        let subject = pending.subject();
        ensure(
            subject.machine_id == self.machine_id
                && subject.space_id == self.space_id.as_str()
                && pending.public_offer()["machine"]["signing_public_key"] == self.public_key,
            "identity_mismatch",
        )?;
        register_for(
            transport,
            &self.origin,
            clock,
            pending,
            signing,
            previous,
            async |subject, challenge| {
                let mut request =
                    json!({"op":"machine.sign", "subject":subject, "challenge":challenge});
                if let Some(old) = previous {
                    request["op"] = json!("machine.signReplacement");
                    request["revokedInstanceId"] = json!(old);
                }
                let result = call(request).await?;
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
    /// Pass the sole owner of the storage: the host starts the unit before it
    /// replies, and the unit must be able to lock the space immediately.
    pub async fn bind(
        &self,
        store: SpaceStore,
        associated: &Associated,
        clock: &impl Clock,
    ) -> Result<Outcome, AssociationError> {
        let outcome = self.record(&store, associated, clock).await;
        let released = release(store).await;
        let outcome = outcome?;
        released?;
        self.confirm(associated.binding()).await?;
        Ok(outcome)
    }

    /// The instance belongs to this machine and to this space.
    fn check(&self, binding: &Binding) -> Check {
        ensure(
            binding.machine_id == self.machine_id
                && binding.space_id == self.space_id.as_str()
                && binding.machine_signing_public_key == self.public_key,
            "identity_mismatch",
        )
    }

    async fn record(
        &self,
        store: &SpaceStore,
        associated: &Associated,
        clock: &impl Clock,
    ) -> Result<Outcome, AssociationError> {
        self.check(associated.binding())?;
        record_association(store, &self.origin, associated, clock.now()).await
    }

    /// Ask the host to bind the recorded instance and to start the unit.
    async fn confirm(&self, binding: &Binding) -> Check {
        check_bound(&call(bind_request(binding)).await?, binding)
    }
}

/// Close the storage, then wait until another process can lock the space. SQLite
/// may keep the lock for a moment after the pool is closed, and a unit that finds
/// the space locked is not started again.
async fn release(store: SpaceStore) -> Check {
    let context = store.space().context().clone();
    store.close().await;
    for _ in 0..50 {
        match context.clone().lock() {
            Ok(_) => return Ok(()),
            Err(ContextError::Locked) => tokio::time::sleep(Duration::from_millis(100)).await,
            Err(_) => return Err(Code("identity_mismatch")),
        }
    }
    Err(OFFLINE)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        connect::association_store::tests::confirm_owner, identity::effective_uid, support::A,
    };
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

    const PROOF: &[u8] = b"\xff\xefsynthetic-proof";

    fn confirmed() -> Binding {
        let keys = [encode_key(&[7; 32]), encode_key(&[8; 32])];
        confirm_owner(keys, [4; 32]).binding().clone()
    }

    /// The host still knows the former instance of the space.
    fn former_owner(binding: &Binding) -> ActiveOwner {
        ActiveOwner {
            origin: RelayOrigin::parse("https://relay.example").unwrap(),
            space_id: ServerSpaceId::parse(&binding.space_id).unwrap(),
            instance_id: "instance-former".into(),
            machine_id: binding.machine_id.clone(),
            public_key: binding.machine_signing_public_key.clone(),
        }
    }

    /// Serve one connection. `answer` returns the whole line, or nothing to hang
    /// up. The returned request is the only one that the client wrote.
    async fn serve(listener: &UnixListener, answer: impl FnOnce(&Value) -> String) -> Value {
        let (stream, _) = listener.accept().await.unwrap();
        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        let request = serde_json::from_str(&line).unwrap();
        let response = answer(&request);
        reader
            .get_mut()
            .write_all(response.as_bytes())
            .await
            .unwrap();
        reader.get_mut().shutdown().await.unwrap();
        let mut rest = Vec::new();
        reader.read_to_end(&mut rest).await.unwrap();
        assert!(rest.is_empty());
        request
    }

    fn success(request: &Value, result: Value) -> String {
        let id = &request["operationId"];
        format!("{}\n", json!({"v":1,"operationId":id,"result":result}))
    }

    /// The client ended its call, so another attempt would already be waiting.
    async fn assert_no_other_connection(listener: &UnixListener) {
        let another = timeout(Duration::from_millis(50), listener.accept()).await;
        assert!(another.is_err(), "the request was sent again");
    }

    #[tokio::test]
    async fn a_replacement_carries_its_proof_and_a_binding_never_does() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("host.sock");
        let listener = UnixListener::bind(&path).unwrap();
        let (uid, binding) = (effective_uid(), confirmed());
        let owner = former_owner(&binding);
        let bound = json!({"spaceId":binding.space_id, "instanceId":binding.instance_id});

        let (result, request) = tokio::join!(
            owner.replace_at(&path, uid, &binding, PROOF),
            serve(&listener, |request| success(request, bound.clone())),
        );
        assert_eq!(result, Ok(()));
        let id = request["operationId"].as_str().unwrap();
        assert!(is_opaque_id(id));
        assert_eq!(
            request,
            json!({"v":1, "op":"space.replace", "operationId":id,
                "accountId":binding.account_id, "instanceId":binding.instance_id,
                "proof":"_-9zeW50aGV0aWMtcHJvb2Y"})
        );

        let (result, request) = tokio::join!(
            exchange(&path, uid, bind_request(&binding)),
            serve(&listener, |request| success(request, bound.clone())),
        );
        assert_eq!(check_bound(&result.unwrap(), &binding), Ok(()));
        assert_eq!(
            request,
            json!({"v":1, "op":"space.bind", "operationId":request["operationId"],
                "accountId":binding.account_id, "instanceId":binding.instance_id})
        );
    }

    #[tokio::test]
    async fn a_replacement_that_cannot_be_valid_never_reaches_the_host() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("host.sock");
        let listener = UnixListener::bind(&path).unwrap();
        let (uid, binding) = (effective_uid(), confirmed());
        let owner = former_owner(&binding);
        let changes: [fn(&mut Binding); 4] = [
            |binding| binding.machine_id = "machine-other".into(),
            |binding| binding.space_id = "another-space".into(),
            |binding| binding.machine_signing_public_key = encode_key(&[9; 32]),
            |binding| binding.usage = Usage::Invited,
        ];
        for change in changes {
            let mut other = binding.clone();
            change(&mut other);
            assert_eq!(
                owner.replace_at(&path, uid, &other, PROOF).await,
                Err(Code("identity_mismatch"))
            );
        }
        for (proof, code) in [
            (vec![], "validation_failed"),
            (vec![1; LIMIT as usize], "resource_limit"),
        ] {
            assert_eq!(
                owner.replace_at(&path, uid, &binding, &proof).await,
                Err(Code(code))
            );
        }
        assert_no_other_connection(&listener).await;

        // Another user holds the socket: it does not receive the proof.
        assert_eq!(
            owner.replace_at(&path, uid ^ 1, &binding, PROOF).await,
            Err(Code("unauthorized"))
        );
        let (mut stream, _) = listener.accept().await.unwrap();
        assert_eq!(stream.read(&mut [0]).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn a_failed_replacement_is_translated_and_never_sent_again() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("host.sock");
        let listener = UnixListener::bind(&path).unwrap();
        let (uid, binding) = (effective_uid(), confirmed());
        let owner = former_owner(&binding);
        let mismatch = Code("identity_mismatch");
        let refused = Code("proof_refused");
        // Neither retried by a service, nor detailed to a client.
        assert!(!refused.retryable());
        assert_eq!(refused.wire(), "validation_failed");

        let refusal = |code: &str| format!("{}\n", json!({"v":1,"code":code}));
        let mut answers = vec![
            (refusal("PROOF_REFUSED"), refused),
            (refusal("SPACE_IDENTITY_MISMATCH"), mismatch),
            (refusal("FORBIDDEN"), Code("forbidden")),
            (refusal("HOST_BUSY"), OFFLINE),
            (refusal("HOST_SYSTEM_FAILED"), OFFLINE),
            (refusal("HOST_STORAGE_FAILED"), OFFLINE),
            // As a host that does not know this request yet.
            (refusal("INVALID_REQUEST"), INVALID),
            (refusal("proof_refused"), INVALID),
            // The answer is lost, whole or in part.
            (String::new(), INVALID),
            (refusal("PROOF_REFUSED").trim_end().into(), INVALID),
        ];
        for malformed in [
            json!({"v":2, "code":"PROOF_REFUSED"}),
            json!({"code":"PROOF_REFUSED"}),
            json!({"v":1, "code":"PROOF_REFUSED", "proof":encode_key(PROOF)}),
            json!({"v":1, "operationId":"operation-other", "result":
                {"spaceId":binding.space_id, "instanceId":binding.instance_id}}),
        ] {
            answers.push((format!("{malformed}\n"), INVALID));
        }
        for (answer, code) in answers {
            let (result, request) = tokio::join!(
                owner.replace_at(&path, uid, &binding, PROOF),
                serve(&listener, |_| answer.clone()),
            );
            assert_eq!(result, Err(code), "{answer}");
            assert_eq!(request["op"], "space.replace");
            assert_no_other_connection(&listener).await;
        }

        // An accepted request must name this space and the new instance only.
        for result in [
            json!({"spaceId":binding.space_id, "instanceId":owner.instance_id}),
            json!({"spaceId":"another-space", "instanceId":binding.instance_id}),
            json!({"spaceId":binding.space_id}),
            json!({"spaceId":binding.space_id, "instanceId":binding.instance_id,
                "proof":encode_key(PROOF)}),
            Value::Null,
        ] {
            let (outcome, _) = tokio::join!(
                owner.replace_at(&path, uid, &binding, PROOF),
                serve(&listener, |request| success(request, result.clone())),
            );
            assert_eq!(outcome, Err(mismatch), "{result}");
            assert_no_other_connection(&listener).await;
        }

        drop(listener);
        assert_eq!(
            owner.replace_at(&path, uid, &binding, PROOF).await,
            Err(OFFLINE)
        );
    }
}
