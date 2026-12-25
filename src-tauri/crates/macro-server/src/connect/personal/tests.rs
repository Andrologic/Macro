//! A synthetic space restarted through [`PersonalSpace`]: real SQLite, vault,
//! policy file, engine and sealed messages. The relay is a double in memory, so
//! nothing here proves a network. No model is ever called.
use super::*;
use crate::{
    connect::{
        association_store::tests::{confirm_owner, installed_space, restart, restart_owner},
        canonical::{
            decode_base64, decode_key, encode_base64, encode_key, millis, sealed_associated_data,
            sha256_hex, text, timestamp,
        },
        identity::Binding,
        message::Message,
        revocation::ACCOUNT_DELETION,
        rights::Device,
        sealed::{check_envelope, check_opened, Peers, SUITE},
        service::QUALIFIED,
        session::{Challenge, RelayOrigin, SessionSubject},
        transport::{RelayReply, RelayRequest, Route, TransportError},
        CONTRACT,
    },
    connections::{
        access::{PersonalProvider, PersonalSettings, Protocol},
        providers::{ModelDeclaration, ProviderDeclaration},
        Operation, WriteReason,
    },
    support::Spaces,
};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    path::PathBuf,
    sync::{
        atomic::{AtomicI64, Ordering::Relaxed},
        Mutex,
    },
    time::Duration,
};
use tokio::sync::mpsc;

use crate::connect::test_hpke as hpke;
mod live;
#[allow(
    dead_code,
    clippy::duplicate_mod,
    reason = "shared archive of the publications"
)]
#[path = "../../../tests/support/report.rs"]
mod report;

const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;
const LABEL: &str = "Synthetic server";
const MODEL: &str = "demo/model";
const SETTINGS: &[u8] =
    br#"{"schemaVersion":1,"hiddenAgentIds":[],"workingFolderMode":"perExecution"}"#;

pub(in crate::connect) fn origin() -> RelayOrigin {
    RelayOrigin::parse("https://relay.example").unwrap()
}

#[derive(Clone)]
pub(in crate::connect) struct TestClock(pub(in crate::connect) Arc<AtomicI64>);

impl Clock for TestClock {
    fn now(&self) -> i64 {
        self.0.load(Relaxed)
    }
}

/// What the relay says of a session and of the revocation of the instance.
#[derive(Default)]
pub(in crate::connect) struct Withdrawal {
    /// Answer 401 to the sessions, for any reason.
    pub(in crate::connect) refused: bool,
    offline: bool,
    pub(in crate::connect) revoked: bool,
    /// `None` for a relay that cannot tell whether an account was deleted.
    pub(in crate::connect) deleted: Option<bool>,
    /// The next questions about the revocation that fail, with this status.
    failures: VecDeque<u16>,
    /// Signed questions, true for a confirmation.
    pub(in crate::connect) asked: Vec<bool>,
}

impl Withdrawal {
    fn refuses(&mut self, route: Route<'_>) -> Option<u16> {
        match route {
            Route::RevocationChallenge { .. } => self.failures.pop_front(),
            Route::Revocation { .. } | Route::Support | Route::SessionChallenge { .. } => None,
            _ => self.refused.then_some(401),
        }
    }

    fn answer(&mut self, body: &Value, at: &str) -> Value {
        self.asked
            .push(body["subject"]["applied"].as_bool().unwrap());
        let mut answer = json!({
            "contract": CONTRACT, "challenge_id": body["challenge_id"], "observed_at": at,
            "instance_id": body["subject"]["instance_id"],
            "state": if self.revoked { "revoked" } else { "active" },
            "revoked_at": self.revoked.then_some(at),
            "acknowledged_at": self.asked.contains(&true).then_some(at),
        });
        let asked = self.deleted.map(|_| json!(["account_deletion"]));
        assert_eq!(body.get("include"), asked.as_ref());
        if let Some(deleted) = self.deleted {
            answer["account_deleted_at"] = json!(deleted.then_some(at));
        }
        answer
    }
}

/// Relay in memory. It gives each queued delivery once.
#[derive(Clone)]
pub(in crate::connect) struct Relay {
    clock: TestClock,
    pub(in crate::connect) deliveries: Arc<Mutex<VecDeque<Value>>>,
    /// Revocations that the instance has not acknowledged.
    revocations: Arc<Mutex<Vec<Value>>>,
    pub(in crate::connect) generations: Arc<Mutex<Vec<String>>>,
    /// Time of each validation, by the relay's clock.
    validated: Arc<Mutex<Vec<i64>>>,
    waiting: Option<Arc<tokio::sync::Notify>>,
    pub(in crate::connect) withdrawal: Arc<Mutex<Withdrawal>>,
    pub(in crate::connect) answers: mpsc::UnboundedSender<Value>,
}

impl Relay {
    pub(in crate::connect) fn new(clock: TestClock, answers: mpsc::UnboundedSender<Value>) -> Self {
        Self {
            clock,
            deliveries: Default::default(),
            revocations: Default::default(),
            generations: Default::default(),
            validated: Default::default(),
            waiting: None,
            withdrawal: Default::default(),
            answers,
        }
    }
}

impl RelayTransport for Relay {
    async fn send(&self, request: RelayRequest<'_>) -> Result<RelayReply, TransportError> {
        assert_eq!(request.origin, &origin());
        let now = self.clock.now();
        let at = |ms| timestamp(ms).unwrap();
        let body: Value = serde_json::from_slice(request.body).unwrap_or_default();
        if self.withdrawal.lock().unwrap().offline {
            return Err(TransportError::Offline);
        }
        if let Some(status) = self.withdrawal.lock().unwrap().refuses(request.route) {
            return Ok(reply(status, &Value::Null));
        }
        let value = match request.route {
            Route::Support => {
                let deletion = self.withdrawal.lock().unwrap().deleted;
                let extensions: Vec<_> = deletion.iter().map(|_| ACCOUNT_DELETION).collect();
                json!({ "contracts": [CONTRACT], "extensions": extensions })
            }
            Route::Revocation { .. } => self.withdrawal.lock().unwrap().answer(&body, &at(now)),
            Route::SessionChallenge { .. } | Route::RevocationChallenge { .. } => {
                json!(Challenge {
                    contract: CONTRACT.into(),
                    challenge_id: "challenge-0001".into(),
                    nonce: encode_key(&[8; 32]),
                    issued_at: at(now),
                    expires_at: at(now + 60_000),
                })
            }
            Route::SessionOpen { .. } => {
                let subject: SessionSubject =
                    serde_json::from_value(body["subject"].clone()).unwrap();
                let mut generations = self.generations.lock().unwrap();
                generations.push(subject.producer_generation.clone());
                json!({
                    "contract": CONTRACT, "account_id": subject.account_id,
                    "instance_id": subject.instance_id,
                    "producer_generation": subject.producer_generation,
                    "session_token": encode_key(&[7; 32]),
                    "issued_at": at(now), "expires_at": at(now + 3_600_000),
                })
            }
            Route::Message { .. } if body["operation"] == "mandate.validate" => {
                let mut result = body["body"].clone();
                let revocations = self.revocations.lock().unwrap();
                assert_eq!(result["applied_through_sequence"], revocations.len());
                let id = &result["mandate_id"];
                assert!(revocations.iter().all(|it| it["mandate_id"] != *id));
                // A slow answer must not postpone the next validation.
                self.clock.0.fetch_add(1_000, Relaxed);
                self.validated.lock().unwrap().push(now);
                result["validated_at"] = at(now).into();
                result["expires_at"] = at(now + DAY).into();
                json!({
                    "contract": CONTRACT, "type": "response", "operation": "mandate.validate",
                    "request_id": body["request_id"], "account_id": body["account_id"],
                    "instance_id": body["instance_id"], "result": result,
                })
            }
            Route::Message { .. } => {
                assert_eq!(body["operation"], "mandate.sync");
                let after = body["body"]["after_sequence"].as_i64().unwrap();
                let revocations = self.revocations.lock().unwrap();
                json!({
                    "contract": CONTRACT, "type": "response", "operation": "mandate.sync",
                    "request_id": body["request_id"], "account_id": body["account_id"],
                    "instance_id": body["instance_id"],
                    "result": {
                        "after_sequence": after, "through_sequence": revocations.len(),
                        "complete": true, "revocations": revocations[after as usize..],
                    }
                })
            }
            Route::Poll { .. } if self.waiting.is_some() => {
                self.waiting.as_ref().unwrap().notify_one();
                return std::future::pending().await;
            }
            Route::Poll { .. } => match self.deliveries.lock().unwrap().pop_front() {
                Some(delivery) => delivery,
                None => return Ok(reply(204, &Value::Null)),
            },
            Route::Authorize { .. } => {
                json!({ "contract": CONTRACT, "execute_before": at(now + 5_000) })
            }
            Route::Result { .. } => {
                self.answers.send(body).unwrap();
                return Ok(reply(204, &Value::Null));
            }
            _ => panic!("a restarted space makes no offer"),
        };
        Ok(reply(200, &value))
    }
}

