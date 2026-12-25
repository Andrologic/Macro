//! The service in its own process, with real signals and a real notification
//! socket. Each test starts this test binary again as the service, with the settings
//! and the HPKE of the installed command. The device seals with AWS-LC. The host,
//! the relay, the clock and the owner of the policy file are doubles.
use super::*;
use crate::{
    connect::{
        canonical::millis,
        personal::tests::{origin, Relay, Site, TestClock},
        transport::{RelayReply, RelayRequest, Route, TransportError},
    },
    identity::{effective_uid, SpaceContext},
    recovery::resume_and_open,
    support::A,
    vault::SpaceKey,
};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::atomic::AtomicI64,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::{UnixDatagram, UnixListener, UnixStream},
    sync::mpsc,
};

/// State directory of the installation, only given to the started process.
const STATE: &str = "MACRO_SERVER_TEST_SERVICE";
const LIMIT: Duration = Duration::from_secs(30);

async fn until<T>(what: &str, mut found: impl FnMut() -> Option<T>) -> T {
    let search = async {
        loop {
            if let Some(value) = found() {
                return value;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    let result = tokio::time::timeout(LIMIT, search).await;
    result.unwrap_or_else(|_| panic!("timeout: {what}"))
}

/// Never let the other process read half of a file.
fn put(path: &Path, value: &Value) {
    let new = path.with_extension("new");
    fs::write(&new, value.to_string()).unwrap();
    fs::rename(new, path).unwrap();
}

fn take(path: &Path) -> Option<Value> {
    let contents = fs::read(path).ok()?;
    fs::remove_file(path).unwrap();
    Some(serde_json::from_slice(&contents).unwrap())
}

/// Relay whose deliveries and answers pass through files. An answer is held
/// until the test releases it.
struct FileRelay {
    relay: Relay,
    state: PathBuf,
}

impl RelayTransport for FileRelay {
    async fn send(&self, request: RelayRequest<'_>) -> Result<RelayReply, TransportError> {
        // The withdrawal of the relay is a file, so that a test can change it.
        if let Some(state) = take(&self.state.join("revoked")) {
            let mut withdrawal = self.relay.withdrawal.lock().unwrap();
            withdrawal.refused = true;
            withdrawal.revoked = state != json!(false);
            withdrawal.deleted = state["deleted"].as_bool();
        }
        let confirming = matches!(request.route, Route::RevocationChallenge { .. })
            && self.state.join("confirmation-lost").exists();
        if confirming && self.state.join("withdrawn").exists() {
            return Err(TransportError::Interrupted);
        }
        match request.route {
            Route::SessionOpen { .. } => put(&self.state.join("session"), &json!(true)),
            Route::Poll { .. } => {
                let delivery = take(&self.state.join("delivery"));
                self.relay.deliveries.lock().unwrap().extend(delivery);
            }
            Route::Result { .. } => {
                put(&self.state.join("held"), &json!(true));
                until("release", || take(&self.state.join("release"))).await;
                let answer = serde_json::from_slice(request.body).unwrap();
                put(&self.state.join("answer"), &answer);
            }
            _ => {}
        }
        self.relay.send(request).await
    }
}

struct Doubles {
    clock: TestClock,
    state: PathBuf,
    answers: mpsc::UnboundedSender<Value>,
}

impl Composition for Doubles {
    type Relay = FileRelay;
    type Suite = Suite;

    fn discover(&self, space: &ServerSpaceId) -> impl Future<Output = Check<ActiveOwner>> {
        let socket = self.state.join("host.sock");
        async move { ActiveOwner::discover_at(space, &socket).await }
    }
    fn retire(&self, owner: &ActiveOwner, account_id: &str) -> impl Future<Output = Check> {
        let socket = self.state.join("host.sock");
        async move { owner.retire_at(account_id, &socket).await }
    }
    fn settings(&self, owner: ActiveOwner) -> HostSettings {
        Installed.settings(owner)
    }
    fn relay(&self, origin: &RelayOrigin) -> Check<FileRelay> {
        assert_eq!(origin.as_str(), self::origin().as_str());
        Ok(FileRelay {
            relay: Relay::new(self.clock.clone(), self.answers.clone()),
            state: self.state.clone(),
        })
    }
    fn import(&self, private: &[u8; 32]) -> Check<Suite> {
        Installed.import(private)
    }
}

#[tokio::test]
#[ignore = "started as a separate process by the other tests"]
async fn service_process() {
    let Some(state) = env::var_os(STATE).map(PathBuf::from) else {
        return;
    };
    let root = state.join("spaces").join(A);
    // SQLite may close its last connection after the previous owner returned.
    let space = until("lock", || {
        let id = ServerSpaceId::parse(A).unwrap();
        let context = SpaceContext::open(id, root.clone(), effective_uid()).unwrap();
        context.lock().ok()
    })
    .await;
    let key = SpaceKey::from_credentials(root.parent().unwrap()).unwrap();
    let store = resume_and_open(space, key).await.unwrap();

    // The constructor of this gate also writes an open policy. Keep the real one.
    let file = state.join("policy").join(format!("{A}.json"));
    let contents = fs::read(&file).unwrap();
    let written: Value = serde_json::from_slice(&contents).unwrap();
    let account = written["account"]["accountId"].as_str().unwrap();
    let policy = PolicyGate::for_local_owner(&store, &origin(), account);
    fs::write(&file, contents).unwrap();

    let clock = TestClock(Arc::new(AtomicI64::new(
        millis("2026-01-10T07:01:00Z").unwrap(),
    )));
    let (answers, _kept) = mpsc::unbounded_channel();
    let doubles = Doubles {
        clock: clock.clone(),
        state,
        answers,
    };
    let withdrawn = doubles.state.join("withdrawn");
    let observe = move |event| {
        if matches!(event, Event::Withdrawn) {
            put(&withdrawn, &json!(true));
        }
        eprintln!("event {event:?}");
    };
    if let Err(error) = serve_under(Ok(policy), store, clock, doubles, observe).await {
        panic!("ended {} {:?}", error.code(), error.outlook());
    }
}

/// Killed if the test fails before its end.
struct Process(Child);

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Process {
    fn terminate(&self) {
        // SAFETY: this child was not waited for yet, so its PID is still its own.
        let sent = unsafe { libc::kill(self.0.id() as libc::pid_t, libc::SIGTERM) };
        assert_eq!(sent, 0);
    }

    fn running(&mut self) -> bool {
        self.0.try_wait().unwrap().is_none()
    }

    /// `None` after a clean stop, or what the process printed.
    async fn ended(mut self, machine: &Machine) -> Option<String> {
        let status = until("end of the process", || self.0.try_wait().unwrap()).await;
        let printed = fs::read_to_string(machine.state.join("printed")).unwrap();
        // The default action of a signal would leave no exit code.
        let code = status.code();
        assert!(matches!(code, Some(0 | 101)), "{status}: {printed}");
        (code != Some(0)).then_some(printed)
    }
}

/// systemd and the host, around one installed space that no process holds.
struct Machine {
    state: PathBuf,
    notifications: UnixDatagram,
    host: UnixListener,
    identity: Value,
}

impl Machine {
    fn new(site: &Site) -> Self {
        // Writes the open policy.
        drop(site.policy());
        let state = site.spaces.path().to_owned();
        let binding = &site.desktop.binding;
        Self {
            notifications: UnixDatagram::bind(state.join("notify.sock")).unwrap(),
            host: UnixListener::bind(state.join("host.sock")).unwrap(),
            identity: json!({
                "machineId": binding.machine_id, "publicKey": binding.machine_signing_public_key,
                "spaceId": A, "kind": "owner", "state": "active",
                "instanceId": binding.instance_id, "relayOrigin": origin().as_str(),
            }),
            state,
        }
    }

    fn start(&self) -> Process {
        let name = "connect::service::tests::service_process";
        let printed = fs::File::create(self.state.join("printed")).unwrap();
        let child = Command::new(env::current_exe().unwrap())
            .args(["--exact", name, "--ignored", "--nocapture"])
            .env(STATE, &self.state)
            .env("NOTIFY_SOCKET", self.state.join("notify.sock"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(printed)
            .spawn()
            .unwrap();
        Process(child)
    }

    async fn notified(&self) -> String {
        let mut buffer = [0; 256];
        let received = tokio::time::timeout(LIMIT, self.notifications.recv(&mut buffer)).await;
        let length = received.expect("no notification").unwrap();
        String::from_utf8(buffer[..length].to_vec()).unwrap()
    }

    async fn ready(&self) {
        let first = self.notified().await;
        assert!(first.starts_with("READY=1\n"), "{first}");
        assert!(first.contains("Not connected to the relay"), "{first}");
        assert!(!self.state.join("session").exists());
    }

    /// Read the next request. Like the real host, called only after `READY=1`.
    async fn asked(&self) -> (BufReader<UnixStream>, Value) {
        let (stream, request) = self.received().await;
        assert_eq!(request["op"], "space.self");
        (stream, request)
    }

    async fn received(&self) -> (BufReader<UnixStream>, Value) {
        let accepted = tokio::time::timeout(LIMIT, self.host.accept()).await;
        let mut stream = BufReader::new(accepted.expect("no request").unwrap().0);
        let mut line = String::new();
        stream.read_line(&mut line).await.unwrap();
        let request: Value = serde_json::from_str(&line).unwrap();
        (stream, request)
    }

    async fn identify(&self) {
        let (mut stream, request) = self.asked().await;
        let id = &request["operationId"];
        let answer = json!({ "v": 1, "operationId": id, "result": self.identity });
        let line = format!("{answer}\n");
        stream.get_mut().write_all(line.as_bytes()).await.unwrap();
    }

    fn change_policy(&self, change: impl FnOnce(&mut Value)) {
        let file = self.state.join("policy").join(format!("{A}.json"));
        let mut policy = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        change(&mut policy);
        // Replaced in one step, as the host does.
        let new = file.with_extension("new");
        fs::write(&new, policy.to_string()).unwrap();
        crate::support::set_mode(&new, 0o640);
        fs::rename(new, file).unwrap();
    }
}

/// Close the storage of the test, so that only the process may hold the space.
async fn release(site: Site) -> (Machine, crate::support::Spaces, Client) {
    let machine = Machine::new(&site);
    let store = Arc::try_unwrap(site.store).unwrap();
    store.close().await;
    (machine, site.spaces, site.desktop)
}

type Client = crate::connect::personal::tests::Desktop;

#[tokio::test]
async fn sigterm_finishes_the_delivery_and_leaves_a_space_that_restarts() {
    let (machine, _spaces, mut desktop) = release(Site::new().await).await;
    let mut process = machine.start();
    // The host answers nobody before this message.
    machine.ready().await;
    let (mut stream, _) = machine.asked().await;
    let busy = b"{\"v\":1,\"code\":\"HOST_BUSY\"}\n";
    stream.get_mut().write_all(busy).await.unwrap();
    machine.identify().await;
    assert_eq!(machine.notified().await, "STATUS=Connected to the relay.");
    until("session", || take(&machine.state.join("session"))).await;

    let relay = desktop.relay.clone();
    let exchange = async {
        let delivery = until("sealed request", || {
            relay.deliveries.lock().unwrap().pop_front()
        });
        put(&machine.state.join("delivery"), &delivery.await);
        until("held answer", || take(&machine.state.join("held"))).await;

        process.terminate();
        let stopping = machine.notified().await;
        assert!(stopping.starts_with("STOPPING=1\n"), "{stopping}");
        // The stop is known, but the answer is not delivered yet.
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(process.running());
        assert!(!machine.state.join("answer").exists());

        put(&machine.state.join("release"), &json!(true));
        let answer = until("answer", || take(&machine.state.join("answer"))).await;
        relay.answers.send(answer).unwrap();
    };
    let (inventory, ()) = tokio::join!(desktop.call("inventory.read", json!({})), exchange);
    assert_eq!(inventory.unwrap()["server_label"], server_label());
    assert_eq!(process.ended(&machine).await, None);
    assert_eq!(machine.notified().await, "STOPPING=1");

    // Another process takes the space again. It is stopped while the host is
    // silent, before any exchange with the relay.
    let process = machine.start();
    machine.ready().await;
    let _silent = machine.asked().await;
    process.terminate();
    assert!(machine.notified().await.starts_with("STOPPING=1\n"));
    assert_eq!(process.ended(&machine).await, None);
    assert_eq!(machine.notified().await, "STOPPING=1");
    assert!(!machine.state.join("session").exists());
}

#[tokio::test]
async fn a_new_policy_asks_for_a_restart_and_a_closed_one_is_never_ready() {
    let (machine, _spaces, _desktop) = release(Site::new().await).await;
    let process = machine.start();
    machine.ready().await;
    machine.identify().await;
    assert_eq!(machine.notified().await, "STATUS=Connected to the relay.");
    // Suspended then opened again between two checks.
    machine.change_policy(|policy| policy["revision"] = 4.into());
    let printed = process.ended(&machine).await.unwrap();
    assert!(printed.contains("ended forbidden Temporary"), "{printed}");
    while machine.notified().await != "STOPPING=1" {}
    until("session", || take(&machine.state.join("session"))).await;

    let process = machine.start();
    machine.ready().await;
    // The host now names another instance than the association.
    let (mut stream, request) = machine.asked().await;
    let mut other = machine.identity.clone();
    other["instanceId"] = "instance-other-01".into();
    let id = &request["operationId"];
    let line = format!(
        "{}\n",
        json!({ "v": 1, "operationId": id, "result": other })
    );
    stream.get_mut().write_all(line.as_bytes()).await.unwrap();
    let printed = process.ended(&machine).await.unwrap();
    let refused = "ended SPACE_STORAGE_INVALID Permanent";
    assert!(printed.contains(refused), "{printed}");
    assert_eq!(machine.notified().await, "STOPPING=1");

    for (field, value, refused) in [
        (
            "reason",
            "suspended",
            "ended SPACE_ADMISSION_CLOSED Permanent",
        ),
        ("kind", "guest", "ended capability_unavailable Unsupported"),
    ] {
        machine.change_policy(|policy| {
            let closed = field == "reason";
            policy["admission"] = if closed { "closed" } else { "open" }.into();
            policy["reason"] = Value::Null;
            policy[field] = value.into();
        });
        let printed = machine.start().ended(&machine).await.unwrap();
        assert!(printed.contains(refused), "{printed}");
        // The first and only message: the unit never became active.
        assert_eq!(machine.notified().await, "STOPPING=1");
    }
    assert!(!machine.state.join("session").exists());
}

#[tokio::test]
async fn a_withdrawn_space_confirms_its_stop_even_after_a_crash_then_stays_closed() {
    const STATUS: &str = "STATUS=Access withdrawn. Confirming the stop to the relay.";
    let (machine, _spaces, _desktop) = release(Site::new().await).await;
    let mark = |name: &str| put(&machine.state.join(name), &json!(true));
    mark("confirmation-lost");
    let mut process = machine.start();
    machine.ready().await;
    machine.identify().await;
    assert_eq!(machine.notified().await, "STATUS=Connected to the relay.");
    mark("revoked");
    assert_eq!(machine.notified().await, STATUS);
    // Closed, but the relay does not receive the confirmation: it goes on.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert!(process.running());
    process.0.kill().unwrap();
    drop(process);

    // The next start serves nothing. It only confirms.
    fs::remove_file(machine.state.join("confirmation-lost")).unwrap();
    let _ = fs::remove_file(machine.state.join("session"));
    for _ in 0..2 {
        mark("revoked");
        let process = machine.start();
        assert_eq!(machine.notified().await, format!("READY=1\n{STATUS}"));
        machine.identify().await;
        let printed = process.ended(&machine).await.unwrap();
        assert!(printed.contains("event Acknowledged"), "{printed}");
        assert!(!printed.contains("event Resumed"), "{printed}");
        assert!(
            printed.contains("ended instance_revoked Permanent"),
            "{printed}"
        );
        assert_eq!(machine.notified().await, "STOPPING=1");
        assert!(!machine.state.join("session").exists());
    }
}

/// The host may be busy, may stop the process before answering, or may already be
/// done. A revocation alone never reaches it: see the previous test, whose relay
/// cannot tell, and the first start here, whose relay denies the deletion.
#[tokio::test]
async fn only_a_confirmed_deletion_of_the_account_asks_the_host_to_withdraw_the_space() {
    let (machine, _spaces, desktop) = release(Site::new().await).await;
    let revoked = |deleted: bool| {
        let state = json!({ "deleted": deleted });
        put(&machine.state.join("revoked"), &state);
    };
    let silent = async || {
        let asked = tokio::time::timeout(Duration::from_millis(200), machine.host.accept());
        assert!(asked.await.is_err(), "the host was asked");
    };
    // The queue of notifications is short: read them.
    let started = async || while !machine.notified().await.starts_with("READY=1") {};
    let process = machine.start();
    machine.ready().await;
    machine.identify().await;
    revoked(false);
    let printed = process.ended(&machine).await.unwrap();
    assert!(
        printed.contains("ended instance_revoked Permanent"),
        "{printed}"
    );
    silent().await;

    let expected = json!({ "v": 1, "op": "space.retire", "reason": "accountDeleted",
        "accountId": desktop.binding.account_id, "instanceId": desktop.binding.instance_id });
    let retirement = async || {
        let (stream, mut request) = machine.received().await;
        let id = request.as_object_mut().unwrap().remove("operationId");
        assert_eq!(request, expected);
        (stream, id.unwrap())
    };
    // The account is deleted later: the next start learns it.
    revoked(true);
    let process = machine.start();
    started().await;
    machine.identify().await;
    let (mut stream, _) = retirement().await;
    let busy = b"{\"v\":1,\"code\":\"HOST_SYSTEM_FAILED\"}\n";
    stream.get_mut().write_all(busy).await.unwrap();
    // Asked again. The host records the request, then stops the unit first.
    let (_unanswered, _) = retirement().await;
    process.terminate();
    assert_eq!(process.ended(&machine).await, None);

    revoked(true);
    let process = machine.start();
    started().await;
    machine.identify().await;
    let (mut stream, id) = retirement().await;
    let answer = json!({ "v": 1, "operationId": id,
        "result": { "spaceId": A, "state": "retired", "purgeAfterMs": 1 } });
    let line = format!("{answer}\n");
    stream.get_mut().write_all(line.as_bytes()).await.unwrap();
    let printed = process.ended(&machine).await.unwrap();
    assert!(printed.contains("event AccountDeleted"), "{printed}");
    assert!(
        printed.contains("ended account_deleted Permanent"),
        "{printed}"
    );
    silent().await;
}

/// The same deletion, learnt while the space is working.
#[tokio::test]
async fn a_deletion_learnt_by_a_running_space_reaches_the_host_after_the_closure() {
    let (machine, _spaces, _desktop) = release(Site::new().await).await;
    let process = machine.start();
    machine.ready().await;
    machine.identify().await;
    assert_eq!(machine.notified().await, "STATUS=Connected to the relay.");
    put(&machine.state.join("revoked"), &json!({ "deleted": true }));
    let (_stream, request) = machine.received().await;
    assert_eq!(request["op"], "space.retire");
    let printed = fs::read_to_string(machine.state.join("printed")).unwrap();
    let order = [
        "event Withdrawn",
        "event Acknowledged",
        "event AccountDeleted",
    ]
    .map(|event| printed.find(event).unwrap());
    assert!(order.is_sorted(), "{printed}");
    process.terminate();
    assert_eq!(process.ended(&machine).await, None);
}

#[tokio::test]
async fn failed_readiness_never_contacts_the_host_or_relay() {
    let (machine, _spaces, _desktop) = release(Site::new().await).await;
    fs::remove_file(machine.state.join("notify.sock")).unwrap();
    let printed = machine.start().ended(&machine).await.unwrap();
    assert!(
        printed.contains("ended SPACE_SYSTEM_FAILED Temporary"),
        "{printed}"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), machine.host.accept())
            .await
            .is_err()
    );
    assert!(!machine.state.join("session").exists());
}

#[test]
fn the_installed_server_only_reaches_the_relay_of_the_host_with_its_own_key() {
    let installed = qualified().unwrap();
    assert!(installed.relay(&origin()).is_ok());
    let suite = Suite::generate().unwrap();
    let imported = installed.import(&suite.export().unwrap()).unwrap();
    assert_eq!(imported.public_key(), suite.public_key());
}

#[test]
fn an_unusable_machine_name_does_not_close_the_space() {
    assert!(is_label(&server_label()));
    assert_eq!(label_of(Some("atelier\n".into())), "atelier");
    for name in [None, Some("\n"), Some("/home/demo")] {
        assert_eq!(label_of(name.map(Into::into)), "Macro Server");
    }
    assert_eq!(label_of(Some("a".repeat(121))), "Macro Server");
}

#[test]
fn only_a_cause_that_can_pass_asks_for_a_restart() {
    let refused = |code| ServiceError::Refused(ReopenError::Refused(Code(code)));
    let ended = |code| ServiceError::Interrupted(Code(code));
    let io = || io::Error::other("synthetic");
    for (error, outlook) in [
        (refused("capability_unavailable"), Outlook::Unsupported),
        (refused("forbidden"), Outlook::Permanent),
        (refused("identity_mismatch"), Outlook::Permanent),
        (ended("forbidden"), Outlook::Temporary),
        (ended("unavailable"), Outlook::Temporary),
        (ended("revocations_pending"), Outlook::Temporary),
        (ended("session_revoked"), Outlook::Permanent),
        (AdmissionError::Held.into(), Outlook::Permanent),
        (
            SpaceError::Database(sqlx::Error::PoolTimedOut).into(),
            Outlook::Temporary,
        ),
        (ServiceError::System("synthetic", io()), Outlook::Temporary),
    ] {
        assert_eq!(error.outlook(), outlook, "{error:?}");
    }
}
