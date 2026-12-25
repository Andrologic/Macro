//! Producer against a relay, a store and a sealing suite held in memory.
//!
//! These doubles prove the order of the checks and the recovery of receipts.
//! They prove neither HPKE, nor a network, nor a real relay. The `store` module
//! runs the same producer over the database of a synthetic space.
use crate::{
    connect::{
        canonical::*,
        identity::{Binding, Usage},
        mandate::Mandate,
        message::Message,
        operation::{Capability, Operation, Permission},
        producer::*,
        receipt::Receipt,
        rights::Scope,
        rights::{Device, Rights},
        sealed::{SealedSuite, SUITE},
        session::*,
        transport::*,
        Check, Code,
    },
    examples::{
        code, connections, control, device, from, inventory, launch, lifecycle, providers,
        schedule, valid,
    },
    session::{challenge, now, relay},
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    future::Future,
    pin::{pin, Pin},
    sync::{
        atomic::{AtomicI64, Ordering},
        Arc, Mutex,
    },
    task::{Context, Poll, Waker},
};

#[cfg(target_os = "linux")]
#[path = "store.rs"]
mod store;

/// The doubles never wait, so one poll is enough.
fn run<T>(future: impl Future<Output = T>) -> T {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("a test double must not wait"),
    }
}

/// **Not encryption.** Records the keys and the associated data in clear, to
/// check that the producer passes the right ones.
struct ClearSuite(String);

fn clear_seal(sender: &str, recipient: &str, aad: &[u8], message: &[u8]) -> Vec<u8> {
    json!({ "from": sender, "to": recipient, "aad": sha256_hex(aad), "message": message })
        .to_string()
        .into_bytes()
}

fn clear_open(sender: &str, recipient: &str, aad: &[u8], ciphertext: &[u8]) -> Check<Vec<u8>> {
    let value: Value = serde_json::from_slice(ciphertext).map_err(|_| Code("integrity_failed"))?;
    let valid =
        value["from"] == sender && value["to"] == recipient && value["aad"] == sha256_hex(aad);
    valid
        .then(|| from(&value["message"]))
        .ok_or(Code("integrity_failed"))
}

impl SealedSuite for ClearSuite {
    fn public_key(&self) -> &str {
        &self.0
    }
    fn seal(&self, recipient: &str, aad: &[u8], message: &[u8]) -> Check<(String, Vec<u8>)> {
        Ok((
            encode_key(&[6; 32]),
            clear_seal(&self.0, recipient, aad, message),
        ))
    }
    fn open(&self, sender: &str, _: &str, aad: &[u8], ciphertext: &[u8]) -> Check<Vec<u8>> {
        clear_open(sender, &self.0, aad, ciphertext)
    }
}

#[derive(Clone)]
struct TestClock(Arc<AtomicI64>);

impl Clock for TestClock {
    fn now(&self) -> i64 {
        self.0.load(Ordering::Relaxed)
    }
}

#[derive(Default)]
struct StoreState {
    devices: BTreeMap<Device, DeviceRecord>,
    receipts: BTreeMap<String, Receipt>,
    unpublished: Vec<Rights>,
    sequence: i64,
    revoked: Vec<String>,
    renewed: Vec<Mandate>,
    mandate: Option<(Mandate, i64)>,
    active: Vec<Mandate>,
    floor: i64,
    commits: usize,
    /// Commit, then lose the confirmation.
    lose_commit: bool,
    /// Change the actor's rights between the authorization and the commit.
    race: bool,
}

#[derive(Clone, Default)]
struct MemoryStore(Arc<Mutex<StoreState>>);

impl InstanceStore for MemoryStore {
    async fn device(&self, device: &Device) -> Result<Option<DeviceRecord>, StoreError> {
        Ok(self.0.lock().unwrap().devices.get(device).cloned())
    }
    async fn receipt(&self, operation_id: &str) -> Result<Option<Receipt>, StoreError> {
        Ok(self.0.lock().unwrap().receipts.get(operation_id).cloned())
    }
    async fn commit_rights(&self, commit: RightsCommit) -> Result<Committed, StoreError> {
        let mut state = self.0.lock().unwrap();
        if state.race {
            state
                .devices
                .get_mut(&commit.actor)
                .unwrap()
                .rights
                .generation += 1;
        }
        if let Some(receipt) = state.receipts.get(&commit.receipt.operation_id) {
            return Ok(Committed::Existing(Box::new(receipt.clone())));
        }
        let target = device(&json!(commit.target.rights));
        let generation = |device: &Device| {
            let record = state.devices.get(device);
            record.map_or(0, |record| record.rights.generation)
        };
        if generation(&commit.actor) != commit.actor_generation
            || generation(&target) != commit.expected_generation
        {
            return Ok(Committed::Stale);
        }
        state.unpublished.push(commit.target.rights.clone());
        state.devices.insert(target, commit.target);
        let id = commit.receipt.operation_id.clone();
        state.receipts.insert(id, commit.receipt);
        state.commits += 1;
        if std::mem::take(&mut state.lose_commit) {
            return Err(StoreError);
        }
        Ok(Committed::Applied)
    }
    async fn unpublished_rights(&self) -> Result<Vec<Rights>, StoreError> {
        Ok(self.0.lock().unwrap().unpublished.clone())
    }
    async fn rights_published(&self, rights: &Rights) -> Result<(), StoreError> {
        let mut state = self.0.lock().unwrap();
        state.unpublished.retain(|pending| pending != rights);
        Ok(())
    }
    async fn mandate(&self, deployment: &str) -> Result<Option<(Mandate, i64)>, StoreError> {
        Ok(self
            .0
            .lock()
            .unwrap()
            .mandate
            .clone()
            .filter(|(m, _)| m.deployment_id == deployment))
    }
    async fn active_mandates(&self) -> Result<Vec<Mandate>, StoreError> {
        Ok(self.0.lock().unwrap().active.clone())
    }
    async fn clock_floor(&self) -> Result<i64, StoreError> {
        Ok(self.0.lock().unwrap().floor)
    }
    async fn revocation_sequence(&self) -> Result<i64, StoreError> {
        Ok(self.0.lock().unwrap().sequence)
    }
    async fn apply_revocations(
        &self,
        after: i64,
        revocations: Vec<Revocation>,
    ) -> Result<(), StoreError> {
        let mut state = self.0.lock().unwrap();
        if state.sequence != after {
            return Err(StoreError);
        }
        for revocation in revocations {
            state.sequence = revocation.sequence;
            state.revoked.push(revocation.mandate_id);
        }
        Ok(())
    }
    async fn mandate_revoked(&self, id: &str) -> Result<bool, StoreError> {
        Ok(self.0.lock().unwrap().revoked.iter().any(|item| item == id))
    }
    async fn renew_mandate(&self, _: &Mandate, renewed: &Mandate) -> Result<(), StoreError> {
        self.0.lock().unwrap().renewed.push(renewed.clone());
        Ok(())
    }
}

struct RelayState {
    contracts: Value,
    instance_key: String,
    calls: Vec<String>,
    deliveries: VecDeque<Value>,
    answers: Vec<Value>,
    messages: VecDeque<Value>,
    received: Vec<Message>,
    execute_before: i64,
    authorize_status: u16,
    result_status: u16,
    grant_instance: String,
    expire_session: bool,
    /// Time that passes while the relay handles a message.
    latency: i64,
    /// Deliveries for which an authorization was asked.
    authorized: Vec<String>,
    /// What happens in the space while the relay answers the next authorization.
    meanwhile: Option<Pin<Box<dyn Future<Output = ()> + Send>>>,
}

#[derive(Clone)]
struct MemoryRelay(Arc<Mutex<RelayState>>, TestClock);

impl MemoryRelay {
    fn challenge(&self) -> Challenge {
        let now = self.1.now();
        Challenge {
            issued_at: timestamp(now).unwrap(),
            expires_at: timestamp(now + 60_000).unwrap(),
            ..challenge()
        }
    }
}

