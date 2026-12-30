//! The whole sequence over a real space, its real policy file, the real lock and
//! a real host socket. The relay, the device and the host are doubles, and HPKE is
//! the binding of the tests. Each test runs again in its own process, where
//! `tests/support/owners.c` reports the files of the host as those of `root`.
use super::*;
use crate::{
    connect::{
        canonical::{association_transcript, encode_key, parameters_digest},
        message::Message,
        personal::HostSettings,
        service::SystemClock,
        session::{Challenge, OfferSubject, RelayOrigin, SigningKey, Statement},
        test_hpke::Suite,
        CONTRACT,
    },
    identity::{effective_uid, ServerSpaceId, SpaceContext},
    lock::LockedSpace,
    recovery::resume_and_open,
    support::{create_key, set_mode, Spaces, A},
    vault::SpaceKey,
};
use ring::hmac;
use std::{
    cell::{Cell, RefCell},
    collections::VecDeque,
    fs,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, OnceLock},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::UnixListener,
};

/// Socket of the simulated host. Only set in the process of one test.
pub(in crate::connect::host_client) static HOST: OnceLock<PathBuf> = OnceLock::new();
/// Read by `owners.c`. Also tells a test that it runs in its own process.
const OWNERS: &str = "MACRO_SERVER_TEST_OWNERS";
const ORIGIN: &str = "https://relay.example";

/// Run the calling test alone with the library of the owners.
fn isolated(name: &str, test: impl AsyncFnOnce(Site)) {
    if let Some(owners) = std::env::var_os(OWNERS) {
        return tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async { test(Site::new(owners.into())).await });
    }
    let state = Spaces::new();
    let library = state.path().join("owners.so");
    let source = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/support/owners.c");
    let compiled = Command::new("cc")
        .args(["-shared", "-fPIC", "-o"])
        .args([library.as_os_str(), source.as_ref()])
        .status();
    assert!(compiled.unwrap().success());
    let owners = state.path().join("owners");
    fs::create_dir(&owners).unwrap();
    let name = format!("connect::host_client::association::tests::{name}");
    let output = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", &name, "--nocapture"])
        .env("LD_PRELOAD", &library)
        .env(OWNERS, &owners)
        .output()
        .unwrap();
    let printed = String::from_utf8_lossy(&output.stdout);
    let errors = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success() && printed.contains("1 passed"),
        "{printed}{errors}"
    );
}

/// Installation, host and machine, kept from one attempt to the next.
struct Site {
    state: PathBuf,
    owners: PathBuf,
    machine: SigningKey,
    listener: UnixListener,
    /// Instance bound by the host.
    bound: RefCell<Option<String>>,
    /// Answers to `space.bind` that never arrive. With `true`, the host did it.
    lost: RefCell<VecDeque<bool>>,
    binds: Cell<usize>,
}