fn reply(status: u16, value: &Value) -> RelayReply {
    let body = value.to_string().into_bytes();
    RelayReply { status, body }
}

/// Owner of the space, who only knows the confirmed binding.
pub(in crate::connect) struct Desktop {
    pub(in crate::connect) suite: hpke::Suite,
    pub(in crate::connect) binding: Binding,
    device: Device,
    pub(in crate::connect) relay: Relay,
    answers: mpsc::UnboundedReceiver<Value>,
    sent: usize,
    /// Generation of the rights that the device knows.
    pub(in crate::connect) generation: i64,
}

impl Desktop {
    /// Result of a sealed request, or the code of its sealed refusal.
    pub(in crate::connect) async fn call(
        &mut self,
        operation: &str,
        body: Value,
    ) -> Result<Value, String> {
        let (request, envelope) = self.seal(operation, body, |_| {});
        self.relay.deliveries.lock().unwrap().push_back(json!({
            "contract": CONTRACT, "delivery_id": format!("delivery-{:04}", self.sent),
            "actor": self.device, "message": envelope,
        }));
        let answer = self.answers.recv().await.unwrap();
        assert_eq!(answer["outcome"], "answered", "{answer}");
        self.open(&request, answer["message"].clone())
    }

    /// Seal a request as the associated device does. `change` alters the visible
    /// envelope before the sealing.
    pub(in crate::connect) fn seal(
        &mut self,
        operation: &str,
        body: Value,
        change: impl FnOnce(&mut Value),
    ) -> (Message, Value) {
        self.sent += 1;
        let (binding, device) = (&self.binding, &self.device);
        let now = self.relay.clock.now();
        let request = Message::new(json!({
            "contract": CONTRACT, "type": "request", "operation": operation,
            "request_id": format!("request-{:04}", self.sent),
            "account_id": binding.account_id, "instance_id": binding.instance_id,
            "rights_generation": self.generation, "body": body,
        }))
        .unwrap();
        let mut envelope = json!({
            "contract": CONTRACT, "type": "sealed", "direction": "request",
            "request_id": request.value()["request_id"], "account_id": device.account_id,
            "session_id": device.session_id, "device_id": device.device_id,
            "instance_id": binding.instance_id, "operation": operation,
            "expires_at": timestamp(now + 60_000).unwrap(), "suite": SUITE,
            "sender_public_key": self.suite.public_key(),
            "recipient_public_key": binding.instance_encryption_public_key,
        });
        change(&mut envelope);
        let (key, sealed) = self
            .suite
            .seal(
                &binding.instance_encryption_public_key,
                &sealed_associated_data(&envelope).unwrap(),
                &request.to_bytes().unwrap(),
            )
            .unwrap();
        envelope["encapsulated_key"] = key.into();
        envelope["ciphertext"] = encode_base64(&sealed).into();
        (request, envelope)
    }

    /// Result of a sealed answer, or the code of its sealed refusal.
    pub(in crate::connect) fn open(
        &self,
        request: &Message,
        envelope: Value,
    ) -> Result<Value, String> {
        let (binding, device) = (&self.binding, &self.device);
        let now = self.relay.clock.now();
        let envelope = Message::new(envelope).unwrap();
        let peers = Peers {
            device,
            binding,
            device_key: self.suite.public_key(),
            now,
        };
        check_envelope(&envelope, peers).unwrap();
        let fields = envelope.value();
        let clear = self
            .suite
            .open(
                &binding.instance_encryption_public_key,
                text(&fields["encapsulated_key"]),
                &sealed_associated_data(fields).unwrap(),
                &decode_base64(text(&fields["ciphertext"])).unwrap(),
            )
            .unwrap();
        let answer = Message::parse(&clear).unwrap();
        check_opened(&envelope, &answer, peers).unwrap();
        request.validate_exchange(&answer).unwrap();
        match answer.error_code() {
            Some(code) => Err(code.as_str().to_owned()),
            None => Ok(answer.result().clone()),
        }
    }

    /// Publish a version that names no model, then activate it.
    async fn publish(&mut self) -> Value {
        let configuration = json!({ "start_message": null, "connections": [],
            "inputs": [{ "key": "orders", "type": "number", "value": "3" }] });
        let archive = report::archive_for(json!({}));
        let prepared = self.prepare("operation-begin", archive, SETTINGS, configuration);
        let prepared = prepared.await;
        self.confirm(&prepared).await
    }

    /// Send a version and ask for its plan.
    async fn prepare(
        &mut self,
        operation: &str,
        archive: Vec<u8>,
        settings: &[u8],
        configuration: Value,
    ) -> Value {
        let part = |bytes: &[u8]| json!({ "bytes": bytes.len(), "sha256": sha256_hex(bytes) });
        let begin = json!({
            "operation_id": operation, "target": { "kind": "new" },
            "source": { "library_id": "library-demo", "system_id": "report", "version": 3 },
            "archive": part(&archive), "settings": part(settings),
        });
        let begun = self.call("publication.begin", begin).await.unwrap();
        let id = begun["receipt"]["result"]["publication_id"].clone();
        for (part, bytes) in [("archive", &archive[..]), ("settings", settings)] {
            let chunk = json!({
                "publication_id": id, "part": part, "offset": 0, "bytes": bytes.len(),
                "sha256": sha256_hex(bytes), "data": encode_base64(bytes),
            });
            self.call("publication.chunk", chunk).await.unwrap();
        }
        let prepare = json!({ "publication_id": id, "configuration": configuration });
        self.call("publication.prepare", prepare).await.unwrap()
    }

    async fn confirm(&mut self, prepared: &Value) -> Value {
        assert_eq!(prepared["outcome"], "ready", "{prepared}");
        let plan = &prepared["plan"];
        assert_eq!(plan["models"][0]["provider_id"], "provider-demo");
        assert_eq!(plan["models"][0]["model_id"], "model");
        let confirm = json!({
            "operation_id": "operation-confirm", "publication_id": plan["publication_id"],
            "plan_id": plan["plan_id"], "plan_sha256": prepared["plan_sha256"],
            "deployment_id": plan["deployment"]["deployment_id"],
            "expected_revision": null, "approvals": [], "confirmation": "activate_deployment",
        });
        let confirmed = self.call("publication.confirm", confirm).await.unwrap();
        assert_eq!(confirmed["receipt"]["state"], "applied", "{confirmed}");
        confirmed["receipt"]["result"].clone()
    }
}