impl RelayTransport for MemoryRelay {
    async fn send(&self, request: RelayRequest<'_>) -> Result<RelayReply, TransportError> {
        if let Route::Authorize { delivery, .. } = request.route {
            let meanwhile = {
                let mut state = self.0.lock().unwrap();
                state.authorized.push(delivery.to_owned());
                state.meanwhile.take()
            };
            if let Some(meanwhile) = meanwhile {
                meanwhile.await;
            }
        }
        let mut state = self.0.lock().unwrap();
        let path = request.route.path().unwrap();
        assert_eq!(request.origin, &relay());
        assert_eq!(
            request.route.access() == Access::Session,
            request.session.is_some()
        );
        state
            .calls
            .push(path.rsplit('/').next().unwrap().to_owned());
        let body: Value = serde_json::from_slice(request.body).unwrap_or_default();
        let ok = |value: Value| (200, value);
        if request.session.is_some() && std::mem::take(&mut state.expire_session) {
            return Ok(reply(401, Value::Null));
        }
        let (status, value) = match request.route {
            Route::Support => ok(json!({ "contracts": state.contracts })),
            Route::SessionChallenge { .. } => ok(json!(self.challenge())),
            Route::SessionOpen { .. } => {
                let subject: SessionSubject = from(&body["subject"]);
                let statement = Statement::Session(subject.clone());
                let bytes = statement.bytes(&relay(), &self.challenge()).unwrap();
                verify(
                    &state.instance_key,
                    &bytes,
                    body["signature"].as_str().unwrap(),
                )
                .unwrap();
                ok(json!({
                    "contract": "macro-server-1",
                    "account_id": subject.account_id,
                    "instance_id": state.grant_instance,
                    "producer_generation": subject.producer_generation,
                    "session_token": encode_key(&[7; 32]),
                    "issued_at": "2026-01-10T07:00:10Z",
                    "expires_at": "2026-01-10T08:00:10Z",
                }))
            }
            Route::Poll { .. } => match state.deliveries.pop_front() {
                Some(delivery) => ok(delivery),
                None => (204, Value::Null),
            },
            Route::Authorize { .. } => (
                state.authorize_status,
                json!({
                    "contract": "macro-server-1",
                    "execute_before": timestamp(state.execute_before).unwrap(),
                }),
            ),
            Route::Result { .. } => {
                state.answers.push(body);
                (state.result_status, Value::Null)
            }
            Route::Message { .. } => {
                let sent = Message::new(body).unwrap();
                self.1 .0.fetch_add(state.latency, Ordering::Relaxed);
                let Some(mut answer) = state.messages.pop_front() else {
                    return Err(TransportError::Interrupted);
                };
                answer["request_id"] = sent.value()["request_id"].clone();
                state.received.push(sent);
                ok(answer)
            }
            Route::RevocationChallenge { .. }
            | Route::Revocation { .. }
            | Route::Recovery { .. }
            | Route::ReplacementOffer { .. }
            | Route::Replacement { .. }
            | Route::OfferChallenge
            | Route::OfferRegister
            | Route::OfferPoll { .. }
            | Route::OfferDecision { .. }
            | Route::SpaceRights { .. } => (404, Value::Null),
        };
        Ok(reply(status, value))
    }
}

fn reply(status: u16, value: Value) -> RelayReply {
    let body = value.to_string().into_bytes();
    RelayReply { status, body }
}

struct Bench<
    S = MemoryStore,
    P = NoPublications,
    G = NoSchedules,
    L = NoLaunches,
    I = NoInventory,
    D = NoControls,
> {
    producer: Producer<MemoryRelay, S, ClearSuite, TestClock, P, G, L, I, D>,
    relay: MemoryRelay,
    store: S,
    clock: TestClock,
    binding: Binding,
    owner: Device,
}

fn device_key() -> String {
    encode_key(&[4; 32])
}

/// Association of the examples, with a new signing key and the first rights.
fn association() -> (Binding, SigningKey, DeviceRecord) {
    let association = valid("response-association-confirm").value()["result"]["receipt"].clone();
    let (signing_key, _) = SigningKey::generate().unwrap();
    let mut binding: Binding = from(&association["result"]["binding"]);
    binding.instance_signing_public_key = signing_key.public_key();
    let record = DeviceRecord {
        rights: from(&association["result"]["rights"]),
        encryption_key: Some(device_key()),
    };
    (binding, signing_key, record)
}

fn bench(enabled: &[Capability]) -> Bench {
    let (binding, signing_key, record) = association();
    let owner = device(&json!(record.rights));
    let store = MemoryStore::default();
    let mut state = store.0.lock().unwrap();
    state.devices.insert(owner.clone(), record);
    drop(state);
    bench_on(store, enabled, binding, signing_key, owner)
}

fn bench_on<S: InstanceStore + Clone>(
    store: S,
    enabled: &[Capability],
    binding: Binding,
    signing_key: SigningKey,
    owner: Device,
) -> Bench<S> {
    let clock = TestClock(Arc::new(AtomicI64::new(now())));
    let relay_double = MemoryRelay(
        Arc::new(Mutex::new(RelayState {
            contracts: json!(["macro-server-1"]),
            instance_key: signing_key.public_key(),
            calls: vec![],
            deliveries: VecDeque::new(),
            answers: vec![],
            messages: VecDeque::new(),
            received: vec![],
            execute_before: now() + 5_000,
            authorize_status: 200,
            result_status: 204,
            grant_instance: binding.instance_id.clone(),
            expire_session: false,
            latency: 0,
            authorized: vec![],
            meanwhile: None,
        })),
        clock.clone(),
    );
    let instance = Instance {
        origin: relay(),
        binding: binding.clone(),
        signing_key,
        suite: ClearSuite(binding.instance_encryption_public_key.clone()),
        producer_generation: "producer-0001".into(),
        enabled: enabled.iter().copied().collect(),
    };
    let producer =
        Producer::new(relay_double.clone(), store.clone(), clock.clone(), instance).unwrap();
    Bench {
        producer,
        relay: relay_double,
        store,
        clock,
        binding,
        owner,
    }
}

const ALL: [Capability; 13] = [
    Capability::Providers,
    Capability::Stop,
    Capability::Decisions,
    Capability::Inventory,
    Capability::Details,
    Capability::Launch,
    Capability::Connections,
    Capability::Schedules,
    Capability::Lifecycle,
    Capability::Rights,
    Capability::Publication,
    Capability::Mandates,
    Capability::Receipts,
];

impl<S, P, G, L, I, D> Bench<S, P, G, L, I, D> {
    /// Seal a request as the owner's device would, then queue it.
    fn deliver(&self, message: &Value, change: impl Fn(&mut Value)) {
        let mut envelope = json!({
            "contract": "macro-server-1", "type": "sealed", "direction": "request",
            "request_id": message["request_id"], "account_id": message["account_id"],
            "session_id": self.owner.session_id, "device_id": self.owner.device_id,
            "instance_id": message["instance_id"], "operation": message["operation"],
            "expires_at": "2026-01-10T07:01:00Z", "suite": SUITE,
            "sender_public_key": device_key(),
            "recipient_public_key": self.binding.instance_encryption_public_key,
        });
        let sealed = clear_seal(
            &device_key(),
            &self.binding.instance_encryption_public_key,
            &sealed_associated_data(&envelope).unwrap(),
            message.to_string().as_bytes(),
        );
        envelope["encapsulated_key"] = encode_key(&[6; 32]).into();
        envelope["ciphertext"] = encode_base64(&sealed).into();
        let mut delivery = json!({
            "contract": "macro-server-1", "delivery_id": "delivery-01",
            "actor": self.owner, "message": envelope,
        });
        change(&mut delivery);
        self.relay.0.lock().unwrap().deliveries.push_back(delivery);
    }

    /// Open the last answer as the owner's device would.
    fn opened(&self) -> Value {
        let answer = self.relay.0.lock().unwrap().answers.last().unwrap().clone();
        assert_eq!(answer["outcome"], "answered", "{answer}");
        let envelope = Message::new(answer["message"].clone()).unwrap();
        let value = envelope.value();
        let ciphertext = decode_base64(value["ciphertext"].as_str().unwrap()).unwrap();
        let sender = &self.binding.instance_encryption_public_key;
        let aad = sealed_associated_data(value).unwrap();
        let opened = clear_open(sender, &device_key(), &aad, &ciphertext).unwrap();
        Message::parse(&opened).unwrap().value().clone()
    }
}

impl Bench {
    fn step(&mut self) -> Check<Step> {
        run(self.producer.step())
    }

    fn ask(&mut self, message: &Value) -> Value {
        self.deliver(message, |_| {});
        assert_eq!(self.step().unwrap(), Step::Answered);
        self.opened()
    }

    fn commits(&self) -> usize {
        self.store.0.lock().unwrap().commits
    }
}

fn grant() -> Value {
    valid("request-rights-grant").value().clone()
}

fn capabilities_request() -> Value {
    valid("request-capabilities-without-publication")
        .value()
        .clone()
}