impl Site {
    fn new(owners: PathBuf) -> Self {
        let state = owners.parent().unwrap().join("installation");
        fs::create_dir(&state).unwrap();
        for name in ["policy", "spaces"] {
            fs::create_dir(state.join(name)).unwrap();
        }
        let root = state.join("spaces").join(A);
        for path in [root.clone(), root.join("data"), root.join("config")] {
            fs::create_dir(&path).unwrap();
            set_mode(&path, 0o700);
        }
        create_key(&state);
        let socket = state.join("host.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        HOST.set(socket).unwrap();
        let site = Self {
            owners,
            machine: SigningKey::generate().unwrap().0,
            listener,
            bound: None.into(),
            lost: RefCell::default(),
            binds: Cell::new(0),
            state,
        };
        for path in [site.state.clone(), site.state.join("policy")] {
            set_mode(&path, 0o711);
            site.owned(&path, 0);
        }
        site.write_policy(&Value::Null, Some("associationRequired"));
        site
    }

    fn owned(&self, path: &Path, gid: u32) {
        let inode = path.metadata().unwrap().ino();
        fs::write(self.owners.join(inode.to_string()), format!("0:{gid}")).unwrap();
    }

    fn write_policy(&self, account: &Value, reason: Option<&str>) {
        let path = self.state.join("policy").join(format!("{A}.json"));
        let admission = if reason.is_some() { "closed" } else { "open" };
        let policy = json!({"v": 1, "spaceId": A, "revision": 1, "kind": "owner",
            "account": account, "admission": admission, "reason": reason});
        fs::write(&path, policy.to_string()).unwrap();
        set_mode(&path, 0o640);
        self.owned(&path, effective_uid());
    }

    fn lock(&self) -> LockedSpace {
        let id = ServerSpaceId::parse(A).unwrap();
        let root = self.state.join("spaces").join(A);
        let context = SpaceContext::open(id, root, effective_uid()).unwrap();
        context.lock().expect("the space is still locked")
    }

    async fn open(&self) -> SpaceStore {
        let key = SpaceKey::from_credentials(&self.state).unwrap();
        resume_and_open(self.lock(), key).await.unwrap()
    }

    async fn serve(&self) {
        loop {
            let (stream, _) = self.listener.accept().await.unwrap();
            let mut stream = BufReader::new(stream);
            let mut line = String::new();
            stream.read_line(&mut line).await.unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            let Some(result) = self.answer(&request) else {
                continue;
            };
            let answer = json!({"v": 1, "operationId": request["operationId"], "result": result});
            let answer = format!("{answer}\n");
            stream.get_mut().write_all(answer.as_bytes()).await.unwrap();
        }
    }

    fn answer(&self, request: &Value) -> Option<Value> {
        match request["op"].as_str().unwrap() {
            "space.self" => {
                let bound = self.bound.borrow();
                let state = bound.as_ref().map_or("associating", |_| "active");
                Some(
                    json!({"machineId": "machine-local", "publicKey": self.machine.public_key(),
                    "spaceId": A, "kind": "owner", "state": state, "instanceId": *bound,
                    "relayOrigin": ORIGIN}),
                )
            }
            "machine.sign" | "machine.signReplacement" => {
                let subject: OfferSubject =
                    serde_json::from_value(request["subject"].clone()).unwrap();
                let challenge: Challenge =
                    serde_json::from_value(request["challenge"].clone()).unwrap();
                let statement = if request["op"] == "machine.signReplacement" {
                    let old = self.bound.borrow().clone().unwrap();
                    assert_eq!(request["revokedInstanceId"], old);
                    Statement::ReplacementOffer(subject, old)
                } else {
                    assert!(self.bound.borrow().is_none());
                    Statement::MachineOffer(subject)
                };
                let origin = RelayOrigin::parse(ORIGIN).unwrap();
                let now = SystemClock.now();
                let signature = self.machine.sign(&statement, &origin, &challenge, now);
                Some(json!({"signature": signature.unwrap()}))
            }
            "space.bind" => {
                self.binds.set(self.binds.get() + 1);
                // As the unit that the host starts before it answers. It would not
                // be started again after a refusal.
                drop(self.lock());
                let lost = self.lost.borrow_mut().pop_front();
                if lost != Some(false) {
                    let instance = request["instanceId"].as_str().unwrap().to_owned();
                    let account = json!({"relayOrigin": ORIGIN, "accountId": request["accountId"]});
                    self.write_policy(&account, None);
                    let former = self.bound.replace(Some(instance.clone()));
                    assert!(former.is_none_or(|former| former == instance));
                }
                lost.is_none()
                    .then(|| json!({"spaceId": A, "instanceId": request["instanceId"]}))
            }
            other => panic!("unexpected request: {other}"),
        }
    }

    async fn attempt(&self, relay: &Arc<Bench>) -> Result<Outcome, AssociateError> {
        let store = self.open().await;
        let composition = Doubles(relay.clone());
        let observe = |event| match event {
            Event::Link {
                url,
                expires_at,
                offer_sha256,
            } => {
                assert_eq!(offer_sha256.len(), 64);
                assert!(url.contains(&format!("&offer_sha256={offer_sha256}&")));
                assert!(millis_left(&expires_at) > OFFER_MS - 60_000);
                relay.links.lock().unwrap().push(url);
            }
            Event::Relay(outcome) => relay.note(format!("relay {}", outcome.is_ok())),
            Event::Waiting(_) => panic!("first association cannot wait for withdrawal"),
            Event::Rejected(code) => relay.note(format!("rejected {code}")),
        };
        let stop = relay.stop.subscribe();
        let clock = Offset(&relay.behind);
        tokio::select! {
            result = associate(store, "Synthetic server", &clock, &composition, new_keys, stop, observe) => result,
            () = self.serve() => unreachable!(),
        }
    }

    async fn stored(&self) -> (String, Option<String>) {
        let store = self.open().await;
        let row = sqlx::query_as("SELECT hold, instance_id FROM server_space")
            .fetch_one(store.pool())
            .await
            .unwrap();
        store.close().await;
        row
    }
}

fn millis_left(date: &str) -> i64 {
    crate::connect::canonical::millis(date).unwrap() - SystemClock.now()
}

fn new_keys() -> Check<EncryptionKeys> {
    use crate::connect::sealed::SealedSuite;
    let suite = Suite::generate()?;
    Ok((suite.public_key().to_owned(), suite.export()?))
}

/// Clock of the space, that many milliseconds behind the relay.
struct Offset<'a>(&'a Mutex<i64>);