/// Every function, as qualified by a synthetic host.
pub(in crate::connect) fn settings(owner: ActiveOwner) -> HostSettings {
    HostSettings {
        owner,
        server_label: LABEL.into(),
        enabled: [
            Capability::Rights,
            Capability::Publication,
            Capability::Mandates,
            Capability::Receipts,
            Capability::Schedules,
            Capability::Lifecycle,
            Capability::Launch,
            Capability::Connections,
            Capability::Inventory,
            Capability::Details,
            Capability::Stop,
            Capability::Decisions,
            Capability::Providers,
        ]
        .into(),
        // The same as an installed space.
        qualified: QUALIFIED.into(),
    }
}

pub(in crate::connect) struct Site {
    pub(in crate::connect) spaces: Spaces,
    pub(in crate::connect) store: Arc<SpaceStore>,
    pub(in crate::connect) clock: TestClock,
    pub(in crate::connect) desktop: Desktop,
}

impl Site {
    /// Space associated by a previous process, with one connected model.
    pub(in crate::connect) async fn new() -> Self {
        Self::with_model(true).await
    }

    async fn with_model(configured: bool) -> Self {
        let now = millis("2026-01-10T07:01:00Z").unwrap();
        let clock = TestClock(Arc::new(AtomicI64::new(now)));
        let (spaces, store) = installed_space().await;
        let [server, suite] = [(); 2].map(|()| hpke::Suite::generate().unwrap());
        let signing = keys::initialize(&store, &server.export().unwrap())
            .await
            .unwrap();
        let device_key = decode_key(suite.public_key()).unwrap().try_into().unwrap();
        let space_keys = [signing.public_key(), server.public_key().to_owned()];
        let associated = confirm_owner(space_keys, device_key);
        if configured {
            configure_model(&store).await;
        }
        let store = restart_owner(store, &origin(), &associated, now).await;
        let (answer, answers) = mpsc::unbounded_channel();
        let relay = Relay::new(clock.clone(), answer);
        let desktop = Desktop {
            suite,
            binding: associated.binding().clone(),
            device: associated.receipt().actor.clone(),
            relay,
            answers,
            sent: 0,
            generation: 1,
        };
        Self {
            spaces,
            store: Arc::new(store),
            clock,
            desktop,
        }
    }

    fn host(&self) -> HostSettings {
        settings(ActiveOwner {
            origin: origin(),
            space_id: self.store.space().context().space_id().clone(),
            instance_id: self.desktop.binding.instance_id.clone(),
            machine_id: self.desktop.binding.machine_id.clone(),
            public_key: self.desktop.binding.machine_signing_public_key.clone(),
        })
    }

    /// Open policy of this owner, whose files belong to the user of the test.
    pub(in crate::connect) fn policy(&self) -> PolicyGate {
        let account = &self.desktop.binding.account_id;
        PolicyGate::for_local_owner(&self.store, &origin(), account)
    }

    fn policy_file(&self) -> PathBuf {
        let name = format!("{}.json", self.desktop.binding.space_id);
        self.spaces.path().join("policy").join(name)
    }

    async fn reopen(
        &self,
        policy: PolicyGate,
        host: HostSettings,
        import: impl FnOnce(&[u8; 32]) -> Check<hpke::Suite>,
    ) -> Result<(PersonalSpace<Relay, hpke::Suite, TestClock>, StartupReport), ReopenError> {
        let (relay, clock) = (self.desktop.relay.clone(), self.clock.clone());
        PersonalSpace::reopen_under(policy, self.store.clone(), host, relay, clock, import).await
    }

    async fn started(&self) -> PersonalSpace<Relay, hpke::Suite, TestClock> {
        let started = self
            .reopen(self.policy(), self.host(), hpke::Suite::import)
            .await;
        let (space, report) = started.unwrap_or_else(|error| panic!("{error:?}"));
        assert_eq!(report, StartupReport::default());
        space
    }

    /// Stop the process and start another one on the same files.
    async fn restart(self) -> Self {
        let store = Arc::try_unwrap(self.store).expect("the stopped space released its storage");
        Self {
            store: Arc::new(restart(store).await),
            ..self
        }
    }

    async fn count(&self, query: &'static str) -> i64 {
        sqlx::query_scalar(query)
            .fetch_one(self.store.pool())
            .await
            .unwrap()
    }
}

async fn configure_model(store: &SpaceStore) {
    let declaration = ProviderDeclaration {
        connection_id: "conn_demo".into(),
        provider_id: "provider-demo".into(),
        destination: "https://models.example.test/v1".into(),
        models: vec![ModelDeclaration {
            name: MODEL.into(),
            model_id: "model".into(),
            efforts: vec![],
        }],
        local_network: false,
    };
    let operation = Operation {
        id: "write-key-demo".into(),
        actor: "actor_demo".into(),
        params_sha256: declaration.binding_sha256(),
    };
    let connection = declaration.connection(0);
    let reason = WriteReason::Reconnection;
    let receipt = store
        .write_secret(&operation, &connection, reason, b"fixture-demo")
        .await
        .unwrap();
    assert!(receipt.succeeded);
    let providers = vec![PersonalProvider {
        declaration,
        protocol: Protocol::ChatCompletions,
    }];
    PersonalSettings::save(store, Kind::Owner, 0, providers, Some(MODEL.into()))
        .await
        .unwrap();
}

#[tokio::test]
async fn first_provider_is_ready_for_publication_without_restarting_the_service() {
    let mut site = Site::with_model(false).await;
    let space = site.started().await;
    let (stop, receiver) = watch::channel(false);
    let resident = space.run(receiver, |_| {}, |_| {});
    let desktop = &mut site.desktop;
    let client = async {
        let setup = json!({
            "operation_id": "operation-first", "expected_generation": 0, "default_model": MODEL,
            "providers": [{
                "provider_id": "provider-demo", "connection_id": "conn_demo",
                "protocol": "chat-completions", "destination": "https://models.example.test/v1",
                "models": [{ "name": MODEL, "model_id": "model", "efforts": [] }],
                "key": { "expected_generation": 0, "value": "fixture-demo" }
            }]
        });
        let saved = desktop.call("providers.configure", setup).await.unwrap();
        assert_eq!(saved["generation"], 1);
        desktop.publish().await;
        stop.send(true).unwrap();
    };
    let (stopped, ()) = tokio::time::timeout(Duration::from_secs(60), async {
        tokio::join!(resident, client)
    })
    .await
    .unwrap();
    assert_eq!(stopped, Ok(()));
}