#[test]
fn nothing_is_announced_or_served_by_default() {
    let mut bench = bench(&[]);
    let announced = bench.ask(&capabilities_request());
    assert_eq!(announced["result"]["capabilities"], json!([]));
    for agent in announced["result"]["agent_capabilities"]
        .as_array()
        .unwrap()
    {
        assert_eq!(agent["state"], "unavailable");
    }
    let refused = bench.ask(&grant());
    assert_eq!(refused["code"], "capability_unavailable");
    assert_eq!(refused["capability"], "macro-server-rights-1");
    assert_eq!(bench.commits(), 0);
}

#[test]
fn a_function_without_an_implementation_is_never_announced() {
    let mut bench = bench(&ALL);
    let expected: BTreeSet<_> = [
        Capability::Rights,
        Capability::Receipts,
        Capability::Mandates,
    ]
    .into();
    assert_eq!(bench.producer.capabilities(), &expected);
    let refused = bench.ask(valid("request-publication-begin").value());
    assert_eq!(refused["code"], "capability_unavailable");
    assert_eq!(refused["capability"], "macro-server-publication-1");
}

/// Service that answers with the example, once the relay authorized it.
struct Scheduling(bool);

impl ScheduleService for Scheduling {
    fn serves(&self, _: &RelayOrigin, _: &Binding) -> bool {
        self.0
    }
    async fn handle(
        &self,
        request: &Message,
        _: Scope<'_>,
        authority: &impl DeliveryAuthority,
    ) -> Check<Message> {
        authority.authorize().await?;
        let example = match request.operation() {
            Operation::DeploymentSuspend => lifecycle("response-deployment-suspend"),
            Operation::DeploymentResume => lifecycle("response-deployment-resume"),
            Operation::ScheduleClear => lifecycle("response-schedule-clear"),
            _ => schedule("response-schedule-create-daily"),
        };
        Message::response(request, example.value()["result"].clone())
    }
}

/// Answer of a producer that has the service, and the deliveries it authorized.
fn ask_scheduling(
    enabled: &[Capability],
    usage: Usage,
    status: u16,
    request: &Value,
) -> (Value, Vec<String>) {
    let (mut binding, signing_key, record) = association();
    binding.usage = usage;
    let owner = device(&json!(record.rights));
    let store = MemoryStore::default();
    store
        .0
        .lock()
        .unwrap()
        .devices
        .insert(owner.clone(), record);
    let bench = bench_on(store, enabled, binding, signing_key, owner);
    bench.relay.0.lock().unwrap().authorize_status = status;
    bench.deliver(request, |_| {});
    let (relay, binding, owner) = (bench.relay, bench.binding, bench.owner);
    let mut producer = bench.producer.with_schedules(Scheduling(true)).unwrap();
    assert_eq!(run(producer.step()), Ok(Step::Answered));
    let bench = Bench {
        producer,
        relay,
        store: bench.store,
        clock: bench.clock,
        binding,
        owner,
    };
    let authorized = bench.relay.0.lock().unwrap().authorized.clone();
    (bench.opened(), authorized)
}

/// The service of the schedules also changes the suspension, under a function that
/// the host enables apart.
#[test]
fn the_lifecycle_is_announced_and_served_apart_from_the_schedules() {
    let ask = |enabled: &[Capability], usage, request: &Value| {
        let (announced, _) = ask_scheduling(enabled, usage, 200, &capabilities_request());
        let capabilities: Vec<Capability> = from(&announced["result"]["capabilities"]);
        (capabilities, ask_scheduling(enabled, usage, 200, request))
    };
    for name in ["deployment-suspend", "deployment-resume", "schedule-clear"] {
        let request = lifecycle(&format!("request-{name}"));
        let example = lifecycle(&format!("response-{name}"));
        let alone = [Capability::Lifecycle];
        let (announced, (answer, authorized)) = ask(&alone, Usage::Personal, request.value());
        assert_eq!(announced, alone);
        assert_eq!(answer["result"], example.value()["result"], "{name}");
        assert_eq!(authorized, ["delivery-01"]);
        for (enabled, usage) in [
            (&ALL[..], Usage::Invited),
            (&[Capability::Schedules][..], Usage::Personal),
        ] {
            let (announced, (answer, authorized)) = ask(enabled, usage, request.value());
            assert!(!announced.contains(&Capability::Lifecycle));
            assert_eq!(answer["code"], "capability_unavailable");
            assert_eq!(answer["capability"], "macro-server-lifecycle-1");
            assert!(authorized.is_empty());
        }
    }
}

#[test]
fn schedules_need_the_service_the_host_and_a_personal_space() {
    let request = schedule("request-schedule-create-daily");
    let ask = |enabled: &[Capability], usage| {
        let (announced, _) = ask_scheduling(enabled, usage, 200, &capabilities_request());
        let capabilities: Vec<Capability> = from(&announced["result"]["capabilities"]);
        let answer = ask_scheduling(enabled, usage, 200, request.value());
        (capabilities.contains(&Capability::Schedules), answer)
    };
    let (announced, (answer, authorized)) = ask(&ALL, Usage::Personal);
    assert!(announced);
    let example = schedule("response-schedule-create-daily");
    assert_eq!(answer["result"], example.value()["result"]);
    assert_eq!(authorized, ["delivery-01"]);

    for (enabled, usage) in [
        (&ALL[..], Usage::Invited),
        (&[Capability::Receipts][..], Usage::Personal),
        (&[][..], Usage::Personal),
    ] {
        let (announced, (answer, authorized)) = ask(enabled, usage);
        assert!(!announced);
        assert_eq!(answer["code"], "capability_unavailable");
        assert_eq!(answer["capability"], "macro-server-schedules-1");
        assert!(authorized.is_empty());
    }

    // Enabled without a service, then with the service of another association.
    let mut alone = bench(&ALL);
    let refused = alone.ask(request.value());
    assert_eq!(refused["capability"], "macro-server-schedules-1");
    let refused = bench(&ALL).producer.with_schedules(Scheduling(false));
    assert_eq!(code(refused), Some("identity_mismatch"));
    assert!(!NoSchedules.serves(&relay(), &alone.binding));

    let (refused, _) = ask_scheduling(&ALL, Usage::Personal, 403, request.value());
    assert_eq!(refused["code"], "forbidden");
}

/// Service that answers with the examples, once the relay authorized a launch.
struct Launching(bool);

impl LaunchService for Launching {
    fn serves(&self, _: &RelayOrigin, _: &Binding) -> bool {
        self.0
    }
    async fn handle(
        &self,
        request: &Message,
        _: Scope<'_>,
        authority: &impl DeliveryAuthority,
    ) -> Check<Message> {
        let example = if request.operation() == Operation::RunLaunch {
            authority.authorize().await?;
            launch("response-run-launch")
        } else {
            launch("response-operation-read-launch")
        };
        Message::response(request, example.value()["result"].clone())
    }
}

fn ask_launching(
    enabled: &[Capability],
    usage: Usage,
    status: u16,
    request: &Value,
) -> (Value, Vec<String>) {
    let (mut binding, signing_key, record) = association();
    binding.usage = usage;
    let owner = device(&json!(record.rights));
    let store = MemoryStore::default();
    let mut state = store.0.lock().unwrap();
    state.devices.insert(owner.clone(), record);
    drop(state);
    let bench = bench_on(store, enabled, binding, signing_key, owner);
    bench.relay.0.lock().unwrap().authorize_status = status;
    bench.deliver(request, |_| {});
    // The order of the services does not matter, and none replaces another.
    let producer = bench.producer.with_launches(Launching(true)).unwrap();
    let mut producer = producer.with_schedules(Scheduling(true)).unwrap();
    assert_eq!(run(producer.step()), Ok(Step::Answered));
    let bench = Bench {
        producer,
        relay: bench.relay,
        store: bench.store,
        clock: bench.clock,
        binding: bench.binding,
        owner: bench.owner,
    };
    let authorized = bench.relay.0.lock().unwrap().authorized.clone();
    (bench.opened(), authorized)
}

