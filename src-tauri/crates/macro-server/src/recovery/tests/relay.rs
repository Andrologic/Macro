//! Restoration on another server, with the answers that the local test relay
//! gives over HTTPS. This client exists only here: no command reads `/recovery`.
use super::*;
use crate::{
    connect::{
        association::{Associated, PendingOffer},
        association_store::{tests::restart, Outcome},
        canonical::{millis, timestamp},
        host_client::reassociation::{
            check_stops,
            tests::{reopen, FakeHost},
            FormerState as Known, RecoveryRelay, RelayState,
        },
        identity::Binding,
        keys,
        producer::{register_offer, Clock},
        sealed::SealedSuite,
        session::{
            RelayOrigin, Secret, ServiceSession, SessionGrant, SessionSubject, SigningKey,
            Statement,
        },
        store::SpaceInstanceStore,
        test_hpke::Suite,
        transport::{
            decode, Credential, Method, RelayReply, RelayRequest, RelayTransport, Route,
            TransportError, BODY_BYTES, PREFIX,
        },
        Check, Code, CONTRACT,
    },
    policy::PolicyGate,
};
use reqwest::{redirect, retry, Certificate, Client};
use serde::Deserialize;
use serde_json::json;
use std::{
    io::{BufRead, BufReader, Lines, Write},
    process::{Child, ChildStdin, ChildStdout, Stdio},
};

mod departures;
mod machines;

struct Wall;
impl Clock for Wall {
    fn now(&self) -> i64 {
        now_ms()
    }
}

/// Bun process that holds the relay, its administrator and the device.
pub(crate) struct Relay {
    child: Child,
    commands: Option<ChildStdin>,
    lines: Lines<BufReader<ChildStdout>>,
}

impl Relay {
    pub(crate) fn start() -> (Self, Https) {
        let mut child = Command::new("bun")
            .current_dir(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../../dev/macro-server/relay"
            ))
            .arg("recovery.ts")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut relay = Self {
            commands: child.stdin.take(),
            lines: BufReader::new(child.stdout.take().unwrap()).lines(),
            child,
        };
        let (origin, pem): (String, String) = serde_json::from_str(&relay.line()).unwrap();
        let origin = RelayOrigin::parse(&origin).unwrap();
        let certificate = Certificate::from_pem(pem.as_bytes()).unwrap();
        (relay, Https::trusting(origin, certificate))
    }

    pub(crate) fn line(&mut self) -> String {
        self.lines.next().expect("the relay stopped").unwrap()
    }

    pub(crate) fn send(&mut self, command: Value) {
        writeln!(self.commands.as_mut().unwrap(), "{command}").unwrap();
    }

    pub(crate) fn stop(mut self) {
        drop(self.commands.take());
        assert!(self.child.wait().unwrap().success());
    }
}

impl Drop for Relay {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Trusts only the certificate of the test relay, which `HttpsRelay` cannot do.
pub(crate) struct Https {
    pub(crate) origin: RelayOrigin,
    pub(crate) certificate: Certificate,
    client: Client,
}

impl Https {
    pub(crate) fn trusting(origin: RelayOrigin, certificate: Certificate) -> Self {
        let client = Client::builder()
            .use_rustls_tls()
            .tls_built_in_root_certs(false)
            .add_root_certificate(certificate.clone())
            .https_only(true)
            .no_proxy()
            .redirect(redirect::Policy::none())
            .retry(retry::never())
            .timeout(Duration::from_secs(35))
            .build()
            .unwrap();
        Self {
            origin,
            certificate,
            client,
        }
    }

    pub(crate) async fn call(
        &self,
        method: Method,
        path: &str,
        token: Option<&Secret>,
        body: &[u8],
    ) -> Result<RelayReply, TransportError> {
        let url = format!("{}{path}", self.origin.as_str());
        let mut request = match method {
            Method::Get => self.client.get(url),
            Method::Post => self.client.post(url).body(body.to_vec()),
        };
        if let Some(token) = token {
            request = request.bearer_auth(token.expose());
        }
        let lost = |_| TransportError::Interrupted;
        let reply = request.send().await.map_err(lost)?;
        let status = reply.status().as_u16();
        let body = reply.bytes().await.map_err(lost)?.to_vec();
        assert!(body.len() <= BODY_BYTES);
        Ok(RelayReply { status, body })
    }