#[tokio::test]
async fn a_local_provider_is_declared_but_no_publication_uses_it_without_an_approval() {
    // Stands for a local model: it must never receive a connection.
    let model = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    model.set_nonblocking(true).unwrap();
    let local = format!("http://{}/v1", model.local_addr().unwrap());
    let mut site = Site::with_model(false).await;
    let space = site.started().await;
    let (stop, receiver) = watch::channel(false);
    let resident = space.run(receiver, |_| {}, |_| {});
    let desktop = &mut site.desktop;
    let client = async {
        let setup = |destination: &str| {
            json!({
                "operation_id": "operation-local", "expected_generation": 0, "default_model": MODEL,
                "providers": [{
                    "provider_id": "provider-demo", "connection_id": "conn_demo",
                    "protocol": "chat-completions", "destination": destination,
                    "models": [{ "name": MODEL, "model_id": "model", "efforts": [] }],
                    "key": { "expected_generation": 0, "value": "fixture-demo" }
                }]
            })
        };
        for refused in [
            "https://localhost/v1",
            "https://model.local/v1",
            "https://8.8.8.8/v1",
            "https://169.254.169.254/v1",
            "https://192.168.001.020/v1",
        ] {
            let answer = desktop.call("providers.configure", setup(refused)).await;
            assert_eq!(answer.unwrap_err(), "validation_failed", "{refused}");
        }
        // The refusals stored nothing: the same operation and generations apply.
        let saved = desktop.call("providers.configure", setup(&local)).await;
        assert_eq!(saved.unwrap()["generation"], 1);
        let state = desktop.call("providers.read", json!({})).await.unwrap();
        assert_eq!(state["providers"][0]["destination"], *local);
        assert_eq!(state["connections"][0]["state"], "active");

        let configuration = json!({ "start_message": null, "connections": [],
            "inputs": [{ "key": "orders", "type": "number", "value": "3" }] });
        let prepared = desktop
            .prepare(
                "operation-begin",
                report::archive_for(json!({})),
                SETTINGS,
                configuration,
            )
            .await;
        assert_eq!(prepared["outcome"], "ready", "{prepared}");
        let plan = &prepared["plan"];
        assert!(plan["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|grant| grant["capability"] == "local_network"
                && grant["destination"] == *local
                && grant["approval_id"].is_string()));
        let confirm = json!({
            "operation_id": "operation-no-consent", "publication_id": plan["publication_id"],
            "plan_id": plan["plan_id"], "plan_sha256": prepared["plan_sha256"],
            "deployment_id": plan["deployment"]["deployment_id"],
            "expected_revision": null, "approvals": [], "confirmation": "activate_deployment",
        });
        let refusal = desktop.call("publication.confirm", confirm).await.unwrap();
        assert_eq!(refusal["receipt"]["state"], "rejected");
        assert_eq!(refusal["receipt"]["failure"], "forbidden");
        stop.send(true).unwrap();
    };
    let (stopped, ()) = tokio::time::timeout(Duration::from_secs(60), async {
        tokio::join!(resident, client)
    })
    .await
    .unwrap();
    assert_eq!(stopped, Ok(()));
    let silent = model.accept().unwrap_err();
    assert_eq!(silent.kind(), std::io::ErrorKind::WouldBlock);
}

#[tokio::test]
async fn a_restarted_space_serves_every_function_and_its_schedules_until_the_stop() {
    let mut site = Site::new().await;
    let space = site.started().await;
    assert_eq!(space.capabilities(), &site.host().enabled);
    let due = site.clock.now() + 3_600_000;
    let (stop, receiver) = watch::channel(false);
    let mut passes = 0;
    let resident = space.run(
        receiver,
        |outcome| assert!(matches!(outcome, Ok(Step::Idle | Step::Answered))),
        |tick| {
            assert!(tick.failures.is_empty() && tick.refused.is_empty() && tick.settled.is_empty());
            passes += 1;
        },
    );
    let desktop = &mut site.desktop;
    let client = async {
        let activated = desktop.publish().await;
        let deployment = &activated["deployment"];
        let schedule = json!({
            "operation_id": "operation-schedule",
            "deployment_id": deployment["deployment_id"],
            "expected_revision": deployment["revision"],
            "timing": { "first_at_ms": due, "time_zone": "Europe/Paris", "repeat": { "kind": "daily" } },
        });
        let created = desktop.call("schedule.create", schedule).await.unwrap();
        assert_eq!(created["receipt"]["result"]["first_at_ms"], due);
        // Reaches the service of the launches, which starts nothing here.
        let launch = json!({
            "operation_id": "operation-launch",
            "deployment_id": deployment["deployment_id"], "expected_revision": 2,
        });
        let refused = desktop.call("run.launch", launch).await;
        assert_eq!(refused.unwrap_err(), "stale_revision");
        let missing = desktop
            .call(
                "run.stop",
                json!({
                    "operation_id": "operation-stop", "run_id": "run-missing"
                }),
            )
            .await;
        assert_eq!(missing.unwrap_err(), "not_found");
        let inventory = desktop.call("inventory.read", json!({})).await.unwrap();
        assert_eq!(inventory["server_label"], LABEL);
        let unknown = json!({ "run_id": "run-missing", "thread_id": null, "cursor": null });
        let missing = desktop.call("run.read", unknown).await;
        assert_eq!(missing.unwrap_err(), "not_found");
        // The device changes the same providers as those of the launches.
        let state = desktop.call("providers.read", json!({})).await.unwrap();
        assert_eq!(state["default_model"], MODEL);
        let renew = json!({
            "operation_id": "operation-renew", "connection_id": "conn_demo",
            "expected_generation": 1, "key": "fixture-renewed",
        });
        let renewed = desktop.call("providers.renew", renew).await.unwrap();
        assert_eq!(renewed["generation"], 2);
        assert_eq!(inventory["deployments"][0]["schedule"]["next_at_ms"], due);
        // Suspended, resumed, then back on demand: each receipt can be read again.
        for (operation, state, schedule) in [
            ("deployment.suspend", "suspended", json!(due)),
            ("deployment.resume", "active", json!(due)),
            ("schedule.clear", "active", Value::Null),
        ] {
            let id = format!("operation-{}", operation.replace('.', "-"));
            let change = json!({
                "operation_id": id, "deployment_id": deployment["deployment_id"],
                "expected_revision": deployment["revision"],
            });
            let changed = desktop.call(operation, change).await.unwrap();
            let read = json!({ "operation_id": id, "operation": operation });
            let read = desktop.call("operation.read", read).await.unwrap();
            assert_eq!(read["receipt"], changed["receipt"]);
            let inventory = desktop.call("inventory.read", json!({})).await.unwrap();
            let found = &inventory["deployments"][0];
            assert_eq!(found["state"], state, "{operation}");
            assert_eq!(found["schedule"]["next_at_ms"], schedule, "{operation}");
        }
        // The rest of the test revokes the mandate of a scheduled deployment.
        let schedule = json!({
            "operation_id": "operation-schedule-again",
            "deployment_id": deployment["deployment_id"],
            "expected_revision": deployment["revision"],
            "timing": { "first_at_ms": due, "time_zone": "Europe/Paris", "repeat": { "kind": "daily" } },
        });
        desktop.call("schedule.create", schedule).await.unwrap();
        stop.send(true).unwrap();
        activated
    };
    let (stopped, activated) = tokio::time::timeout(Duration::from_secs(60), async {
        tokio::join!(resident, client)
    })
    .await
    .unwrap();
    assert_eq!(stopped, Ok(()));
    assert!(passes >= 1);

    // The device revokes the mandate while the server is stopped.
    let mandate = &activated["mandate"];
    site.desktop.relay.revocations.lock().unwrap().push(json!({
        "sequence": 1, "operation_id": "operation-revoke",
        "mandate_id": mandate["mandate_id"], "mandate_revision": mandate["revision"],
        "deployment_id": activated["deployment"]["deployment_id"],
        "revoked_at": timestamp(site.clock.now()).unwrap(),
    }));
    let site = site.restart().await;
    let space = site.started().await;
    let (stop, receiver) = watch::channel(false);
    let mut refused = Vec::new();
    let resident = space.run(
        receiver,
        |outcome| assert_eq!(outcome, Ok(Step::Idle)),
        |tick| {
            assert!(tick.failures.is_empty() && tick.settled.is_empty());
            refused.extend(tick.refused.iter().map(|it| it.refusal.code().to_owned()));
            site.clock.0.store(due, Relaxed);
            if !refused.is_empty() {
                stop.send(true).unwrap();
            }
        },
    );
    let stopped = tokio::time::timeout(Duration::from_secs(60), resident).await;
    assert_eq!(stopped.unwrap(), Ok(()));
    assert_eq!(refused, ["mandate_revoked"]);
    assert_eq!(site.count("SELECT count(*) FROM server_runs").await, 0);
    let generations = site.desktop.relay.generations.lock().unwrap().clone();
    assert_ne!(generations.first(), generations.last());
}