#[test]
fn launches_need_the_service_the_host_and_a_personal_space() {
    let request = launch("request-run-launch");
    let read = launch("request-operation-read-launch");
    let announces = |enabled: &[Capability], usage| {
        let (announced, _) = ask_launching(enabled, usage, 200, &capabilities_request());
        let found: Vec<Capability> = from(&announced["result"]["capabilities"]);
        found.contains(&Capability::Launch)
    };
    assert!(announces(&ALL, Usage::Personal));
    let (answer, authorized) = ask_launching(&ALL, Usage::Personal, 200, request.value());
    let example = launch("response-run-launch");
    assert_eq!(answer["result"], example.value()["result"]);
    assert_eq!(authorized, ["delivery-01"]);
    // The service answers the reads too. They have no effect to authorize.
    let (answer, authorized) = ask_launching(&ALL, Usage::Personal, 200, read.value());
    let example = launch("response-operation-read-launch");
    assert_eq!(answer["result"], example.value()["result"]);
    assert!(authorized.is_empty());

    for (enabled, usage) in [
        (&ALL[..], Usage::Invited),
        (&[Capability::Receipts][..], Usage::Personal),
        (&[][..], Usage::Personal),
    ] {
        assert!(!announces(enabled, usage));
        let (answer, authorized) = ask_launching(enabled, usage, 200, request.value());
        assert_eq!(answer["code"], "capability_unavailable");
        assert_eq!(answer["capability"], "macro-server-launch-1");
        assert!(authorized.is_empty());
    }
    // Without the function, the receipts come from the store.
    let receipts = [Capability::Receipts];
    let (answer, _) = ask_launching(&receipts, Usage::Personal, 200, read.value());
    assert_eq!(answer["code"], "not_found");

    // Enabled without a service, then with the service of another association.
    let mut alone = bench(&ALL);
    let refused = alone.ask(request.value());
    assert_eq!(refused["capability"], "macro-server-launch-1");
    let refused = bench(&ALL).producer.with_launches(Launching(false));
    assert_eq!(code(refused), Some("identity_mismatch"));
    assert!(!NoLaunches.serves(&relay(), &alone.binding));

    let (refused, _) = ask_launching(&ALL, Usage::Personal, 403, request.value());
    assert_eq!(refused["code"], "forbidden");
}

/// Service that answers with an example.
struct Reading(bool, &'static str);

impl InventoryService for Reading {
    fn serves(&self, _: &RelayOrigin, _: &Binding) -> bool {
        self.0
    }
    async fn handle(&self, request: &Message, _: Scope<'_>) -> Check<Message> {
        Message::response(request, inventory(self.1).value()["result"].clone())
    }
}

fn ask_reading(
    enabled: &[Capability],
    usage: Usage,
    example: &'static str,
    request: &Value,
) -> Value {
    let (mut binding, signing_key, record) = association();
    binding.usage = usage;
    let owner = device(&json!(record.rights));
    let store = MemoryStore::default();
    let mut state = store.0.lock().unwrap();
    state.devices.insert(owner.clone(), record);
    drop(state);
    let bench = bench_on(store, enabled, binding, signing_key, owner);
    bench.deliver(request, |_| {});
    // The order of the services does not matter, and none replaces another.
    let service = Reading(true, example);
    let producer = bench.producer.with_inventory(service).unwrap();
    let mut producer = producer.with_launches(Launching(true)).unwrap();
    assert_eq!(run(producer.step()), Ok(Step::Answered));
    let bench = Bench {
        producer,
        relay: bench.relay,
        store: bench.store,
        clock: bench.clock,
        binding: bench.binding,
        owner: bench.owner,
    };
    // A read has no effect to authorize.
    assert!(bench.relay.0.lock().unwrap().authorized.is_empty());
    bench.opened()
}

#[test]
fn the_inventory_needs_the_service_the_host_and_a_personal_space() {
    const EXAMPLE: &str = "response-inventory-read";
    let request = inventory("request-inventory-read");
    let announces = |enabled: &[Capability], usage| {
        let announced = ask_reading(enabled, usage, EXAMPLE, &capabilities_request());
        let found: Vec<Capability> = from(&announced["result"]["capabilities"]);
        found.contains(&Capability::Inventory)
    };
    assert!(announces(&ALL, Usage::Personal));
    let answer = ask_reading(&ALL, Usage::Personal, EXAMPLE, request.value());
    assert_eq!(answer, *inventory(EXAMPLE).value());

    for (enabled, usage) in [
        (&ALL[..], Usage::Invited),
        (&[Capability::Receipts][..], Usage::Personal),
        (&[][..], Usage::Personal),
    ] {
        assert!(!announces(enabled, usage));
        let answer = ask_reading(enabled, usage, EXAMPLE, request.value());
        assert_eq!(answer["code"], "capability_unavailable");
        assert_eq!(answer["capability"], "macro-server-inventory-1");
    }

    // An answer made for other rights never leaves the instance.
    let other = "response-inventory-read-deployments";
    let answer = ask_reading(&ALL, Usage::Personal, other, request.value());
    assert_eq!(answer["type"], "error");

    // Enabled without a service, then with the service of another association.
    let mut alone = bench(&ALL);
    let refused = alone.ask(request.value());
    assert_eq!(refused["capability"], "macro-server-inventory-1");
    let refused = bench(&ALL).producer.with_inventory(Reading(false, EXAMPLE));
    assert_eq!(code(refused), Some("identity_mismatch"));
    assert!(!NoInventory.serves(&relay(), &alone.binding));
}

#[test]
fn the_detail_of_a_run_needs_its_own_function_and_right() {
    const EXAMPLE: &str = "../../details/valid/response-run-read";
    let request = inventory("../../details/valid/request-run-read");
    let answer = ask_reading(&ALL, Usage::Personal, EXAMPLE, request.value());
    assert_eq!(answer, *inventory(EXAMPLE).value());
    for (enabled, usage) in [
        (&ALL[..], Usage::Invited),
        (&[Capability::Inventory][..], Usage::Personal),
    ] {
        let answer = ask_reading(enabled, usage, EXAMPLE, request.value());
        assert_eq!(answer["code"], "capability_unavailable");
        assert_eq!(answer["capability"], "macro-server-details-1");
    }
    // The content of another run never leaves the instance.
    let other = "../../details/valid/response-run-read-empty";
    let answer = ask_reading(&ALL, Usage::Personal, other, request.value());
    assert_eq!(answer["type"], "error");
}

/// Service that answers with the examples, once the relay authorized an effect.
struct Controlling(bool);

impl ControlService for Controlling {
    fn serves(&self, _: &RelayOrigin, _: &Binding) -> bool {
        self.0
    }
    async fn handle(
        &self,
        request: &Message,
        _: Scope<'_>,
        authority: &impl DeliveryAuthority,
    ) -> Check<Message> {
        let example = match request.operation() {
            Operation::RunStop => "response-run-stop-pending",
            Operation::QuestionAnswer => "response-question-answer",
            Operation::ApprovalResolve => "response-approval-accept",
            _ => "response-operation-read-stop",
        };
        if request.operation() != Operation::OperationRead {
            authority.authorize().await?;
        }
        Message::response(request, control(example).value()["result"].clone())
    }
}

fn ask_controlling(
    enabled: &[Capability],
    usage: Usage,
    status: u16,
    request: &Value,
) -> (Value, Vec<String>) {
    let (mut binding, signing_key, record) = association();
    binding.usage = usage;
    let owner = device(&json!(record.rights));
    let store = MemoryStore::default();
    let mut state = store.0.lock().unwrap();
    state.devices.insert(owner.clone(), record);
    drop(state);
    let bench = bench_on(store, enabled, binding, signing_key, owner);
    bench.relay.0.lock().unwrap().authorize_status = status;
    bench.deliver(request, |_| {});
    // The order of the services does not matter, and none replaces another.
    let producer = bench.producer.with_controls(Controlling(true)).unwrap();
    let mut producer = producer.with_launches(Launching(true)).unwrap();
    assert_eq!(run(producer.step()), Ok(Step::Answered));
    let authorized = bench.relay.0.lock().unwrap().authorized.clone();
    let bench = Bench {
        producer,
        relay: bench.relay,
        store: bench.store,
        clock: bench.clock,
        binding: bench.binding,
        owner: bench.owner,
    };
    (bench.opened(), authorized)
}

#[test]
fn stops_and_answers_need_the_service_the_host_and_a_personal_space() {
    use Capability::{Decisions, Receipts, Stop};
    let announced = |enabled: &[Capability], usage| {
        let (announced, _) = ask_controlling(enabled, usage, 200, &capabilities_request());
        let found: Vec<Capability> = from(&announced["result"]["capabilities"]);
        [Stop, Decisions].map(|capability| found.contains(&capability))
    };
    assert_eq!(announced(&ALL, Usage::Personal), [true, true]);
    assert_eq!(announced(&ALL, Usage::Invited), [false, false]);
    assert_eq!(announced(&[Stop], Usage::Personal), [true, false]);
    assert_eq!(announced(&[Decisions], Usage::Personal), [false, true]);
    assert_eq!(announced(&[], Usage::Personal), [false, false]);

    for (request, response, name, capability) in [
        (
            "request-run-stop",
            "response-run-stop-pending",
            "macro-server-stop-1",
            Stop,
        ),
        (
            "request-question-answer",
            "response-question-answer",
            "macro-server-decisions-1",
            Decisions,
        ),
        (
            "request-approval-accept",
            "response-approval-accept",
            "macro-server-decisions-1",
            Decisions,
        ),
    ] {
        let request = control(request);
        let (answer, authorized) = ask_controlling(&ALL, Usage::Personal, 200, request.value());
        assert_eq!(answer["result"], control(response).value()["result"]);
        assert_eq!(authorized, ["delivery-01"]);
        let others: Vec<_> = ALL.into_iter().filter(|it| *it != capability).collect();
        for (enabled, usage) in [(&ALL[..], Usage::Invited), (&others, Usage::Personal)] {
            let (answer, authorized) = ask_controlling(enabled, usage, 200, request.value());
            assert_eq!(answer["code"], "capability_unavailable");
            assert_eq!(answer["capability"], name);
            assert!(authorized.is_empty());
        }
        let (refused, _) = ask_controlling(&ALL, Usage::Personal, 403, request.value());
        assert_eq!(refused["code"], "forbidden");
        // Enabled without a service.
        assert_eq!(bench(&ALL).ask(request.value())["capability"], name);
    }

    // The service answers the reads of its receipts. Otherwise the store does.
    let read = control("request-operation-read-stop");
    let (answer, authorized) = ask_controlling(&ALL, Usage::Personal, 200, read.value());
    let example = control("response-operation-read-stop");
    assert_eq!(answer["result"], example.value()["result"]);
    assert!(authorized.is_empty());
    let (answer, _) = ask_controlling(&[Receipts, Decisions], Usage::Personal, 200, read.value());
    assert_eq!(answer["code"], "not_found");

    let bench = bench(&ALL);
    assert!(!NoControls.serves(&relay(), &bench.binding));
    let refused = bench.producer.with_controls(Controlling(false));
    assert_eq!(code(refused), Some("identity_mismatch"));
}

/// Service that answers with the examples and keeps the limit it was given.
struct Connecting(bool, Arc<Mutex<Vec<Option<i64>>>>);

impl ConnectionService for Connecting {
    fn serves(&self, _: &RelayOrigin, _: &Binding) -> bool {
        self.0
    }
    fn handle<'a>(
        &'a self,
        request: &'a Message,
        _: &'a Device,
        before: Option<i64>,
    ) -> ConnectionAnswer<'a> {
        self.1.lock().unwrap().push(before);
        let example = match request.operation() {
            Operation::ConnectionsAdd => "response-connections-add",
            Operation::ConnectionsRenew => "response-connections-renew",
            Operation::ConnectionsRevoke => "response-connections-revoke",
            _ => "response-connections-read",
        };
        let result = connections(example).value()["result"].clone();
        Box::pin(async move { Message::response(request, result) })
    }
}