impl Clock for Offset<'_> {
    fn now(&self) -> i64 {
        // The delay is caught up by a second at each reading.
        let mut behind = self.0.lock().unwrap();
        *behind = (*behind - 1_000).max(0);
        SystemClock.now() - *behind
    }
}

/// What the relay does with the next poll.
enum Turn {
    Empty,
    /// The relay is unreachable.
    Down,
    /// Nothing happens until the space gives up.
    Silent,
    /// The device used another secret.
    WrongProof,
    Confirm,
    /// The instance is created, but its answer is lost.
    ConfirmLost,
    /// The relay refuses to create the instance.
    ConfirmRefused,
    /// The session of the offer is closed.
    Closed,
}

struct Bench {
    turns: Mutex<VecDeque<Turn>>,
    offer: Mutex<Value>,
    /// Links shown to the owner, whose device reads the last one.
    links: Mutex<Vec<String>>,
    request: Mutex<Value>,
    notes: Mutex<Vec<String>>,
    /// Receipt of the only instance.
    created: Mutex<Option<Value>>,
    behind: Mutex<i64>,
    stop: watch::Sender<bool>,
}

impl Bench {
    fn new(turns: impl IntoIterator<Item = Turn>) -> Arc<Self> {
        Arc::new(Self {
            turns: Mutex::new(turns.into_iter().collect()),
            offer: Mutex::default(),
            links: Mutex::default(),
            request: Mutex::default(),
            notes: Mutex::default(),
            created: Mutex::default(),
            behind: Mutex::default(),
            stop: watch::channel(false).0,
        })
    }

    fn note(&self, note: String) {
        self.notes.lock().unwrap().push(note);
    }

    fn notes(&self) -> Vec<String> {
        self.notes.lock().unwrap().clone()
    }

    /// Confirmation by the device, from the link alone.
    fn confirmation(&self, valid: bool) -> Value {
        let links = self.links.lock().unwrap();
        let (address, fragment) = links.last().unwrap().split_once('#').unwrap();
        assert_eq!(address, "https://relay.example/");
        let field = |name: &str| {
            let mut pairs = fragment.split('&').filter_map(|pair| pair.split_once('='));
            pairs.find(|(key, _)| *key == name).unwrap().1.to_owned()
        };
        let mut request = json!({"contract": CONTRACT, "type": "request",
            "request_id": "request-local", "account_id": "account-local",
            "operation": "association.confirm", "body": {
                "operation_id": "operation-local", "association_id": field("association_id"),
                "offer_sha256": field("offer_sha256"),
                "device_encryption_public_key": encode_key(&[4; 32])}});
        let secret = if valid {
            field("secret")
        } else {
            "other".into()
        };
        let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
        let proof = hmac::sign(&key, &association_transcript(&request).unwrap());
        let hex: String = proof.as_ref().iter().map(|b| format!("{b:02x}")).collect();
        request["body"]["confirmation_hmac"] = hex.into();
        request
    }

    /// Create the instance once, then return the same receipt.
    fn create(&self) -> Value {
        let (offer, request) = (self.offer.lock().unwrap(), self.request.lock().unwrap());
        let (machine, space) = (&offer["machine"], &offer["space"]);
        let actor = json!({"account_id": "account-local", "session_id": "session-local",
            "device_id": "device-local"});
        let mut rights = actor.clone();
        rights["instance_id"] = "instance-local".into();
        rights["generation"] = 1.into();
        rights["state"] = "granted".into();
        rights["permissions"] = json!(["server.read", "devices.manage"]);
        let now = timestamp(SystemClock.now()).unwrap();
        let mut created = self.created.lock().unwrap();
        let receipt = created.get_or_insert_with(|| {
            json!({
                "operation_id": "operation-local", "operation": "association.confirm",
                "actor": actor, "instance_id": "instance-local",
                "parameters_sha256": parameters_digest(&request).unwrap(),
                "state": "applied", "recorded_at": now, "completed_at": now, "failure": null,
                "result": {"rights": rights, "binding": {
                    "association_id": offer["association_id"],
                    "offer_sha256": request["body"]["offer_sha256"],
                    "account_id": "account-local", "machine_id": machine["machine_id"],
                    "space_id": space["space_id"], "instance_id": "instance-local",
                    "usage": "personal",
                    "machine_signing_public_key": machine["signing_public_key"],
                    "instance_signing_public_key": space["signing_public_key"],
                    "instance_encryption_public_key": space["encryption_public_key"]}}})
        });
        let answer = json!({"contract": CONTRACT, "type": "response",
            "request_id": request["request_id"], "account_id": "account-local",
            "operation": "association.confirm", "result": {"receipt": receipt, "replayed": false}});
        Message::new(answer).unwrap().value().clone()
    }