    async fn post<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        token: Option<&Secret>,
        body: Value,
    ) -> Check<T> {
        let reply = self
            .call(Method::Post, path, token, body.to_string().as_bytes())
            .await;
        decode(&reply.map_err(|_| Code("unavailable"))?)
    }

    /// Same exchange as the producer, which also needs an encryption suite.
    async fn session(&self, key: &SigningKey, binding: &Binding) -> Secret {
        let instance = binding.instance_id.as_str();
        let path = |route: Route<'_>| route.path().unwrap();
        let challenge = self
            .post(
                &path(Route::SessionChallenge { instance }),
                None,
                json!({ "contract": CONTRACT }),
            )
            .await
            .unwrap();
        let subject = SessionSubject {
            account_id: binding.account_id.clone(),
            instance_id: instance.into(),
            space_id: binding.space_id.clone(),
            producer_generation: "generation-restored".into(),
        };
        let started = now_ms();
        let statement = Statement::Session(subject.clone());
        let signature = key.sign(&statement, &self.origin, &challenge, started);
        let grant: SessionGrant = self
            .post(
                &path(Route::SessionOpen { instance }),
                None,
                json!({
                    "contract": CONTRACT, "challenge_id": challenge.challenge_id,
                    "subject": subject, "signature": signature.unwrap(),
                }),
            )
            .await
            .unwrap();
        ServiceSession::admit(&grant, &subject, started, now_ms())
            .unwrap()
            .token()
            .clone()
    }

    /// Ask the relay whether it revoked this instance, with the key of the instance.
    /// `applied` also confirms that its space can no longer start work.
    async fn revocation(&self, key: &SigningKey, binding: &Binding, applied: bool) -> Check<Value> {
        let path = format!("{PREFIX}/instances/{}/revocation", binding.instance_id);
        let challenge = self
            .post(
                &format!("{path}/challenges"),
                None,
                json!({"contract":CONTRACT}),
            )
            .await?;
        let body = key.prove_revocation(binding, applied, &self.origin, &challenge, now_ms())?;
        let reply: Value = self.post(&path, None, body).await?;
        assert_eq!(reply["challenge_id"], challenge.challenge_id);
        assert_eq!(reply["instance_id"], binding.instance_id);
        Ok(reply)
    }

    async fn acknowledge(&self, key: &SigningKey, binding: &Binding) {
        let reply = self.revocation(key, binding, true).await.unwrap();
        assert_eq!(reply["state"], "revoked");
        assert!(reply["acknowledged_at"].is_string());
    }

    /// Read the state of the former instances now.
    async fn recovery(
        &self,
        binding: &Binding,
        session: &Secret,
        former: &[FormerInstance],
    ) -> Check<RelayState> {
        let instance = &binding.instance_id;
        let asked: Vec<_> = former.iter().map(|item| &item.instance_id).collect();
        let answer: Recovery = self
            .post(
                &format!("{PREFIX}/instances/{instance}/recovery"),
                Some(session),
                json!({ "contract": CONTRACT, "former_instance_ids": asked }),
            )
            .await?;
        assert_eq!(answer.contract, CONTRACT);
        let mut former = Vec::new();
        for item in answer.former {
            let known = match (item.state, item.revoked_at, item.acknowledged_at) {
                (State::Active, None, None) => Known::Active,
                (State::Revoked, Some(at), None) => Known::Revoked {
                    at_ms: millis(&at)?,
                },
                (State::Revoked, Some(at), Some(ack)) => Known::Acknowledged {
                    revoked_at_ms: millis(&at)?,
                    at_ms: millis(&ack)?,
                },
                _ => return Err(Code("validation_failed")),
            };
            former.push((item.instance_id, known));
        }
        Ok(RelayState {
            observed_at_ms: millis(&answer.observed_at)?,
            account_id: answer.association.account_id,
            instance_id: answer.association.instance_id,
            rights_generation: answer.association.rights_generation,
            rights_validated_at_ms: millis(&answer.association.rights_validated_at)?,
            former,
        })
    }
}