fn ask_connecting(
    enabled: &[Capability],
    usage: Usage,
    status: u16,
    request: &Value,
) -> (Value, Vec<Option<i64>>) {
    let (mut binding, signing_key, record) = association();
    binding.usage = usage;
    let owner = device(&json!(record.rights));
    let store = MemoryStore::default();
    store
        .0
        .lock()
        .unwrap()
        .devices
        .insert(owner.clone(), record);
    let mut bench = bench_on(store, enabled, binding, signing_key, owner);
    bench.relay.0.lock().unwrap().authorize_status = status;
    let limits = Arc::new(Mutex::new(Vec::new()));
    let service = Arc::new(Connecting(true, limits.clone()));
    bench.producer = bench.producer.with_connections(service).unwrap();
    let answer = bench.ask(request);
    let limits = limits.lock().unwrap().clone();
    (answer, limits)
}

#[test]
fn the_mcp_connections_need_the_service_the_host_and_a_personal_space() {
    let announced = |enabled: &[Capability], usage| {
        let (announced, _) = ask_connecting(enabled, usage, 200, &capabilities_request());
        let found: Vec<Capability> = from(&announced["result"]["capabilities"]);
        found.contains(&Capability::Connections)
    };
    assert!(announced(&ALL, Usage::Personal));
    assert!(!announced(&ALL, Usage::Invited));
    assert!(!announced(&[], Usage::Personal));

    let name = "macro-server-connections-1";
    for operation in ["read", "add", "renew", "revoke"] {
        let request = connections(&format!("request-connections-{operation}"));
        let request = request.value();
        let (answer, limits) = ask_connecting(&ALL, Usage::Personal, 200, request);
        let example = connections(&format!("response-connections-{operation}"));
        assert_eq!(answer["result"], example.value()["result"]);
        // Only a change asks the relay, and the service receives its limit.
        let change = operation != "read";
        assert!(matches!(limits[..], [limit] if limit.is_some() == change));
        let (refused, limits) = ask_connecting(&ALL, Usage::Personal, 403, request);
        assert_eq!(refused["code"] == "forbidden", change, "{refused}");
        assert_eq!(limits.is_empty(), change);
        for (enabled, usage) in [(&ALL[..], Usage::Invited), (&[], Usage::Personal)] {
            let (answer, limits) = ask_connecting(enabled, usage, 200, request);
            assert_eq!(answer["code"], "capability_unavailable");
            assert_eq!(answer["capability"], name);
            assert!(limits.is_empty());
        }
        // Enabled without a service.
        assert_eq!(bench(&ALL).ask(request)["capability"], name);
    }
    let other = Arc::new(Connecting(false, Default::default()));
    let refused = bench(&ALL).producer.with_connections(other);
    assert_eq!(code(refused), Some("identity_mismatch"));
}

/// Service that answers with the examples and keeps the limit it was given.
struct Configuring(bool, Arc<Mutex<Vec<Option<i64>>>>);

impl ProviderService for Configuring {
    fn serves(&self, _: &RelayOrigin, _: &Binding) -> bool {
        self.0
    }
    fn handle<'a>(
        &'a self,
        request: &'a Message,
        _: &'a Device,
        before: Option<i64>,
    ) -> ProviderAnswer<'a> {
        self.1.lock().unwrap().push(before);
        let example = match request.operation() {
            Operation::ProvidersConfigure => "response-providers-configure",
            Operation::ProvidersRenew => "response-providers-renew",
            Operation::ProvidersRevoke => "response-providers-revoke",
            _ => "response-providers-read",
        };
        let result = providers(example).value()["result"].clone();
        Box::pin(async move { Message::response(request, result) })
    }
}

fn ask_configuring(
    enabled: &[Capability],
    usage: Usage,
    status: u16,
    request: &Value,
) -> (Value, Vec<Option<i64>>) {
    let (mut binding, signing_key, record) = association();
    binding.usage = usage;
    let owner = device(&json!(record.rights));
    let store = MemoryStore::default();
    let mut state = store.0.lock().unwrap();
    state.devices.insert(owner.clone(), record);
    drop(state);
    let mut bench = bench_on(store, enabled, binding, signing_key, owner);
    bench.relay.0.lock().unwrap().authorize_status = status;
    let limits = Arc::new(Mutex::new(Vec::new()));
    let service = Arc::new(Configuring(true, limits.clone()));
    bench.producer = bench.producer.with_providers(service).unwrap();
    let answer = bench.ask(request);
    let limits = limits.lock().unwrap().clone();
    (answer, limits)
}

#[test]
fn the_providers_need_the_service_the_host_and_a_personal_space() {
    let announced = |enabled: &[Capability], usage| {
        let (announced, _) = ask_configuring(enabled, usage, 200, &capabilities_request());
        let found: Vec<Capability> = from(&announced["result"]["capabilities"]);
        found.contains(&Capability::Providers)
    };
    assert!(announced(&ALL, Usage::Personal));
    assert!(!announced(&ALL, Usage::Invited));
    assert!(!announced(&[], Usage::Personal));

    let name = "macro-server-providers-1";
    for operation in ["read", "configure", "renew", "revoke"] {
        let request = providers(&format!("request-providers-{operation}"));
        let request = request.value();
        let (answer, limits) = ask_configuring(&ALL, Usage::Personal, 200, request);
        let example = providers(&format!("response-providers-{operation}"));
        assert_eq!(answer["result"], example.value()["result"]);
        // Only a change asks the relay, and the service receives its limit.
        let change = operation != "read";
        assert!(matches!(limits[..], [limit] if limit.is_some() == change));
        let (refused, limits) = ask_configuring(&ALL, Usage::Personal, 403, request);
        assert_eq!(refused["code"] == "forbidden", change, "{refused}");
        assert_eq!(limits.is_empty(), change);
        for (enabled, usage) in [(&ALL[..], Usage::Invited), (&[], Usage::Personal)] {
            let (answer, limits) = ask_configuring(enabled, usage, 200, request);
            assert_eq!(answer["code"], "capability_unavailable");
            assert_eq!(answer["capability"], name);
            assert!(limits.is_empty());
        }
        // Enabled without a service.
        assert_eq!(bench(&ALL).ask(request)["capability"], name);
    }
    let other = Arc::new(Configuring(false, Default::default()));
    let refused = bench(&ALL).producer.with_providers(other);
    assert_eq!(code(refused), Some("identity_mismatch"));
}