    /// `None` when nothing ever answers.
    fn reply(&self, request: RelayRequest<'_>) -> Option<Result<(u16, Value), TransportError>> {
        let body: Value = serde_json::from_slice(request.body).unwrap_or_default();
        // The relay never learns the secret of the link.
        for link in self.links.lock().unwrap().iter() {
            let secret = link.rsplit_once("secret=").unwrap().1;
            assert!(!String::from_utf8_lossy(request.body).contains(secret));
        }
        let now = SystemClock.now();
        Some(Ok(match request.route {
            Route::Support => (200, json!({"contracts": [CONTRACT]})),
            Route::OfferChallenge => (
                200,
                json!({"contract": CONTRACT, "challenge_id": "challenge-local",
                    "nonce": Secret::generate().unwrap().expose(),
                    "issued_at": timestamp(now).unwrap(),
                    "expires_at": timestamp(now + 60_000).unwrap()}),
            ),
            Route::OfferRegister
            | Route::ReplacementOffer {
                instance: "instance-local",
            } => {
                if matches!(request.route, Route::ReplacementOffer { .. }) {
                    self.note("replacement".into());
                }
                *self.offer.lock().unwrap() = body["offer"].clone();
                let reply = json!({"contract": CONTRACT,
                    "association_id": body["offer"]["association_id"],
                    "offer_sha256": body["offer_sha256"],
                    "offer_token": Secret::generate().unwrap().expose()});
                (201, reply)
            }
            Route::OfferPoll { .. } => {
                let mut turns = self.turns.lock().unwrap();
                let valid = match turns.front().expect("an unexpected poll") {
                    Turn::Empty => {
                        turns.pop_front();
                        return Some(Ok((204, Value::Null)));
                    }
                    Turn::Down => {
                        turns.pop_front();
                        return Some(Err(TransportError::Offline));
                    }
                    Turn::Closed => return Some(Ok((401, Value::Null))),
                    Turn::Silent => {
                        self.stop.send_replace(true);
                        return None;
                    }
                    Turn::WrongProof => false,
                    _ => true,
                };
                let message = self.confirmation(valid);
                *self.request.lock().unwrap() = message.clone();
                let delivery = json!({"contract": CONTRACT, "delivery_id": "delivery-local",
                    "message": message});
                (200, delivery)
            }
            Route::OfferDecision { .. } => {
                let turn = self.turns.lock().unwrap().pop_front().unwrap();
                assert_eq!(body["accepted"], !matches!(turn, Turn::WrongProof));
                match turn {
                    Turn::WrongProof | Turn::ConfirmRefused => (409, Value::Null),
                    Turn::ConfirmLost => {
                        self.create();
                        // The request to stop comes at the worst moment.
                        self.stop.send_replace(true);
                        return Some(Err(TransportError::Interrupted));
                    }
                    _ => (200, self.create()),
                }
            }
            _ => panic!("an offer opened another route"),
        }))
    }
}

struct Doubles(Arc<Bench>);

impl RelayTransport for Doubles {
    async fn send(&self, request: RelayRequest<'_>) -> Result<RelayReply, TransportError> {
        let (status, body) = match self.0.reply(request) {
            Some(reply) => reply?,
            None => std::future::pending().await,
        };
        let body = body.to_string().into_bytes();
        Ok(RelayReply { status, body })
    }
}

impl Composition for Doubles {
    type Relay = Self;
    type Suite = Suite;

    fn settings(&self, _: ActiveOwner) -> HostSettings {
        unreachable!("the association serves nothing")
    }
    fn relay(&self, origin: &RelayOrigin) -> Check<Self> {
        assert_eq!(origin.as_str(), ORIGIN);
        Ok(Self(self.0.clone()))
    }
    fn import(&self, private: &[u8; 32]) -> Check<Suite> {
        Suite::import(private)
    }
}

