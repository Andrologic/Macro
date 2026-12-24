//! A real space, restored from a real backup, with its real lock, vault and
//! policy file. The host is a double behind a real Unix socket, and the relay a
//! double here. `recovery::tests::relay` and `host::service::tests::relay` run the
//! same sequence against the local test relay.
use super::*;
use crate::{
    connect::{
        association_store::tests::{
            confirm_owner, confirm_replacement, installed_space, restart_owner,
        },
        store::SpaceInstanceStore,
        test_hpke::Suite,
    },
    identity::{effective_uid, ContextError, SpaceContext},
    recovery::{back_up, restore, resume_and_open},
    support::Spaces,
    vault::SpaceKey,
};
use serde_json::Value;
use std::{
    cell::{Cell, RefCell},
    path::PathBuf,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::UnixListener,
};

const ORIGIN: &str = "https://relay.example";
const HOUR: i64 = 3_600_000;

pub(crate) struct Wall;
impl Clock for Wall {
    fn now(&self) -> i64 {
        crate::connect::service::SystemClock.now()
    }
}

/// Children started by parallel tests may briefly hold a copy of a closed lock.
fn lock(context: &SpaceContext) -> crate::lock::LockedSpace {
    let started = Instant::now();
    loop {
        match context.clone().lock() {
            Err(ContextError::Locked) if started.elapsed() < Duration::from_secs(1) => {
                std::thread::sleep(Duration::from_millis(5));
            }
            result => return result.unwrap(),
        }
    }
}

pub(crate) async fn reopen(context: &SpaceContext) -> SpaceStore {
    let key = SpaceKey::from_credentials(context.root().parent().unwrap()).unwrap();
    resume_and_open(lock(context), key).await.unwrap()
}

/// Back the space up, then restore it in place.
pub(crate) async fn restored(state: &Spaces, store: SpaceStore) -> SpaceStore {
    let context = store.space().context().clone();
    store.close().await;
    let backup = state.path().join("backup");
    back_up(lock(&context), &backup).await.unwrap();
    restore(lock(&context), &backup).await.unwrap();
    reopen(&context).await
}

pub(crate) async fn new_keys(store: &SpaceStore) -> (SigningKey, Suite) {
    let suite = Suite::generate().unwrap();
    let signing = keys::initialize(store, &suite.export().unwrap())
        .await
        .unwrap();
    (signing, suite)
}

/// Host that knows one space of this user. It answers one request at a time.
pub(crate) struct FakeHost {
    _directory: tempfile::TempDir,
    path: PathBuf,
    listener: UnixListener,
    context: SpaceContext,
    origin: RelayOrigin,
    machine_id: String,
    public_key: String,
    pub(crate) instance: RefCell<Option<String>>,
    pub(crate) calls: RefCell<Vec<String>>,
    /// Next request of this kind whose answer is lost, and whether it took effect.
    lose: Cell<Option<(&'static str, bool)>>,
}

impl FakeHost {
    pub(crate) fn new(
        store: &SpaceStore,
        origin: &RelayOrigin,
        machine: (&str, &str),
        instance: Option<&str>,
    ) -> Self {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("host.sock");
        Self {
            listener: UnixListener::bind(&path).unwrap(),
            path,
            _directory: directory,
            context: store.space().context().clone(),
            origin: origin.clone(),
            machine_id: machine.0.into(),
            public_key: machine.1.into(),
            instance: RefCell::new(instance.map(Into::into)),
            calls: RefCell::default(),
            lose: Cell::new(None),
        }
    }

    /// Run the sequence. `attested` decides whether the relay confirms that the
    /// second instance replaces the first.
    pub(crate) async fn resume(
        &self,
        store: SpaceStore,
        associated: &Associated,
        relay: &impl RecoveryRelay,
        attested: impl AsyncFn(&str, &str) -> bool,
    ) -> Result<Outcome, ResumeError> {
        self.calls.borrow_mut().clear();
        let account = &associated.binding().account_id;
        let gate = PolicyGate::for_local_owner(&store, &self.origin, account);
        let host = HostSocket {
            path: &self.path,
            uid: effective_uid(),
        };
        tokio::select! {
            result = resume_under(gate, host, store, associated, relay, &Wall, Suite::import) => result,
            () = self.serve(attested) => unreachable!(),
        }
    }

    pub(crate) fn called(&self) -> String {
        self.calls.borrow().join(" ")
    }