impl RecoveryRelay for Https {
    async fn state(
        &self,
        key: &SigningKey,
        new: &Binding,
        former: &[FormerInstance],
    ) -> Check<RelayState> {
        let session = self.session(key, new).await;
        self.recovery(new, &session, former).await
    }

    /// The host of the bench asks the relay itself and ignores these bytes.
    async fn replacement(&self, _: &SigningKey, _: &Binding, _: &str) -> Check<Vec<u8>> {
        Ok(b"untrusted".to_vec())
    }
}

impl RelayTransport for Https {
    async fn send(&self, request: RelayRequest<'_>) -> Result<RelayReply, TransportError> {
        assert_eq!(request.origin, &self.origin);
        let token = request.session.map(|session| match session {
            Credential::Offer(token) => token,
            Credential::Instance(session) => session.token(),
        });
        let path = request.route.path().unwrap();
        self.call(request.route.method(), &path, token, request.body)
            .await
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Recovery {
    contract: String,
    observed_at: String,
    association: CurrentAssociation,
    former: Vec<FormerState>,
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
struct FormerState {
    instance_id: String,
    state: State,
    revoked_at: Option<String>,
    acknowledged_at: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum State {
    Active,
    Revoked,
}

/// One server, its machine and its confirmed instance.
pub(crate) struct Server {
    key: SigningKey,
    pub(crate) associated: Associated,
}

impl Server {
    async fn associate(
        relay: &mut Relay,
        https: &Https,
        space_id: &str,
        name: &str,
        identity: (SigningKey, Suite),
    ) -> Self {
        let (key, _) = SigningKey::generate().unwrap();
        let machine = (&*format!("machine-{name}"), &key);
        Self::associate_on(machine, relay, https, space_id, name, identity).await
    }

    /// The caller holds the key of the machine.
    pub(crate) async fn associate_on(
        (machine_id, machine): (&str, &SigningKey),
        relay: &mut Relay,
        https: &Https,
        space_id: &str,
        name: &str,
        identity: (SigningKey, Suite),
    ) -> Self {
        let (key, encryption) = identity;
        let now = now_ms();
        let offer = json!({
            "association_id": format!("association-{name}"),
            "machine": {
                "machine_id": machine_id, "label": "Synthetic server",
                "signing_public_key": machine.public_key(),
                "platform": "ubuntu-24.04", "architecture": "aarch64",
            },
            "space": {
                "space_id": space_id, "usage": "personal",
                "signing_public_key": key.public_key(),
                "encryption_public_key": encryption.public_key(),
            },
            "issued_at": timestamp(now).unwrap(),
            "expires_at": timestamp(now + 600_000).unwrap(),
        });
        let mut offer = PendingOffer::new(offer, Secret::generate().unwrap()).unwrap();
        let sign = async |subject: &_, challenge: &_| {
            let statement = Statement::MachineOffer(Clone::clone(subject));
            machine.sign(&statement, &https.origin, challenge, now_ms())
        };
        let channel = register_offer(https, &https.origin, &Wall, &offer, &key, sign)
            .await
            .unwrap();
        relay.send(json!({ "action": "confirm", "fragment": offer.fragment() }));
        let associated = channel.poll(https, &mut offer, &Wall).await;
        let associated = associated.unwrap().expect("no confirmation");
        assert_eq!(relay.line(), associated.binding().instance_id);
        Self { key, associated }
    }
}

/// Every access of the restored space still waits for the user.
async fn assert_revoked(store: &SpaceStore) {
    for (sql, expected) in [
        (
            "SELECT group_concat(state) FROM server_connections",
            "reauth_required",
        ),
        (
            "SELECT group_concat(mandate) FROM server_deployments",
            "revoked",
        ),
        (
            "SELECT group_concat(mandate_id || (revoked_at IS NOT NULL)) FROM server_mandates",
            "mandate-former1",
        ),
    ] {
        assert_eq!(text(store, sql).await, expected, "{sql}");
    }
}

#[tokio::test]
#[ignore = "requires Bun, openssl and frontend dependencies"]
async fn another_server_waits_for_the_clock_of_the_relay() {
    restore_with_relay(false).await;
}

#[tokio::test]
#[ignore = "requires Bun, openssl and frontend dependencies"]
async fn another_server_can_resume_after_the_former_one_acknowledges() {
    restore_with_relay(true).await;
}

async fn restore_with_relay(acknowledge: bool) {
    let (mut relay, https) = Relay::start();

    // The former server works in space B, with a mandate valid for 24 hours.
    let spaces = Spaces::new();
    let b = spaces.create(B);
    let former = Server::associate(
        &mut relay,
        &https,
        B,
        "former",
        (
            SigningKey::generate().unwrap().0,
            Suite::generate().unwrap(),
        ),
    )
    .await;
    let binding = former.associated.binding();
    populate(B, &b).await;
    let store = open(B, &b).await;
    execute(
        &store,
        &format!(
            "UPDATE server_space SET relay_origin = '{}', account_id = '{}', instance_id = '{}'",
            https.origin.as_str(),
            binding.account_id,
            binding.instance_id,
        ),
    )
    .await;
    let due = departures::prepare(&store, &former, acknowledge).await;
    store.close().await;
    let backup = spaces.path().join("backup");
    back_up(lock(B, &b), &backup).await.unwrap();
    let source = snapshot(&b);

    // The other server has the layout of an installation, for its policy.
    let state = Spaces::new();
    let a = state.path().join("spaces").join(A);
    for name in ["spaces", "policy"] {
        fs::create_dir(state.path().join(name)).unwrap();
    }
    for directory in [state.path(), &state.path().join("policy")] {
        set_mode(directory, 0o711);
    }
    fs::rename(state.create(A), &a).unwrap();
    let report = restore(lock(A, &a), &backup).await.unwrap();
    assert_eq!(report.source_space_id, B);
    assert_eq!(
        report.former_instances,
        [FormerInstance {
            relay_origin: https.origin.as_str().into(),
            account_id: binding.account_id.clone(),
            instance_id: binding.instance_id.clone(),
            may_still_run: true,
        }]
    );
    assert_detached(A, &a).await;

    // A new key pair survives a restart even while admission is still closed.
    let store = open(A, &a).await;
    let suite = Suite::generate().unwrap();
    let signing = keys::initialize(&store, &suite.export().unwrap())
        .await
        .unwrap();
    let public = (signing.public_key(), suite.public_key().to_owned());
    drop((signing, suite));
    let store = restart(store).await;
    let identity = keys::load(&store, None, Suite::import).await.unwrap();
    assert_eq!(
        public,
        (identity.0.public_key(), identity.1.public_key().to_owned())
    );
    assert!(
        keys::initialize(&store, &Suite::generate().unwrap().export().unwrap())
            .await
            .is_err()
    );
    let new = Server::associate(&mut relay, &https, A, "restored", identity).await;
    let created = new.associated.binding();
    assert_eq!(created.account_id, binding.account_id);
    assert_ne!(created.instance_id, binding.instance_id);
    assert!(keys::load(&store, Some(created), Suite::import)
        .await
        .is_err());
    let former_instances = &report.former_instances;

    let origin = &https.origin;
    let machine = (&*created.machine_id, &*created.machine_signing_public_key);
    // The host of the other server waits for a first association.
    let host = FakeHost::new(&store, origin, machine, None);
    let context = store.space().context().clone();
    let never = async |_: &str, _: &str| -> bool { panic!("nothing to replace") };

    let state = https.state(&new.key, created, former_instances).await;
    assert_eq!(
        state.unwrap().former,
        [(binding.instance_id.clone(), Known::Active)]
    );
    let refused = host.resume(store, &new.associated, &https, never).await;
    assert_eq!(refused.unwrap_err().code(), "FORMER_SERVER_ACTIVE");
    let mut store = reopen(&context).await;
    assert_eq!(admission(&store).await, "SPACE_ADMISSION_CLOSED");

    relay.send(json!({ "action": "revoke", "instance": binding.instance_id }));
    assert_eq!(relay.line(), binding.instance_id);
    let delays: &[i64] = if acknowledge {
        &[0]
    } else {
        &[0, MANDATE_MS - 1]
    };
    for &elapsed in delays {
        relay.send(json!({ "action": "elapse", "ms": elapsed }));
        relay.line();
        let state = https.state(&new.key, created, former_instances).await;
        let stops = check_stops(origin, &new.associated, former_instances, &state.unwrap());
        let StopProof::Revoked {
            revoked_at_ms,
            observed_at_ms,
        } = stops.unwrap()[0].proof
        else {
            panic!("the former server did not answer");
        };
        assert_eq!(observed_at_ms - revoked_at_ms, elapsed);
        let refused = host.resume(store, &new.associated, &https, never).await;
        assert_eq!(refused.unwrap_err().code(), "FORMER_SERVER_ACTIVE");
        assert_eq!(host.called(), "space.self");
        store = reopen(&context).await;
        assert_eq!(admission(&store).await, "SPACE_ADMISSION_CLOSED");
        assert_revoked(&store).await;
    }

    if acknowledge {
        // The former server applies its withdrawal with its scheduler stopped.
        let old = open(B, &b).await;
        withdraw(&old).await.unwrap();
        old.close().await;
        let old = open(B, &b).await;
        assert_eq!(admission(&old).await, "SPACE_ADMISSION_CLOSED");
        old.close().await;
        https
            .acknowledge(&former.key, former.associated.binding())
            .await;
    } else {
        // Opened 24 hours before the next reading, and the latest of this instance.
        relay.send(json!({ "action": "elapse", "ms": 0 }));
        relay.line();
        let session = https.session(&new.key, created).await;
        // Only the relay reached this instant. The clock of the space did not.
        relay.send(json!({ "action": "elapse", "ms": MANDATE_MS }));
        assert!(millis(&relay.line()).unwrap() > now_ms());
        // A session expired for the relay proves nothing.
        let expired = https.recovery(created, &session, former_instances).await;
        assert_eq!(expired.unwrap_err().as_str(), "unauthorized");
    }
    let state = https.state(&new.key, created, former_instances).await;
    let stops = check_stops(origin, &new.associated, former_instances, &state.unwrap());
    assert_eq!(
        stops.unwrap()[0].proof == StopProof::Acknowledged,
        acknowledge
    );
    let resumed = host.resume(store, &new.associated, &https, never).await;
    assert_eq!(resumed.unwrap(), Outcome::Recorded);
    assert_eq!(host.called(), "space.self space.bind");
    let store = reopen(&context).await;
    assert_eq!(admission(&store).await, "open");
    assert_revoked(&store).await;

    // The new association survives this restart.
    let (_, recorded) = SpaceInstanceStore::resume(&store, &https.origin, &created.instance_id)
        .await
        .unwrap();
    assert_eq!(&recorded, created);
    keys::load(&store, Some(&recorded), Suite::import)
        .await
        .unwrap();
    assert!(keys::load(&store, None, Suite::import).await.is_err());
    let gate = PolicyGate::for_local_owner(&store, &https.origin, &created.account_id);
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await.unwrap();
    let admitted = gate.admit(&mut tx).await.unwrap();
    tx.commit().await.unwrap();
    admitted.confirm().unwrap();
    assert_revoked(&store).await;
    if !acknowledge {
        assert!(snapshot(&b) == source);
    }
    departures::check(open(B, &b).await, store, &new, due, acknowledge).await;
    relay.stop();
}