#[test]
fn a_confirmed_offer_is_recorded_then_bound_once_the_lock_is_free() {
    isolated(
        "a_confirmed_offer_is_recorded_then_bound_once_the_lock_is_free",
        async |site| {
            let relay = Bench::new([
                Turn::Empty,
                Turn::Down,
                Turn::WrongProof,
                Turn::Empty,
                Turn::Confirm,
            ]);
            assert_eq!(site.attempt(&relay).await.unwrap(), Outcome::Associated);
            let expected = ["relay false", "rejected integrity_failed", "relay true"];
            let mut notes = relay.notes();
            notes.sort();
            let mut expected = expected.map(str::to_owned);
            expected.sort();
            assert_eq!(notes, expected);
            assert_eq!(
                site.stored().await,
                ("none".into(), Some("instance-local".into()))
            );
            assert_eq!(site.bound.borrow().as_deref(), Some("instance-local"));

            // The service finds the pair that the offer announced.
            let store = site.open().await;
            let origin = RelayOrigin::parse(ORIGIN).unwrap();
            let (_, binding) = SpaceInstanceStore::resume(&store, &origin, "instance-local")
                .await
                .unwrap();
            keys::load(&store, Some(&binding), Suite::import)
                .await
                .unwrap();
            store.pool().close().await;
        },
    );
}

#[test]
fn a_lost_answer_of_the_host_is_finished_without_another_link() {
    isolated(
        "a_lost_answer_of_the_host_is_finished_without_another_link",
        async |site| {
            // As a stop between the recording and the binding.
            site.lost.replace([false; BIND_ATTEMPTS as usize].into());
            let relay = Bench::new([Turn::Confirm]);
            let error = site.attempt(&relay).await.unwrap_err();
            assert!(matches!(error, AssociateError::Unbound(_)), "{error}");
            assert_eq!(site.binds.get(), BIND_ATTEMPTS as usize);
            assert_eq!(*site.bound.borrow(), None);

            // The host then applies the binding, but its answer is lost once.
            site.lost.replace([true].into());
            let again = Bench::new([]);
            assert_eq!(site.attempt(&again).await.unwrap(), Outcome::Resumed);
            // Repeated once more, although the host already bound the space.
            assert_eq!(site.attempt(&again).await.unwrap(), Outcome::Resumed);
            assert!(again.links.lock().unwrap().is_empty());
            assert_eq!(site.bound.borrow().as_deref(), Some("instance-local"));
        },
    );
}

#[test]
fn a_stop_before_any_confirmation_leaves_nothing_and_the_next_offer_is_new() {
    isolated(
        "a_stop_before_any_confirmation_leaves_nothing_and_the_next_offer_is_new",
        async |site| {
            let relay = Bench::new([Turn::Empty, Turn::Silent]);
            let error = site.attempt(&relay).await.unwrap_err();
            assert!(matches!(error, AssociateError::Interrupted), "{error}");
            assert_eq!(site.stored().await, ("association".into(), None));
            let former = relay.offer.lock().unwrap().clone();

            let relay = Bench::new([Turn::Confirm]);
            assert_eq!(site.attempt(&relay).await.unwrap(), Outcome::Associated);
            let offer = relay.offer.lock().unwrap().clone();
            assert_ne!(offer["association_id"], former["association_id"]);
            for key in ["signing_public_key", "encryption_public_key"] {
                assert_ne!(offer["space"][key], former["space"][key]);
            }
            assert_eq!(offer["machine"], former["machine"]);
        },
    );
}

#[test]
fn an_accepted_confirmation_is_finished_despite_a_stop_and_a_lost_answer() {
    isolated(
        "an_accepted_confirmation_is_finished_despite_a_stop_and_a_lost_answer",
        async |site| {
            let relay = Bench::new([Turn::ConfirmLost, Turn::Down, Turn::Confirm]);
            assert_eq!(site.attempt(&relay).await.unwrap(), Outcome::Associated);
            assert!(*relay.stop.borrow());
        },
    );
}

#[test]
fn a_clock_slightly_behind_the_relay_does_not_lose_the_instance() {
    isolated(
        "a_clock_slightly_behind_the_relay_does_not_lose_the_instance",
        async |site| {
            let relay = Bench::new((0..40).map(|_| Turn::Confirm));
            *relay.behind.lock().unwrap() = 20_000;
            assert_eq!(site.attempt(&relay).await.unwrap(), Outcome::Associated);
            assert!(relay.turns.lock().unwrap().len() < 39, "nothing was behind");
        },
    );
}