#[test]
fn a_lost_answer_is_recovered_without_a_second_effect() {
    let mut bench = bench(&ALL);
    // The effect is committed, but the relay loses the answer.
    bench.relay.0.lock().unwrap().result_status = 404;
    bench.deliver(&grant(), |_| {});
    assert_eq!(code(bench.step()), Some("not_found"));
    bench.relay.0.lock().unwrap().result_status = 204;

    let mut retry = grant();
    retry["request_id"] = "request-retry".into();
    let replayed = bench.ask(&retry);
    assert_eq!(replayed["result"]["replayed"], true);
    assert_eq!(replayed["result"]["receipt"]["state"], "applied");
    let read = bench.ask(&json!({
        "contract": "macro-server-1", "type": "request", "request_id": "request-read",
        "account_id": "account-alice", "instance_id": "instance-alice-01",
        "operation": "operation.read", "rights_generation": 1,
        "body": { "operation_id": "operation-rights-001", "operation": "rights.set" },
    }));
    assert_eq!(read["result"]["receipt"], replayed["result"]["receipt"]);

    let mut conflict = grant();
    conflict["body"]["permissions"] = json!(["server.read"]);
    assert_eq!(bench.ask(&conflict)["code"], "operation_conflict");
    assert_eq!(bench.commits(), 1);
    let calls = bench.relay.0.lock().unwrap().calls.clone();
    assert_eq!(calls.iter().filter(|call| *call == "authorize").count(), 1);
}

#[test]
fn an_uncertain_commit_is_settled_by_its_receipt() {
    let mut bench = bench(&ALL);
    bench.store.0.lock().unwrap().lose_commit = true;
    let uncertain = bench.ask(&grant());
    assert_eq!(uncertain["code"], "unavailable");
    assert_eq!(uncertain["retryable"], true);
    assert_eq!(bench.ask(&grant())["result"]["replayed"], true);
    assert_eq!(bench.commits(), 1);
}

#[test]
fn no_effect_happens_without_a_fresh_authorization() {
    let mut bench = bench(&ALL);
    bench.relay.0.lock().unwrap().execute_before = now();
    assert_eq!(bench.ask(&grant())["code"], "unavailable");
    for (status, expected) in [
        (403, "forbidden"),
        (401, "unavailable"),
        (503, "unavailable"),
    ] {
        bench.relay.0.lock().unwrap().authorize_status = status;
        assert_eq!(bench.ask(&grant())["code"], expected);
    }
    assert_eq!(bench.commits(), 0);
}

#[test]
fn rights_changed_during_the_request_cancel_its_effect() {
    let mut bench = bench(&ALL);
    bench.store.0.lock().unwrap().race = true;
    assert_eq!(bench.ask(&grant())["code"], "stale_rights");
    assert_eq!(bench.commits(), 0);
}

#[test]
fn grants_are_limited_and_a_revoked_device_is_refused() {
    let mut bench = bench(&ALL);
    {
        let mut state = bench.store.0.lock().unwrap();
        let rights = &mut state.devices.get_mut(&bench.owner).unwrap().rights;
        rights.permissions = vec![Permission::DevicesManage, Permission::ServerRead];
    }
    assert_eq!(bench.ask(&grant())["code"], "forbidden");
    let mut instance_key = grant();
    instance_key["body"]["permissions"] = json!(["server.read"]);
    instance_key["body"]["device_encryption_public_key"] =
        bench.binding.instance_encryption_public_key.clone().into();
    assert_eq!(bench.ask(&instance_key)["code"], "validation_failed");
    let mut late = grant();
    late["body"]["permissions"] = json!(["server.read"]);
    late["body"]["expected_generation"] = 3.into();
    assert_eq!(bench.ask(&late)["code"], "stale_revision");

    // The owner revokes itself. Its next request cannot even be opened.
    let mut revoke = grant();
    revoke["body"] = json!({
        "operation_id": "operation-rights-002", "session_id": bench.owner.session_id,
        "device_id": bench.owner.device_id, "expected_generation": 1,
        "permissions": [], "device_encryption_public_key": null,
    });
    assert_eq!(
        bench.ask(&revoke)["result"]["receipt"]["result"]["state"],
        "revoked"
    );
    bench.deliver(&capabilities_request(), |_| {});
    assert_eq!(bench.step().unwrap(), Step::Refused(Code("forbidden")));
}

#[test]
fn an_untrusted_envelope_is_refused_without_a_sealed_answer() {
    let request = grant();
    type Change = fn(&mut Value);
    let cases: [(Change, &str); 6] = [
        (
            |d| d["actor"]["session_id"] = "session-other-01".into(),
            "forbidden",
        ),
        (
            |d| d["actor"]["account_id"] = "account-bruno".into(),
            "forbidden",
        ),
        (
            |d| d["message"]["account_id"] = "account-bruno".into(),
            "exchange_correlation",
        ),
        (
            |d| d["message"]["sender_public_key"] = encode_key(&[5; 32]).into(),
            "identity_mismatch",
        ),
        // The relay announces another operation than the one that was sealed.
        (
            |d| d["message"]["operation"] = "rights.read".into(),
            "integrity_failed",
        ),
        (
            |d| d["message"]["expires_at"] = "2026-01-10T07:00:10Z".into(),
            "message_expired",
        ),
    ];
    for (change, expected) in cases {
        let mut bench = bench(&ALL);
        bench.deliver(&request, change);
        assert_eq!(bench.step().unwrap(), Step::Refused(Code(expected)));
        let answer = bench.relay.0.lock().unwrap().answers[0].clone();
        assert_eq!(answer["outcome"], "refused");
        assert_eq!(answer["code"], Code(expected).wire());
        assert_eq!(bench.commits(), 0);
    }
    // A clear request never replaces a sealed one.
    let mut bench = bench(&ALL);
    bench.deliver(&request, |delivery| delivery["message"] = grant());
    assert_eq!(
        bench.step().unwrap(),
        Step::Refused(Code("validation_failed"))
    );
}

#[test]
fn an_unsupported_relay_receives_no_proof() {
    let mut bench = bench(&ALL);
    bench.relay.0.lock().unwrap().contracts = json!(["macro-pilot-2"]);
    assert_eq!(code(bench.step()), Some("unsupported_version"));
    assert_eq!(bench.relay.0.lock().unwrap().calls, ["macro-server"]);
}

#[test]
fn a_session_belongs_to_one_instance_and_is_renewed() {
    let mut bench = bench(&[]);
    bench.relay.0.lock().unwrap().grant_instance = "instance-other-01".into();
    assert_eq!(code(bench.step()), Some("identity_mismatch"));
    bench.relay.0.lock().unwrap().grant_instance = bench.binding.instance_id.clone();
    let opened = |bench: &Bench| {
        let state = bench.relay.0.lock().unwrap();
        state
            .calls
            .iter()
            .filter(|call| *call == "sessions")
            .count()
    };
    assert_eq!(bench.step().unwrap(), Step::Idle);
    assert_eq!(bench.step().unwrap(), Step::Idle);
    assert_eq!(opened(&bench), 2);

    // The relay closes the session: the next call proves the key again.
    bench.relay.0.lock().unwrap().expire_session = true;
    assert_eq!(code(bench.step()), Some("unauthorized"));
    assert_eq!(bench.step().unwrap(), Step::Idle);
    assert_eq!(opened(&bench), 3);

    bench
        .clock
        .0
        .fetch_add(SESSION_MS - RENEW_MS - 1, Ordering::Relaxed);
    assert_eq!(bench.step().unwrap(), Step::Idle);
    assert_eq!(opened(&bench), 3);
    bench.clock.0.fetch_add(1, Ordering::Relaxed);
    assert_eq!(bench.step().unwrap(), Step::Idle);
    assert_eq!(opened(&bench), 4);
}