    async fn serve(&self, attested: impl AsyncFn(&str, &str) -> bool) {
        loop {
            let (stream, _) = self.listener.accept().await.unwrap();
            let mut reader = BufReader::new(stream);
            let mut line = String::new();
            reader.read_line(&mut line).await.unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            let kind = request["op"].as_str().unwrap();
            self.calls.borrow_mut().push(kind.into());
            let lost = self.lose.get().filter(|(lost, _)| *lost == kind);
            if lost.is_some() {
                self.lose.set(None);
            }
            if lost.is_some_and(|(_, applied)| !applied) {
                continue;
            }
            let answer = match self.answer(kind, &request, &attested).await {
                Ok(result) => json!({"v":1, "operationId":request["operationId"], "result":result}),
                Err(code) => json!({"v":1, "code":code}),
            };
            if lost.is_none() {
                let answer = format!("{answer}\n");
                reader.get_mut().write_all(answer.as_bytes()).await.unwrap();
            }
        }
    }

    async fn answer(
        &self,
        kind: &str,
        request: &Value,
        attested: &impl AsyncFn(&str, &str) -> bool,
    ) -> Result<Value, &'static str> {
        let known = self.instance.borrow().clone();
        let space = self.context.space_id().as_str();
        let new = request["instanceId"].as_str().unwrap_or_default();
        match (kind, known.as_deref()) {
            ("space.self", known) => {
                let state = known.map_or("associating", |_| "active");
                return Ok(
                    json!({"machineId":self.machine_id, "publicKey":self.public_key,
                    "spaceId":space, "kind":"owner", "state":state, "instanceId":known,
                    "relayOrigin":self.origin.as_str()}),
                );
            }
            ("space.replace", Some(former)) => {
                if former != new && !attested(former, new).await {
                    return Err("PROOF_REFUSED");
                }
            }
            ("space.bind", known) => {
                if known.is_some_and(|known| known != new) {
                    return Err("SPACE_IDENTITY_MISMATCH");
                }
                // The host starts the unit before it answers.
                drop(lock(&self.context));
            }
            _ => return Err("SPACE_IDENTITY_MISMATCH"),
        }
        self.instance.replace(Some(new.into()));
        Ok(json!({"spaceId":space, "instanceId":new}))
    }
}

struct FakeRelay {
    state: RefCell<Check<RelayState>>,
    asked: Cell<usize>,
}

impl RecoveryRelay for FakeRelay {
    async fn state(
        &self,
        key: &SigningKey,
        new: &Binding,
        _: &[FormerInstance],
    ) -> Check<RelayState> {
        assert_eq!(key.public_key(), new.instance_signing_public_key);
        self.asked.set(self.asked.get() + 1);
        self.state.borrow().clone()
    }

    async fn replacement(&self, _: &SigningKey, _: &Binding, _: &str) -> Check<Vec<u8>> {
        Ok(b"synthetic proof".to_vec())
    }
}

/// Restored space whose new instance is confirmed, but not recorded.
struct Case {
    _state: Spaces,
    context: SpaceContext,
    store: Option<SpaceStore>,
    former: String,
    new: Associated,
    host: FakeHost,
    relay: FakeRelay,
}

impl Case {
    async fn new() -> Self {
        let (state, store) = installed_space().await;
        let origin = RelayOrigin::parse(ORIGIN).unwrap();
        let (key, suite) = new_keys(&store).await;
        let former = confirm_owner([key.public_key(), suite.public_key().into()], [4; 32]);
        let store = restart_owner(store, &origin, &former, Wall.now()).await;
        let store = restored(&state, store).await;
        let (key, suite) = new_keys(&store).await;
        let new = confirm_replacement([key.public_key(), suite.public_key().into()]);
        let binding = new.binding();
        let former = former.binding().instance_id.clone();
        assert_ne!(former, binding.instance_id);
        let machine = (&*binding.machine_id, &*binding.machine_signing_public_key);
        let host = FakeHost::new(&store, &origin, machine, Some(&former));
        let recorded = millis(&new.receipt().recorded_at).unwrap();
        let relay = FakeRelay {
            state: RefCell::new(Ok(RelayState {
                observed_at_ms: recorded + 1_000,
                account_id: binding.account_id.clone(),
                instance_id: binding.instance_id.clone(),
                rights_generation: new.rights().generation,
                rights_validated_at_ms: recorded,
                former: vec![(
                    former.clone(),
                    FormerState::Revoked {
                        at_ms: recorded - HOUR,
                    },
                )],
            })),
            asked: Cell::new(0),
        };
        Self {
            context: store.space().context().clone(),
            _state: state,
            store: Some(store),
            former,
            new,
            host,
            relay,
        }
    }