#[test]
fn a_closed_offer_a_refusal_and_an_unknown_result_are_told_apart() {
    isolated(
        "a_closed_offer_a_refusal_and_an_unknown_result_are_told_apart",
        async |site| {
            let relay = Bench::new([Turn::Closed]);
            let error = site.attempt(&relay).await.unwrap_err();
            assert!(matches!(error, AssociateError::Expired), "{error}");

            let relay = Bench::new((0..11).map(|_| Turn::WrongProof));
            let error = site.attempt(&relay).await.unwrap_err();
            assert!(matches!(error, AssociateError::Expired), "{error}");
            assert_eq!(relay.notes().len(), 10);

            let relay = Bench::new([Turn::ConfirmRefused]);
            let error = site.attempt(&relay).await.unwrap_err();
            assert!(matches!(error, AssociateError::Refused(_)), "{error}");

            // The refused session proves nothing about the lost answer.
            let relay = Bench::new([Turn::ConfirmLost, Turn::Closed]);
            let error = site.attempt(&relay).await.unwrap_err();
            assert!(matches!(error, AssociateError::Unsettled(_)), "{error}");
            assert_eq!(site.stored().await, ("association".into(), None));
            assert_eq!(site.binds.get(), 0);
        },
    );
}

#[test]
fn a_space_that_could_not_record_the_instance_never_creates_an_offer() {
    isolated(
        "a_space_that_could_not_record_the_instance_never_creates_an_offer",
        async |site| {
            let refused = async |code: &str| {
                let relay = Bench::new([]);
                let error = site.attempt(&relay).await.unwrap_err();
                assert!(matches!(error, AssociateError::Refused(_)), "{error}");
                assert_eq!(error.code(), code);
                assert!(relay.offer.lock().unwrap().is_null());
            };
            let account = json!({"relayOrigin": ORIGIN, "accountId": "account-local"});
            site.write_policy(&account, None);
            refused("already_associated").await;
            site.write_policy(&Value::Null, Some("associationRequired"));

            // The host knows an instance that this database lost.
            site.bound.replace(Some("instance-former".into()));
            refused("already_associated").await;
            site.bound.replace(None);

            let store = site.open().await;
            sqlx::query("UPDATE server_space SET hold = 'restore'")
                .execute(store.pool())
                .await
                .unwrap();
            store.close().await;
            // Opening the store again would look for the restoration itself.
            let key = SpaceKey::from_credentials(&site.state).unwrap();
            let store = SpaceStore::open(site.lock(), key).await.unwrap();
            let relay = Bench::new([]);
            let composition = Doubles(relay.clone());
            let error = tokio::select! {
                result = associate(store, "Synthetic server", &SystemClock, &composition,
                    new_keys, relay.stop.subscribe(), |_| {}) => result.unwrap_err(),
                () = site.serve() => unreachable!(),
            };
            assert_eq!(error.code(), "SPACE_ADMISSION_CLOSED");
            assert!(relay.offer.lock().unwrap().is_null());
        },
    );
}

#[test]
fn an_in_place_restore_signs_a_distinct_offer_and_stays_held_until_confirmation() {
    isolated(
        "an_in_place_restore_signs_a_distinct_offer_and_stays_held_until_confirmation",
        async |site| {
            let first = Bench::new([Turn::Confirm]);
            site.attempt(&first).await.unwrap();
            let backup = site.state.join("backup");
            crate::recovery::back_up(site.lock(), &backup)
                .await
                .unwrap();
            crate::recovery::restore(site.lock(), &backup)
                .await
                .unwrap();
            let store = site.open().await;
            let relay = Bench::new([Turn::Silent]);
            let composition = Doubles(relay.clone());
            let observe = |event| {
                if let Event::Link { url, .. } = event {
                    relay.links.lock().unwrap().push(url);
                }
            };
            let result = tokio::select! {
                result = prepare(&store, Offer::Restored("Synthetic server"), &SystemClock, &composition,
                    new_keys, relay.stop.subscribe(), &observe) => result,
                () = site.serve() => unreachable!(),
            };
            assert!(matches!(result, Err(AssociateError::Interrupted)));
            assert_eq!(relay.notes(), ["replacement"]);
            assert_ne!(
                relay.offer.lock().unwrap()["space"]["signing_public_key"],
                first.offer.lock().unwrap()["space"]["signing_public_key"]
            );
            store.close().await;
            assert_eq!(site.stored().await, ("restore".into(), None));
            assert_eq!(site.binds.get(), 1);
        },
    );
}