#[test]
fn foreign_keys_cannot_start_a_producer() {
    let bench = bench(&[]);
    let (signing_key, _) = SigningKey::generate().unwrap();
    let instance = Instance {
        origin: relay(),
        binding: bench.binding.clone(),
        signing_key,
        suite: ClearSuite(bench.binding.instance_encryption_public_key.clone()),
        producer_generation: "producer-0002".into(),
        enabled: BTreeSet::new(),
    };
    let producer = Producer::new(bench.relay, bench.store, bench.clock, instance);
    assert_eq!(code(producer), Some("identity_mismatch"));
}

#[test]
fn changed_rights_stay_pending_until_connect_confirms_them() {
    let mut bench = bench(&ALL);
    let granted = bench.ask(&grant())["result"]["receipt"]["result"].clone();
    assert_eq!(
        code(run(bench.producer.publish_rights())),
        Some("unavailable")
    );
    assert_eq!(bench.store.0.lock().unwrap().unpublished.len(), 1);

    let mut answer = valid("response-rights-publish").value().clone();
    answer["result"]["rights"] = granted;
    bench.relay.0.lock().unwrap().messages.push_back(answer);
    assert_eq!(run(bench.producer.publish_rights()).unwrap(), 1);
    assert_eq!(run(bench.producer.publish_rights()).unwrap(), 0);
}

fn page(after: i64, count: i64, complete: bool) -> Value {
    let mut page = valid("response-mandate-sync").value().clone();
    let template = page["result"]["revocations"][0].clone();
    let revocations: Vec<_> = (after + 1..=after + count)
        .map(|sequence| {
            let mut item = template.clone();
            item["sequence"] = sequence.into();
            item["mandate_id"] = format!("mandate-revoked-{sequence}").into();
            item
        })
        .collect();
    page["result"] = json!({ "after_sequence": after, "through_sequence": after + count,
        "complete": complete, "revocations": revocations });
    page
}

#[test]
fn a_mandate_is_renewed_only_after_every_revocation() {
    let mut bench = bench(&ALL);
    let mandate: Mandate =
        from(&valid("response-mandate-read-active").value()["result"]["mandate"]);
    let mut renewal = valid("response-mandate-validate").value().clone();
    renewal["result"]["applied_through_sequence"] = 3.into();
    let lifetime = millis(renewal["result"]["expires_at"].as_str().unwrap()).unwrap()
        - millis(renewal["result"]["validated_at"].as_str().unwrap()).unwrap();
    let validated = millis(renewal["result"]["validated_at"].as_str().unwrap()).unwrap();
    bench.clock.0.store(validated, Ordering::Relaxed);
    {
        let mut state = bench.relay.0.lock().unwrap();
        state.latency = 1_000;
        state
            .messages
            .extend([page(0, 2, false), page(2, 1, true), renewal]);
    }
    let renewed = run(bench.producer.renew_mandate(&mandate)).unwrap();
    let state = bench.relay.0.lock().unwrap();
    assert_eq!(
        state.received[0].value()["body"]["applied_through_sequence"],
        0
    );
    assert_eq!(
        state.received[1].value()["body"]["applied_through_sequence"],
        2
    );
    let operations: Vec<_> = state
        .received
        .iter()
        .map(|sent| sent.value()["operation"].clone())
        .collect();
    assert_eq!(
        operations,
        ["mandate.sync", "mandate.sync", "mandate.validate"]
    );
    let store = bench.store.0.lock().unwrap();
    assert_eq!(
        (store.sequence, store.revoked.len(), store.renewed.len()),
        (3, 3, 1)
    );
    // The slow answer gives no time beyond the lifetime counted from the request.
    let started = bench.clock.now() - 1_000;
    assert!(millis(&renewed.expires_at).unwrap() <= started + lifetime);
}

#[test]
fn a_missing_revocation_blocks_the_renewal() {
    let mut bench = bench(&ALL);
    let mandate: Mandate =
        from(&valid("response-mandate-read-active").value()["result"]["mandate"]);
    let mut gap = page(0, 2, true);
    gap["result"]["revocations"][1]["sequence"] = 3.into();
    bench.relay.0.lock().unwrap().messages.push_back(gap);
    assert_eq!(
        code(run(bench.producer.renew_mandate(&mandate))),
        Some("revocation_order")
    );
    let store = bench.store.0.lock().unwrap();
    assert_eq!((store.sequence, store.renewed.len()), (0, 0));
}

#[test]
fn a_mandate_of_another_scope_is_refused_before_any_exchange() {
    let mandate: Mandate =
        from(&valid("response-mandate-read-active").value()["result"]["mandate"]);
    let changes: [fn(&mut Mandate); 3] = [
        |mandate| mandate.space_id = "space-other-01".into(),
        |mandate| mandate.instance_id = "instance-other-01".into(),
        |mandate| mandate.account_id = "account-bruno".into(),
    ];
    for change in changes {
        let mut bench = bench(&ALL);
        // Without the check, these answers would renew the mandate.
        let renewal = valid("response-mandate-validate").value().clone();
        let validated = millis(renewal["result"]["validated_at"].as_str().unwrap()).unwrap();
        bench.clock.0.store(validated, Ordering::Relaxed);
        let answers = [page(0, 0, true), renewal];
        bench.relay.0.lock().unwrap().messages.extend(answers);
        let mut foreign = mandate.clone();
        change(&mut foreign);
        assert_eq!(
            code(run(bench.producer.renew_mandate(&foreign))),
            Some("mandate_scope")
        );
        assert!(bench.relay.0.lock().unwrap().calls.is_empty());
        assert!(bench.store.0.lock().unwrap().renewed.is_empty());
    }
}