/// Wait, in real time, until the relay has validated `count` mandates.
async fn validations(relay: &Relay, count: usize) -> Vec<i64> {
    loop {
        let validated = relay.validated.lock().unwrap().clone();
        if validated.len() >= count {
            return validated;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn mandates_are_renewed_without_extending_the_rights_of_the_space() {
    let mut site = Site::new().await;
    let start = site.clock.now();
    // After the first 24 hours of the mandate and of the rights.
    let due = start + DAY + HOUR;
    let space = site.started().await;
    let (stop, receiver) = watch::channel(false);
    let mut settled = Vec::new();
    let resident = space.run(
        receiver,
        |outcome| assert!(matches!(outcome, Ok(Step::Idle | Step::Answered))),
        |tick| {
            assert!(
                tick.failures.is_empty() && tick.refused.is_empty(),
                "{tick:?}"
            );
            settled.extend(tick.settled);
            if !settled.is_empty() {
                stop.send(true).unwrap();
            }
        },
    );
    let clock = site.clock.clone();
    let desktop = &mut site.desktop;
    let client = async {
        let activated = desktop.publish().await;
        let deployment = &activated["deployment"];
        let schedule = json!({
            "operation_id": "operation-schedule",
            "deployment_id": deployment["deployment_id"],
            "expected_revision": deployment["revision"],
            "timing": { "first_at_ms": due, "time_zone": "Europe/Paris", "repeat": { "kind": "daily" } },
        });
        desktop.call("schedule.create", schedule).await.unwrap();
        let relay = desktop.relay.clone();
        let sessions = || relay.generations.lock().unwrap().len();
        assert_eq!(validations(&relay, 1).await, [start]);
        // In the same session, once the mandate is 30 minutes old.
        clock.0.store(start + HOUR / 2, Relaxed);
        assert_eq!(validations(&relay, 2).await[1], start + HOUR / 2);
        assert_eq!(sessions(), 1);
        // In the session opened after a long silence.
        clock.0.store(start + DAY - HOUR, Relaxed);
        assert_eq!(validations(&relay, 3).await[2], start + DAY - HOUR);
        assert_eq!(sessions(), 2);
        clock.0.store(due, Relaxed);
    };
    let (stopped, ()) = tokio::time::timeout(Duration::from_secs(60), async {
        tokio::join!(resident, client)
    })
    .await
    .unwrap();
    assert_eq!(stopped, Ok(()));
    // The renewed mandate let the planner reserve the departure. The rights,
    // which nothing validated again, still refused it.
    let [(occurrence, outcome)] = settled.as_slice() else {
        panic!("{settled:?}");
    };
    assert_eq!(occurrence.due_at_ms, due);
    let expired = macro_engine::schedule::Outcome::Failed {
        code: "rights_expired".into(),
    };
    assert_eq!(*outcome, expired);
    assert_eq!(site.count("SELECT count(*) FROM server_runs").await, 0);
    let rights = "SELECT rights_validated_at_ms FROM server_space";
    assert!(site.count(rights).await <= start);
    let mandates = "SELECT count(*) FROM server_mandates WHERE revoked_at IS NULL";
    assert_eq!(site.count(mandates).await, 1);
}

#[tokio::test]
async fn a_stop_requested_before_the_start_sends_nothing() {
    let site = Site::new().await;
    let space = site.started().await;
    let (_stop, receiver) = watch::channel(true);
    let unexpected = |_| panic!("nothing may run after the stop");
    let run = space.run(receiver, unexpected, |_| panic!("no pass after the stop"));
    assert_eq!(run.await, Ok(()));
    assert!(site.desktop.relay.generations.lock().unwrap().is_empty());
}

#[tokio::test]
async fn the_policy_is_checked_before_the_keys() {
    let site = Site::new().await;
    let refusal = async |policy: PolicyGate| {
        let import = |_: &[u8; 32]| panic!("the policy must refuse before the keys are read");
        let refused = site.reopen(policy, site.host(), import).await;
        refused.err().unwrap().code().to_owned()
    };
    for (from, to, code) in [
        ("\"owner\"", "\"guest\"", "capability_unavailable"),
        ("account-alice", "account-bruno", "SPACE_IDENTITY_MISMATCH"),
        ("relay.example", "other.example", "SPACE_IDENTITY_MISMATCH"),
    ] {
        let policy = site.policy();
        let contents = std::fs::read_to_string(site.policy_file()).unwrap();
        assert!(contents.contains(from));
        std::fs::write(site.policy_file(), contents.replace(from, to)).unwrap();
        assert_eq!(refusal(policy).await, code, "{to}");
    }
    for reason in ["suspended", "retired", "associationRequired"] {
        let policy = site.policy();
        let contents = std::fs::read(site.policy_file()).unwrap();
        let mut contents: Value = serde_json::from_slice(&contents).unwrap();
        contents["admission"] = "closed".into();
        contents["reason"] = reason.into();
        std::fs::write(site.policy_file(), contents.to_string()).unwrap();
        assert_eq!(refusal(policy).await, "SPACE_ADMISSION_CLOSED", "{reason}");
    }
    let policy = site.policy();
    std::fs::remove_file(site.policy_file()).unwrap();
    assert_eq!(refusal(policy).await, "SPACE_ADMISSION_CLOSED");

    // A restored space waits for its decision, whatever the policy says.
    let policy = site.policy();
    sqlx::query("UPDATE server_space SET hold = 'restore'")
        .execute(site.store.pool())
        .await
        .unwrap();
    assert_eq!(refusal(policy).await, "SPACE_ADMISSION_CLOSED");
}

#[tokio::test]
async fn the_public_entry_point_only_trusts_the_policy_of_the_host() {
    let site = Site::new().await;
    // Valid content, but written by the space itself instead of `root`.
    drop(site.policy());
    let import = |_: &[u8; 32]| -> Check<hpke::Suite> { panic!("the policy must refuse first") };
    let relay = site.desktop.relay.clone();
    let (store, clock) = (site.store.clone(), site.clock.clone());
    let refused = PersonalSpace::reopen(store, site.host(), relay, clock, import).await;
    assert_eq!(refused.err().unwrap().code(), "SPACE_ADMISSION_CLOSED");
}

#[tokio::test]
async fn another_association_key_or_setting_interrupts_nothing() {
    let site = Site::new().await;
    // Reconciled by the engine as soon as a start is accepted.
    sqlx::query(
        "INSERT INTO server_operations (operation_id, actor_id, kind, target_id, params_sha256,
             state, created_at_ms)
         VALUES ('operation-pending', 'actor-demo', 'run.launch', 'deployment-demo', ?,
             'accepted', 1)",
    )
    .bind(sha256_hex(b"request"))
    .execute(site.store.pool())
    .await
    .unwrap();
    let mut instance = site.host();
    instance.owner.instance_id = "instance-other-01".into();
    let mut relay = site.host();
    relay.owner.origin = RelayOrigin::parse("https://other.example").unwrap();
    let mut machine = site.host();
    machine.owner.machine_id = "machine-other".into();
    let mut key = site.host();
    key.owner.public_key = encode_key(&[9; 32]);
    let mut label = site.host();
    label.server_label = String::new();
    for (host, code) in [
        (instance, "SPACE_STORAGE_INVALID"),
        (relay, "SPACE_STORAGE_INVALID"),
        (label, "validation_failed"),
        (machine, "identity_mismatch"),
        (key, "identity_mismatch"),
    ] {
        let refused = site.reopen(site.policy(), host, hpke::Suite::import).await;
        assert_eq!(refused.err().unwrap().code(), code);
    }
    let other = |_: &[u8; 32]| hpke::Suite::generate();
    let refused = site.reopen(site.policy(), site.host(), other).await;
    assert_eq!(refused.err().unwrap().code(), "VAULT_UNAVAILABLE");
    sqlx::query("UPDATE app_settings SET value_json = '{}' WHERE key LIKE 'macro-server:%'")
        .execute(site.store.pool())
        .await
        .unwrap();
    let refused = site
        .reopen(site.policy(), site.host(), hpke::Suite::import)
        .await;
    assert_eq!(refused.err().unwrap().code(), "validation_failed");
    let pending = "SELECT count(*) FROM server_operations WHERE state = 'accepted'";
    assert_eq!(site.count(pending).await, 1);
    assert!(site.desktop.relay.generations.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_policy_replaced_before_start_sends_nothing() {
    let site = Site::new().await;
    let space = site.started().await;
    let mut policy: Value =
        serde_json::from_slice(&std::fs::read(site.policy_file()).unwrap()).unwrap();
    policy["revision"] = 3.into();
    std::fs::write(site.policy_file(), policy.to_string()).unwrap();
    let (_stop, receiver) = watch::channel(false);
    let result = space
        .run(
            receiver,
            |_| panic!("unexpected delivery"),
            |_| panic!("unexpected tick"),
        )
        .await;
    assert_eq!(result, Err(Code("forbidden")));
    assert!(site.desktop.relay.generations.lock().unwrap().is_empty());
}

#[tokio::test]
async fn retirement_interrupts_a_long_poll_without_waiting_for_connect() {
    let mut site = Site::new().await;
    let waiting = Arc::new(tokio::sync::Notify::new());
    site.desktop.relay.waiting = Some(waiting.clone());
    let space = site.started().await;
    let (_stop, receiver) = watch::channel(false);
    let resident = space.run(receiver, |_| {}, |_| {});
    let retire = async {
        waiting.notified().await;
        let mut policy: Value =
            serde_json::from_slice(&std::fs::read(site.policy_file()).unwrap()).unwrap();
        policy["admission"] = "closed".into();
        policy["reason"] = "retired".into();
        policy["revision"] = 3.into();
        std::fs::write(site.policy_file(), policy.to_string()).unwrap();
    };
    let (result, ()) = tokio::time::timeout(Duration::from_secs(10), async {
        tokio::join!(resident, retire)
    })
    .await
    .unwrap();
    assert_eq!(result, Err(Code("forbidden")));
    assert_eq!(site.desktop.relay.generations.lock().unwrap().len(), 1);
    assert_eq!(site.count("SELECT count(*) FROM server_runs").await, 0);
}

#[tokio::test]
async fn suspension_keeps_controls_open_but_a_different_account_ends_the_session() {
    let mut site = Site::new().await;
    let space = site.started().await;
    let path = site.policy_file();
    let mut policy: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let (_stop, receiver) = watch::channel(false);
    let resident = space.run(receiver, |_| {}, |_| {});
    let desktop = &mut site.desktop;
    let client = async {
        let activated = desktop.publish().await;
        policy["admission"] = "closed".into();
        policy["reason"] = "suspended".into();
        policy["revision"] = 3.into();
        std::fs::write(&path, policy.to_string()).unwrap();
        let inventory = desktop.call("inventory.read", json!({})).await.unwrap();
        assert_eq!(inventory["server_label"], LABEL);
        let deployment = &activated["deployment"];
        let launch = json!({
            "operation_id": "operation-suspended",
            "deployment_id": deployment["deployment_id"],
            "expected_revision": deployment["revision"],
        });
        let result = desktop.call("run.launch", launch).await;
        assert!(result.is_err(), "{result:?}");
        policy["account"]["accountId"] = "account-bruno".into();
        std::fs::write(&path, policy.to_string()).unwrap();
    };
    let (result, ()) = tokio::time::timeout(Duration::from_secs(30), async {
        tokio::join!(resident, client)
    })
    .await
    .unwrap();
    assert_eq!(result, Err(Code("forbidden")));
    assert_eq!(site.count("SELECT count(*) FROM server_runs").await, 0);
}

#[tokio::test]
async fn the_owner_manages_an_mcp_connection_with_sealed_requests() {
    const SECRETS: [&str; 2] = ["synthetic-secret-first", "synthetic-secret-renewed"];
    let mut site = Site::new().await;
    let declaration = json!({
        "origin": "library-demo/report", "server": "orders", "secret_name": "ORDERS_TOKEN",
        "delivery": { "kind": "header", "name": "X-Api-Key" },
        "destination": "https://mcp.example.test/mcp", "protocol": "auto",
        "read_tools": ["read-orders"],
    });
    let change = |id: &str, generation: i64, other: Value| {
        let mut body = json!({
            "operation_id": id, "connection_id": "conn_orders",
            "expected_generation": generation,
        });
        let fields = other.as_object().unwrap().clone();
        body.as_object_mut().unwrap().extend(fields);
        body
    };
    let add = change(
        "operation-add",
        0,
        json!({ "declaration": declaration, "secret": SECRETS[0] }),
    );
    let renew = change("operation-renew", 1, json!({ "secret": SECRETS[1] }));
    let late = change("operation-late", 1, json!({}));
    let revoke = change("operation-revoke", 2, json!({}));

    for restarted in [false, true] {
        let space = site.started().await;
        assert!(space.capabilities().contains(&Capability::Connections));
        let (stop, stopped) = watch::channel(false);
        let running = space.run(stopped, |_| {}, |_| {});
        let desktop = &mut site.desktop;
        let calls = async {
            // After the restart, each repetition gives its first receipt.
            let added = desktop.call("connections.add", add.clone()).await.unwrap();
            assert_eq!(added["generation"], 1);
            let renewed = desktop.call("connections.renew", renew.clone()).await;
            assert_eq!(renewed.unwrap()["generation"], 2);
            let refused = desktop.call("connections.revoke", late.clone()).await;
            assert_eq!(refused.unwrap_err(), "stale_revision");
            let revoked = desktop.call("connections.revoke", revoke.clone()).await;
            assert_eq!(revoked.unwrap()["generation"], 3);
            let state = desktop.call("connections.read", json!({})).await.unwrap();
            let expected = json!({ "connections": [{
            "connection_id": "conn_orders", "generation": 3, "state": "revoked",
            "declaration": declaration,
        }] });
            assert_eq!(state, expected, "restarted: {restarted}");
            let moved = json!({
                "declaration": { "origin": "library-demo/report", "server": "orders",
                    "secret_name": "ORDERS_TOKEN", "delivery": { "kind": "bearer" },
                    "destination": "https://other.example.test/mcp", "protocol": "auto",
                    "read_tools": [] },
                "secret": SECRETS[0],
            });
            let moved = desktop.call("connections.add", change("operation-moved", 3, moved));
            assert_eq!(moved.await.unwrap_err(), "validation_failed");
            stop.send(true).unwrap();
        };
        let (done, ()) = tokio::join!(running, calls);
        done.unwrap();
        site = site.restart().await;
    }
}

/// From the connection made on a device to the plan of a version that uses it, with
/// the capabilities of an installed space and without restarting it.
#[tokio::test]
async fn a_connected_service_is_ready_for_a_version_that_reads_and_writes() {
    const SERVICE: &str = "https://mcp.example.test/mcp";
    let site_settings =
        br#"{"schemaVersion":1,"startMessageRequired":false,"hiddenAgentIds":[],"workingFolderMode":"perExecution"}"#;
    let mut site = Site::new().await;
    let space = site.started().await;
    let (stop, stopped) = watch::channel(false);
    let running = space.run(stopped, |_| {}, |_| {});
    let desktop = &mut site.desktop;
    let calls = async {
        let announced = desktop.call("capabilities.read", json!({})).await.unwrap();
        let states: Vec<_> = announced["agent_capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .map(|it| {
                (
                    it["capability"].as_str().unwrap(),
                    it["state"].as_str().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            states,
            [
                ("models", "available"),
                ("remote_mcp", "available"),
                ("private_files", "available"),
                ("custom_scripts", "approval_required"),
                ("local_network", "approval_required"),
                ("browser_automation", "unavailable"),
            ]
        );
        let configuration = json!({ "start_message": null, "inputs": [], "connections": [
            { "component": "mcpServers/orders", "connection_id": "conn_orders" }] });
        let archive = || report::recorded(json!({}), SERVICE);
        let unknown = json!({ "start_message": null, "inputs": [], "connections": [] });
        let prepared = desktop.prepare("operation-early", archive(), site_settings, unknown);
        let prepared = prepared.await;
        assert_eq!(
            prepared["blockers"][0]["code"], "connection_missing",
            "{prepared}"
        );

        let add = json!({
            "operation_id": "operation-add", "connection_id": "conn_orders",
            "expected_generation": 0, "secret": "synthetic-secret",
            "declaration": {
                "origin": "library-demo/report", "server": "orders",
                "secret_name": "ORDERS_TOKEN", "delivery": { "kind": "bearer" },
                "destination": SERVICE, "protocol": "auto", "read_tools": ["read-orders"],
            },
        });
        desktop.call("connections.add", add).await.unwrap();
        let prepared = desktop.prepare("operation-begin", archive(), site_settings, configuration);
        let prepared = prepared.await;
        assert_eq!(prepared["outcome"], "ready", "{prepared}");
        let shown: Vec<_> = prepared["plan"]["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|it| {
                (
                    it["capability"].as_str().unwrap(),
                    it["access"].as_str().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            shown,
            [
                ("models", "call"),
                ("private_files", "read"),
                ("private_files", "write"),
                ("remote_mcp", "call"),
            ]
        );
        let ready = prepared;

        // Desktop must see which exact command needs approval.
        let archive = report::archive_with(json!({}), |project| {
            project["flow"].as_object_mut().unwrap().remove("input");
            project["agents"]["analyst"]["permissions"] = json!({ "preset": "read-only",
                "rules": [{ "action": "shell", "match": "true", "effect": "allow" }] });
        });
        let none = json!({ "start_message": null, "inputs": [], "connections": [] });
        let prepared = desktop.prepare("operation-script", archive, site_settings, none);
        let prepared = prepared.await;
        assert_eq!(prepared["outcome"], "ready", "{prepared}");
        assert!(prepared["plan"]["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|grant| grant["capability"] == "custom_scripts"
                && grant["subject_sha256"] == sha256_hex(b"true")
                && grant["approval_id"].is_string()));
        desktop.confirm(&ready).await;
        stop.send(true).unwrap();
    };
    let (done, ()) = tokio::join!(running, calls);
    done.unwrap();
}

#[tokio::test]
async fn an_idle_space_discards_expired_uploads_but_keeps_the_receipt() {
    let mut site = Site::new().await;
    let mut space = site.started().await;
    space.sweep_interval = Duration::from_millis(100);
    let (stop, receiver) = watch::channel(false);
    let resident = space.run(receiver, |_| {}, |_| {});
    let staging = site
        .store
        .space()
        .context()
        .root()
        .join("staging/publications");
    let desktop = &mut site.desktop;
    let client = async {
        let configuration = json!({ "start_message": null, "connections": [],
            "inputs": [{ "key": "orders", "type": "number", "value": "3" }] });
        let prepared = desktop
            .prepare(
                "operation-begin",
                report::archive_for(json!({})),
                SETTINGS,
                configuration,
            )
            .await;
        let id = text(&prepared["plan"]["publication_id"]);
        let upload = staging.join(id);
        assert!(upload.is_dir());
        site.clock
            .0
            .fetch_add(crate::deployment::TRANSFER_MS + 1, Relaxed);
        while upload.exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let read = json!({ "operation_id": "operation-begin", "operation": "publication.begin" });
        let read = desktop.call("operation.read", read).await.unwrap();
        assert_eq!(read["receipt"]["result"]["publication_id"], id);
        stop.send(true).unwrap();
    };
    let (result, ()) = tokio::time::timeout(Duration::from_secs(20), async {
        tokio::join!(resident, client)
    })
    .await
    .unwrap();
    assert_eq!(result, Ok(()));
}

/// Provider that receives a call and never answers it.
async fn silent_provider() -> (String, tokio::net::TcpListener) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    (
        format!("http://{}/v1", listener.local_addr().unwrap()),
        listener,
    )
}

const CLOSED: &str = "SELECT hold = 'association' AND rights_validated_at_ms IS NULL
        AND NOT EXISTS (SELECT 1 FROM server_deployments WHERE mandate = 'active')
        AND NOT EXISTS (SELECT 1 FROM server_mandates WHERE revoked_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM server_connections WHERE state <> 'revoked')
    FROM server_space";
const OPEN: &str = "SELECT hold = 'none' AND (SELECT count(*) = 1 FROM server_deployments
        WHERE mandate = 'active') FROM server_space";

/// The whole cycle, with a run in progress and a publication being received.
#[tokio::test]
async fn only_a_confirmed_revocation_closes_the_space_then_stops_its_work_and_confirms() {
    // The run reads a file of its archive.
    crate::connect::initialize_test_file_helper();
    let (local, model) = silent_provider().await;
    let mut site = Site::with_model(false).await;
    let space = site.started().await;
    let (_stop, receiver) = watch::channel(false);
    let withdrawal = site.desktop.relay.withdrawal.clone();
    let refusals = std::cell::Cell::new(0);
    let outcomes = std::cell::RefCell::new(Vec::new());
    let store = site.store.clone();
    let resident = space.run(
        receiver,
        |outcome| match outcome {
            Err(Code("unauthorized")) => refusals.set(refusals.get() + 1),
            Ok(Step::Idle | Step::Answered) => {}
            other => {
                outcomes.borrow_mut().push(other);
                let asked = withdrawal.lock().unwrap().asked.clone();
                // Never confirmed before the closure and the end of the work.
                assert_eq!(asked.contains(&true), other == Ok(Step::Acknowledged));
            }
        },
        |_| {},
    );
    let desktop = &mut site.desktop;
    let client = async {
        let setup = json!({
            "operation_id": "operation-first", "expected_generation": 0, "default_model": MODEL,
            "providers": [{
                "provider_id": "provider-demo", "connection_id": "conn_demo",
                "protocol": "chat-completions", "destination": local,
                "models": [{ "name": MODEL, "model_id": "model", "efforts": [] }],
                "key": { "expected_generation": 0, "value": "fixture-demo" }
            }]
        });
        desktop.call("providers.configure", setup).await.unwrap();
        let configuration = json!({ "start_message": null, "connections": [],
            "inputs": [{ "key": "orders", "type": "number", "value": "3" }] });
        let archive = report::archive_for(json!({}));
        let prepared = desktop.prepare("operation-begin", archive, SETTINGS, configuration);
        let prepared = prepared.await;
        let plan = &prepared["plan"];
        let approvals: Vec<_> = plan["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|grant| grant["approval_id"].as_str())
            .collect();
        assert_eq!(approvals.len(), 1);
        let confirm = json!({
            "operation_id": "operation-confirm", "publication_id": plan["publication_id"],
            "plan_id": plan["plan_id"], "plan_sha256": prepared["plan_sha256"],
            "deployment_id": plan["deployment"]["deployment_id"],
            "expected_revision": null, "approvals": approvals, "confirmation": "activate_deployment",
        });
        let confirmed = desktop.call("publication.confirm", confirm).await.unwrap();
        let deployment = &confirmed["receipt"]["result"]["deployment"];
        let launch = json!({ "operation_id": "operation-launch",
            "deployment_id": deployment["deployment_id"], "expected_revision": deployment["revision"] });
        let launched = desktop.call("run.launch", launch).await.unwrap();
        assert_eq!(launched["receipt"]["state"], "applied", "{launched}");
        let _call = model.accept().await.unwrap();
        // The detail of a run in progress travels sealed like the inventory.
        let run = &launched["receipt"]["result"]["run_id"];
        let whole = json!({ "run_id": run, "thread_id": null, "cursor": null });
        let detail = desktop.call("run.read", whole).await.unwrap();
        assert_eq!(
            (&detail["run_id"], &detail["status"]),
            (run, &json!("active"))
        );
        assert_eq!(
            (&detail["parts"], &detail["next"]),
            (&json!([]), &Value::Null)
        );
        // Another version is being received.
        let part = json!({ "bytes": 10, "sha256": sha256_hex(b"unfinished") });
        let begin = json!({
            "operation_id": "operation-unfinished", "target": { "kind": "new" },
            "source": { "library_id": "library-demo", "system_id": "other", "version": 1 },
            "archive": part, "settings": part,
        });
        desktop.call("publication.begin", begin).await.unwrap();

        // Refused sessions of an active instance, then an outage: nothing closes.
        {
            let mut state = desktop.relay.withdrawal.lock().unwrap();
            state.refused = true;
            state.failures = [503, 404].into();
        }
        while refusals.get() < 3 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let open: bool = sqlx::query_scalar(OPEN)
            .fetch_one(store.pool())
            .await
            .unwrap();
        assert!(open && outcomes.borrow().is_empty());
        assert_eq!(desktop.relay.withdrawal.lock().unwrap().asked, [false]);
        // The relay returns, and later revokes the instance.
        desktop.relay.withdrawal.lock().unwrap().refused = false;
        desktop.call("inventory.read", json!({})).await.unwrap();
        let mut state = desktop.relay.withdrawal.lock().unwrap();
        (state.refused, state.revoked) = (true, true);
        (state.asked.clear(), _call)
    };
    let (result, _) = tokio::time::timeout(Duration::from_secs(30), async {
        tokio::join!(resident, client)
    })
    .await
    .unwrap();
    assert_eq!(result, Err(INSTANCE_REVOKED));
    assert_eq!(
        *outcomes.borrow(),
        [Ok(Step::Withdrawn), Ok(Step::Acknowledged)]
    );
    assert_eq!(site.count(CLOSED).await, 1);
    let ended = "SELECT count(*) = 1 AND count(ended_at_ms) = 1 FROM server_runs";
    assert_eq!(site.count(ended).await, 1);
    let received = site
        .store
        .space()
        .context()
        .root()
        .join("staging/publications");
    let left = std::fs::read_dir(received).unwrap();
    assert!(left.flatten().all(|entry| entry.file_name() == ".lock"));

    // A new process finds the same closure, and no departure passes.
    drop(store);
    let site = site.restart().await;
    assert_eq!(site.count(CLOSED).await, 1);
    let refused = site.reopen(site.policy(), site.host(), hpke::Suite::import);
    assert_eq!(
        refused.await.err().unwrap().code(),
        "SPACE_ADMISSION_CLOSED"
    );
    let known = crate::connections::ConnectionRef {
        id: "conn_demo".into(),
        class: crate::connections::ConnectionClass::Model,
        binding_sha256: "a".repeat(64),
        generation: 1,
    };
    let secret = site.store.read_secret(&known);
    assert_eq!(
        secret.await.err().unwrap().code(),
        "CONNECTION_REAUTH_REQUIRED"
    );
}

#[tokio::test]
async fn a_revocation_known_at_the_start_opens_no_planner() {
    let site = Site::new().await;
    let space = site.started().await;
    {
        let mut state = site.desktop.relay.withdrawal.lock().unwrap();
        (state.refused, state.revoked) = (true, true);
    }
    let (_stop, receiver) = watch::channel(false);
    let mut steps = Vec::new();
    let resident = space.run(
        receiver,
        |outcome| steps.push(outcome),
        |_| panic!("no departure of a withdrawn space"),
    );
    let result = tokio::time::timeout(Duration::from_secs(30), resident).await;
    assert_eq!(result.unwrap(), Err(INSTANCE_REVOKED));
    assert_eq!(steps, [Ok(Step::Withdrawn), Ok(Step::Acknowledged)]);
    assert_eq!(site.count(CLOSED).await, 1);
}

/// An unexplained refusal neither starts the planner nor ends the service.
#[tokio::test]
async fn a_refusal_at_the_start_is_tried_again_until_the_relay_accepts() {
    let site = Site::new().await;
    let space = site.started().await;
    let withdrawal = site.desktop.relay.withdrawal.clone();
    withdrawal.lock().unwrap().refused = true;
    let (stop, receiver) = watch::channel(false);
    let mut steps = Vec::new();
    let resident = space.run(
        receiver,
        |outcome| {
            steps.push(outcome);
            withdrawal.lock().unwrap().refused = false;
            if outcome == Ok(Step::Idle) {
                stop.send_replace(true);
            }
        },
        |_| {},
    );
    let result = tokio::time::timeout(Duration::from_secs(30), resident).await;
    assert_eq!(result.unwrap(), Ok(()));
    assert_eq!(steps[0], Err(Code("unauthorized")));
    assert_eq!(steps[1], Ok(Step::Idle));
    assert_eq!(
        site.count("SELECT hold = 'none' FROM server_space").await,
        1
    );
}

#[tokio::test]
async fn an_outage_after_a_session_refusal_does_not_start_the_planner() {
    let site = Site::new().await;
    let space = site.started().await;
    let withdrawal = site.desktop.relay.withdrawal.clone();
    withdrawal.lock().unwrap().refused = true;
    let (stop, receiver) = watch::channel(false);
    let mut outages = 0;
    let resident = space.run(
        receiver,
        |outcome| match outcome {
            Err(Code("unauthorized")) => withdrawal.lock().unwrap().offline = true,
            Err(Code("unavailable")) => {
                outages += 1;
                if outages == 2 {
                    stop.send_replace(true);
                }
            }
            _ => panic!("unexpected initial session outcome"),
        },
        |_| panic!("the planner started before the refusal was resolved"),
    );
    let result = tokio::time::timeout(Duration::from_secs(30), resident).await;
    assert_eq!(result.unwrap(), Ok(()));
    assert_eq!(outages, 2);
}