    async fn resume(&mut self, attested: bool) -> Result<Outcome, ResumeError> {
        let store = match self.store.take() {
            Some(store) => store,
            None => reopen(&self.context).await,
        };
        self.host
            .resume(store, &self.new, &self.relay, async |_, _| attested)
            .await
    }

    async fn refused(&mut self, attested: bool, code: &str) {
        let error = self.resume(attested).await.unwrap_err();
        assert!(matches!(error, ResumeError::Refused(_)), "{error:?}");
        assert_eq!(error.code(), code);
        assert!(!self.host.called().contains("space.bind"));
        assert_eq!(self.recorded().await, ("restore".into(), None, 0, 0));
    }

    /// Hold and instance of the space, then the rows of the new instance.
    async fn recorded(&mut self) -> (String, Option<String>, i64, i64) {
        let store = reopen(&self.context).await;
        let row = sqlx::query_as(
            "SELECT hold, instance_id,
                 (SELECT count(*) FROM server_devices WHERE instance_id = ?1),
                 (SELECT count(*) FROM server_connect_receipts WHERE instance_id = ?1)
             FROM server_space",
        )
        .bind(&self.new.binding().instance_id)
        .fetch_one(store.pool())
        .await
        .unwrap();
        self.store = Some(store);
        row
    }

    async fn assert_resumed(&mut self) {
        let instance = self.new.binding().instance_id.clone();
        assert_eq!(
            self.recorded().await,
            ("none".into(), Some(instance.clone()), 1, 1)
        );
        assert_eq!(*self.host.instance.borrow(), Some(instance.clone()));
        let store = self.store.as_ref().unwrap();
        let origin = RelayOrigin::parse(ORIGIN).unwrap();
        let (_, binding) = SpaceInstanceStore::resume(store, &origin, &instance)
            .await
            .unwrap();
        assert_eq!(&binding, self.new.binding());
    }
}

#[tokio::test]
async fn a_restored_space_resumes_once_and_a_repetition_changes_nothing() {
    let mut case = Case::new().await;
    assert_eq!(case.resume(true).await.unwrap(), Outcome::Recorded);
    assert_eq!(
        case.host.called(),
        "space.self space.replace space.self space.bind"
    );
    case.assert_resumed().await;

    // The relay is not needed any more, and proves nothing new.
    *case.relay.state.borrow_mut() = Err(OFFLINE);
    assert_eq!(case.resume(false).await.unwrap(), Outcome::Existing);
    assert_eq!(case.host.called(), "space.self space.bind");
    assert_eq!(case.relay.asked.get(), 1);
    case.assert_resumed().await;
}

#[tokio::test]
async fn the_hold_stays_without_a_valid_answer_about_every_former_instance() {
    let mut case = Case::new().await;
    let valid = case.relay.state.borrow().clone().unwrap();
    let at = valid.observed_at_ms;
    type Change = fn(&mut RelayState, i64);
    let changes: [(Change, &str); 14] = [
        (
            |state, _| state.former[0].1 = FormerState::Active,
            "FORMER_SERVER_ACTIVE",
        ),
        (|state, _| state.former.clear(), "validation_failed"),
        (
            |state, _| state.former[0].0 = "instance-other".into(),
            "validation_failed",
        ),
        (
            |state, _| {
                state
                    .former
                    .push(("instance-other".into(), FormerState::Active))
            },
            "validation_failed",
        ),
        (
            |state, at| state.former[0].1 = FormerState::Revoked { at_ms: at + 1 },
            "validation_failed",
        ),
        (
            |state, _| state.former[0].1 = FormerState::Revoked { at_ms: 0 },
            "validation_failed",
        ),
        (
            |state, at| {
                state.former[0].1 = FormerState::Acknowledged {
                    revoked_at_ms: at,
                    at_ms: at - 1,
                }
            },
            "validation_failed",
        ),
        (
            |state, at| {
                state.former[0].1 = FormerState::Acknowledged {
                    revoked_at_ms: at,
                    at_ms: at + 1,
                }
            },
            "validation_failed",
        ),
        (
            |state, _| state.account_id = "account-other".into(),
            "identity_mismatch",
        ),
        (
            |state, _| state.instance_id = "instance-other".into(),
            "identity_mismatch",
        ),
        (
            |state, _| state.rights_generation += 1,
            "operation_conflict",
        ),
        (
            |state, _| state.rights_validated_at_ms += 1,
            "operation_conflict",
        ),
        // Read before the new instance existed.
        (
            |state, _| state.observed_at_ms = state.rights_validated_at_ms - 1,
            "validation_failed",
        ),
        (
            |state, _| state.observed_at_ms = i64::MIN,
            "validation_failed",
        ),
    ];
    for (change, code) in changes {
        let mut state = valid.clone();
        change(&mut state, at);
        *case.relay.state.borrow_mut() = Ok(state);
        case.refused(true, code).await;
    }
    for code in ["unavailable", "unauthorized"] {
        *case.relay.state.borrow_mut() = Err(Code(code));
        case.refused(true, code).await;
    }
    // The host already knows the new instance: only the release was missing.
    *case.relay.state.borrow_mut() = Ok(valid);
    assert_eq!(case.resume(false).await.unwrap(), Outcome::Recorded);
    assert_eq!(case.host.called(), "space.self space.bind");
    case.assert_resumed().await;
}