#[test]
fn a_session_refused_during_an_authorization_is_opened_again() {
    let mut bench = bench(&ALL);
    let opened = |bench: &Bench| {
        let state = bench.relay.0.lock().unwrap();
        state
            .calls
            .iter()
            .filter(|call| *call == "sessions")
            .count()
    };
    bench.relay.0.lock().unwrap().authorize_status = 401;
    // The relay still accepts the sealed refusal, so the step succeeds.
    assert_eq!(bench.ask(&grant())["code"], "unavailable");
    assert_eq!((opened(&bench), bench.commits()), (1, 0));

    bench.relay.0.lock().unwrap().authorize_status = 200;
    let resumed = bench.ask(&grant());
    assert_eq!(resumed["result"]["receipt"]["state"], "applied");
    assert_eq!(resumed["result"]["replayed"], false);
    assert_eq!((opened(&bench), bench.commits()), (2, 1));

    // The new session is kept.
    assert_eq!(bench.step().unwrap(), Step::Idle);
    assert_eq!(opened(&bench), 2);
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn resident_retries_sync_before_delivery_and_finishes_a_grant_on_shutdown() {
    let mut bench = bench(&ALL);
    let (stop, receiver) = tokio::sync::watch::channel(false);
    bench.deliver(&grant(), |_| {});
    let relay = bench.relay.clone();
    relay.0.lock().unwrap().meanwhile = Some(Box::pin(async move {
        stop.send(true).unwrap();
    }));
    let mut steps = vec![];
    bench
        .producer
        .run(receiver, |outcome| {
            steps.push(outcome);
            if steps.len() == 1 {
                let mut state = relay.0.lock().unwrap();
                assert!(state.authorized.is_empty());
                state.messages.push_back(page(0, 1, true));
            }
            assert!(steps.len() <= 2);
        })
        .await
        .unwrap();
    assert_eq!(steps, [Err(Code("unavailable")), Ok(Step::Answered)]);
    assert_eq!(bench.store.0.lock().unwrap().sequence, 1);
    assert_eq!(bench.commits(), 1);
    assert_eq!(bench.opened()["result"]["receipt"]["state"], "applied");
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn resident_rechecks_revocations_when_the_relay_closes_the_session() {
    let mut bench = bench(&ALL);
    let (stop, receiver) = tokio::sync::watch::channel(false);
    let relay = bench.relay.clone();
    relay
        .0
        .lock()
        .unwrap()
        .messages
        .extend([page(0, 1, true), page(1, 1, true)]);
    let mut steps = vec![];
    bench
        .producer
        .run(receiver, |outcome| {
            steps.push(outcome);
            match steps.len() {
                1 => relay.0.lock().unwrap().expire_session = true,
                2 => (),
                3 => stop.send(true).unwrap(),
                _ => panic!("poll after shutdown"),
            }
        })
        .await
        .unwrap();
    assert_eq!(
        steps,
        [Ok(Step::Idle), Err(Code("unauthorized")), Ok(Step::Idle)]
    );
    assert_eq!(bench.store.0.lock().unwrap().sequence, 2);
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn resident_syncs_again_if_publishing_rights_opens_a_new_session() {
    let mut bench = bench(&ALL);
    let granted = bench.ask(&grant())["result"]["receipt"]["result"].clone();
    let mut published = valid("response-rights-publish").value().clone();
    published["result"]["rights"] = granted;
    bench
        .clock
        .0
        .fetch_add(SESSION_MS - RENEW_MS - 1, Ordering::Relaxed);
    {
        let mut relay = bench.relay.0.lock().unwrap();
        relay.calls.clear();
        relay.latency = 1;
        relay
            .messages
            .extend([page(0, 1, true), published, page(1, 1, true)]);
    }
    let (stop, receiver) = tokio::sync::watch::channel(false);
    let mut steps = 0;
    bench
        .producer
        .run(receiver, |outcome| {
            assert_eq!(outcome, Ok(Step::Idle));
            steps += 1;
            if steps == 2 {
                stop.send(true).unwrap();
            }
        })
        .await
        .unwrap();
    let relay = bench.relay.0.lock().unwrap();
    assert_eq!(relay.calls.iter().filter(|path| *path == "poll").count(), 1);
    assert_eq!(bench.store.0.lock().unwrap().sequence, 2);
}

/// Active mandates of the space, and the answer of Connect to each validation.
#[cfg(target_os = "linux")]
fn active_mandates(bench: &Bench, count: usize) -> Vec<Value> {
    let template: Mandate =
        from(&valid("response-mandate-read-active").value()["result"]["mandate"]);
    let mut renewal = valid("response-mandate-validate").value().clone();
    renewal["result"]["validated_at"] = timestamp(now()).unwrap().into();
    renewal["result"]["expires_at"] = timestamp(now() + 24 * 3_600_000).unwrap().into();
    (1..=count)
        .map(|index| {
            let mut mandate = template.clone();
            mandate.mandate_id = format!("mandate-{index}");
            mandate.deployment_id = format!("deployment-{index}");
            let mut renewal = renewal.clone();
            renewal["result"]["mandate_id"] = mandate.mandate_id.clone().into();
            renewal["result"]["deployment_id"] = mandate.deployment_id.clone().into();
            bench.store.0.lock().unwrap().active.push(mandate);
            renewal
        })
        .collect()
}

/// Run the resident loop until it answers the queued delivery.
#[cfg(target_os = "linux")]
async fn resident_until_answered(bench: &mut Bench) -> Vec<Check<Step>> {
    let (stop, receiver) = tokio::sync::watch::channel(false);
    let mut steps = vec![];
    let run = bench.producer.run(receiver, |outcome| {
        steps.push(outcome);
        if outcome == Ok(Step::Answered) {
            stop.send(true).unwrap();
        }
    });
    tokio::time::timeout(std::time::Duration::from_secs(20), run)
        .await
        .unwrap()
        .unwrap();
    steps
}

#[cfg(target_os = "linux")]
fn sent(bench: &Bench, operation: &str) -> Vec<Value> {
    let state = bench.relay.0.lock().unwrap();
    let values = state.received.iter().map(Message::value);
    values
        .filter(|value| value["operation"] == operation)
        .map(|value| value["body"]["mandate_id"].clone())
        .collect()
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_refused_renewal_delays_neither_the_other_mandates_nor_a_delivery() {
    let mut bench = bench(&ALL);
    let mut renewals = active_mandates(&bench, 3);
    let refusal = json!({
        "contract": "macro-server-1", "type": "error", "operation": "mandate.validate",
        "request_id": "request-0001", "account_id": bench.binding.account_id,
        "instance_id": bench.binding.instance_id, "code": "forbidden", "retryable": false,
    });
    renewals[1] = refusal;
    {
        let mut state = bench.relay.0.lock().unwrap();
        state.messages.push_back(page(0, 0, true));
        for renewal in renewals {
            state.messages.extend([page(0, 0, true), renewal]);
        }
    }
    bench.deliver(&grant(), |_| {});
    let steps = resident_until_answered(&mut bench).await;
    let refused = Ok(Step::NotRenewed(Code("forbidden")));
    assert_eq!(steps, [refused, Ok(Step::Answered)]);
    assert_eq!(sent(&bench, "mandate.validate").len(), 3);
    let store = bench.store.0.lock().unwrap();
    let renewed: Vec<_> = store.renewed.iter().map(|it| &it.mandate_id).collect();
    assert_eq!(renewed, ["mandate-1", "mandate-3"]);
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn an_unreachable_validation_is_tried_once_and_the_delivery_is_answered() {
    let mut bench = bench(&ALL);
    active_mandates(&bench, 3);
    // Nothing answers the validation. The next messages only sync.
    let pages = [page(0, 0, true), page(0, 0, true)];
    bench.relay.0.lock().unwrap().messages.extend(pages);
    bench.deliver(&grant(), |_| {});
    let steps = resident_until_answered(&mut bench).await;
    let refused = Ok(Step::NotRenewed(Code("unavailable")));
    assert_eq!(steps, [refused, Ok(Step::Answered)]);
    let state = bench.relay.0.lock().unwrap();
    let messages = state.calls.iter().filter(|call| *call == "messages");
    assert_eq!(messages.count(), 3);
    assert!(bench.store.0.lock().unwrap().renewed.is_empty());
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_clock_behind_the_recorded_time_asks_for_no_validation() {
    let mut bench = bench(&ALL);
    let renewals = active_mandates(&bench, 2);
    bench.store.0.lock().unwrap().floor = now() + 1;
    {
        let mut state = bench.relay.0.lock().unwrap();
        state.messages.extend([page(0, 0, true), page(0, 0, true)]);
        state.messages.extend(renewals);
    }
    bench.deliver(&grant(), |_| {});
    let steps = resident_until_answered(&mut bench).await;
    let refused = Ok(Step::NotRenewed(Code("clock_untrusted")));
    assert_eq!(steps, [refused, Ok(Step::Answered)]);
    assert!(sent(&bench, "mandate.validate").is_empty());
    assert!(bench.store.0.lock().unwrap().renewed.is_empty());
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_revocation_read_just_before_the_renewal_cancels_only_its_mandate() {
    let mut bench = bench(&ALL);
    let mut renewals = active_mandates(&bench, 2);
    let mut revoked = page(0, 1, true);
    revoked["result"]["revocations"][0]["mandate_id"] = "mandate-1".into();
    let mut renewal = renewals.remove(1);
    renewal["result"]["applied_through_sequence"] = 1.into();
    // The first sync knows nothing yet. The one of the renewal does.
    let messages = [page(0, 0, true), revoked, page(1, 0, true), renewal];
    bench.relay.0.lock().unwrap().messages.extend(messages);
    bench.deliver(&grant(), |_| {});
    let steps = resident_until_answered(&mut bench).await;
    let refused = Ok(Step::NotRenewed(Code("mandate_revoked")));
    assert_eq!(steps, [refused, Ok(Step::Answered)]);
    assert_eq!(sent(&bench, "mandate.validate"), ["mandate-2"]);
    let store = bench.store.0.lock().unwrap();
    assert_eq!(store.renewed.len(), 1);
    assert_eq!(store.renewed[0].applied_through_sequence, 1);
}

#[test]
fn reading_the_current_mandate_does_not_extend_it_or_hide_a_revocation() {
    let mut bench = bench(&ALL);
    let request = valid("request-mandate-read-active");
    assert_eq!(bench.ask(request.value())["code"], "not_found");
    let mut mandate: Mandate =
        from(&valid("response-mandate-read-active").value()["result"]["mandate"]);
    mandate.expires_at = timestamp(now() + 1).unwrap();
    let set = |bench: &Bench, m: &Mandate, floor| {
        bench.store.0.lock().unwrap().mandate = Some((m.clone(), floor));
    };
    set(&bench, &mandate, now() + 1);
    assert_eq!(bench.ask(request.value())["code"], "unavailable");
    set(&bench, &mandate, now());
    assert_eq!(
        bench.ask(request.value())["result"]["departures"],
        "allowed"
    );
    bench.clock.0.fetch_add(1, Ordering::Relaxed);
    assert_eq!(
        bench.ask(request.value())["result"]["departures"],
        "expired"
    );
    mandate.state = macro_server::connect::mandate::MandateState::Revoked;
    mandate.revoked_at = Some(timestamp(now()).unwrap());
    set(&bench, &mandate, now());
    assert_eq!(
        bench.ask(request.value())["result"]["departures"],
        "revoked"
    );
    mandate.space_id = "another-space".into();
    set(&bench, &mandate, now());
    assert_eq!(bench.ask(request.value())["code"], "not_found");
    assert!(bench.store.0.lock().unwrap().renewed.is_empty());
}