#[tokio::test]
async fn the_host_decides_first_and_a_lost_answer_is_read_again() {
    let mut case = Case::new().await;
    case.refused(false, "proof_refused").await;
    assert_eq!(case.host.called(), "space.self space.replace");
    // The answer is lost before any effect: the former instance is still known.
    case.host.lose.set(Some(("space.replace", false)));
    case.refused(true, "exchange_correlation").await;
    assert_eq!(*case.host.instance.borrow(), Some(case.former.clone()));
    assert_eq!(case.relay.asked.get(), 0);

    case.host.lose.set(Some(("space.replace", true)));
    assert_eq!(case.resume(true).await.unwrap(), Outcome::Recorded);
    assert_eq!(
        case.host.called(),
        "space.self space.replace space.self space.bind"
    );
    case.assert_resumed().await;
}

#[tokio::test]
async fn a_lost_binding_is_repeated_without_another_proof() {
    let mut case = Case::new().await;
    case.host.lose.set(Some(("space.bind", false)));
    let error = case.resume(true).await.unwrap_err();
    assert!(matches!(error, ResumeError::Unbound(_)), "{error:?}");
    assert_eq!(case.recorded().await.0, "none");
    *case.relay.state.borrow_mut() = Err(OFFLINE);
    assert_eq!(case.resume(false).await.unwrap(), Outcome::Existing);
    case.assert_resumed().await;
}

#[tokio::test]
async fn an_interrupted_recording_keeps_the_hold() {
    let mut case = Case::new().await;
    let store = case.store.as_ref().unwrap();
    // The receipt is the last write, long after the end of the hold.
    sqlx::raw_sql(
        "CREATE TRIGGER synthetic_failure BEFORE INSERT ON server_connect_receipts
         BEGIN SELECT RAISE(ABORT, 'synthetic'); END",
    )
    .execute(store.pool())
    .await
    .unwrap();
    case.refused(true, "SPACE_STORAGE_FAILED").await;
    sqlx::raw_sql("DROP TRIGGER synthetic_failure")
        .execute(case.store.as_ref().unwrap().pool())
        .await
        .unwrap();
    assert_eq!(case.resume(true).await.unwrap(), Outcome::Recorded);
    case.assert_resumed().await;
}

#[tokio::test]
async fn another_identity_reaches_neither_the_host_nor_the_relay() {
    let mut case = Case::new().await;
    // Confirmed for keys that this space does not hold.
    let (key, _) = SigningKey::generate().unwrap();
    let suite = Suite::generate().unwrap();
    let other = confirm_replacement([key.public_key(), suite.public_key().into()]);
    let known = std::mem::replace(&mut case.new, other);
    case.refused(true, "identity_mismatch").await;
    assert_eq!(case.host.called(), "");

    case.new = known;
    case.host.machine_id = "machine-other".into();
    case.refused(true, "identity_mismatch").await;
    assert_eq!(case.host.called(), "space.self");
    assert_eq!(case.relay.asked.get(), 0);
}

#[tokio::test]
async fn a_space_that_was_never_restored_is_refused() {
    let mut case = Case::new().await;
    let store = case.store.as_ref().unwrap();
    sqlx::raw_sql("UPDATE server_space SET hold = 'association'")
        .execute(store.pool())
        .await
        .unwrap();
    let error = case.resume(true).await.unwrap_err();
    assert_eq!(error.code(), "RESTORE_HOLD_ABSENT");
    assert_eq!(case.host.called(), "");
}
