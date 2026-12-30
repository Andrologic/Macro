//! Macro AI access and limits of two synthetic guests, with real roots, vaults,
//! host policies and SQLite. The optional HTTPS fixture uses only loopback, and
//! there Argentic runs for real.
//!
//! The policies must belong to `root`. Each test therefore runs again in a child
//! process that loads `support/owners.c`, like the tests of the launches.
#![cfg(target_os = "linux")]
#[path = "macro_ai/engine.rs"]
mod engine;
#[path = "macro_ai/https.rs"]
mod https;
#[path = "support/installation.rs"]
#[allow(dead_code, reason = "shared by every test target")]
mod installation;
#[path = "macro_ai/planner.rs"]
mod planner;
#[path = "support/report.rs"]
#[allow(dead_code, reason = "shared by every test target")]
mod report;
#[allow(dead_code, reason = "shared by every test target")]
mod support;

use installation::*;
use macro_server::{
    connect::{canonical::sha256_hex, producer::Clock},
    connections::{
        providers::{ModelDeclaration, ProviderCatalog, ProviderDeclaration},
        ConnectionClass, ConnectionRef, Operation, WriteReason,
    },
    host::Kind,
    identity::{effective_uid, ServerSpaceId, SpaceContext},
    macro_ai::*,
    store::SpaceStore,
    vault::{SecretValue, SpaceKey},
};
use serde_json::json;
use sqlx::AssertSqlSafe;
use std::{
    collections::VecDeque,
    fs,
    path::Path,
    process::Command as Process,
    sync::{
        atomic::{AtomicBool, AtomicI64, Ordering::SeqCst},
        Arc, Mutex,
    },
    time::Duration,
};
use support::*;
use tokio::sync::Notify;

const CHILD: &str = "MACRO_SERVER_TEST_MACRO_AI";
const RELAY: &str = "https://relay.example.test";
const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;
/// 10 January 2026, 08:00 UTC. The synthetic limit is renewed at that time.
const RENEWED: i64 = 1_768_032_000_000;
const NOW: i64 = RENEWED + HOUR;

/// Run the calling test in a child process, or tell that this is the child.
fn is_child(test: &str) -> bool {
    if std::env::var_os(CHILD).is_some() {
        return true;
    }
    let home = tempfile::tempdir().unwrap();
    let mut command = Process::new(std::env::current_exe().unwrap());
    command
        .args(["--exact", test, "--include-ignored", "--nocapture"])
        .env(CHILD, "1")
        // Argentic needs a home for the paths of permissions, even an empty one.
        .env("HOME", home.path());
    // The child records its owners below its own installation.
    let output = with_owners(command, Path::new("/synthetic/spaces/root"))
        .output()
        .unwrap();
    let text = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && text.contains("1 passed"),
        "{text}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    false
}

#[derive(Clone)]
struct TestClock(Arc<AtomicI64>);

impl Clock for TestClock {
    fn now(&self) -> i64 {
        self.0.load(SeqCst)
    }
}

/// How the simulated service ends a call.
#[derive(Clone, Copy)]
enum Reply {
    Units(u64),
    NoMeasure,
    Fail(ServiceFailure),
    Panic,
}

#[derive(Default)]
struct Remote {
    replies: Mutex<VecDeque<Reply>>,
    /// Space, access and content of every call.
    calls: Mutex<Vec<(String, String, String)>>,
    opened: Mutex<Vec<(String, ServiceInstance)>>,
    closed: Mutex<Vec<ServiceInstance>>,
    down: AtomicBool,
    /// Keep the requests until `release`.
    hold: AtomicBool,
    entered: Notify,
    release: Notify,
}

impl Remote {
    fn reply(&self, reply: Reply) {
        self.replies.lock().unwrap().push_back(reply);
    }

    async fn wait(&self) {
        if self.hold.load(SeqCst) {
            self.entered.notify_one();
            self.release.notified().await;
        }
    }

    fn check(&self) -> Result<(), ServiceFailure> {
        (!self.down.load(SeqCst))
            .then_some(())
            .ok_or(ServiceFailure::Unavailable)
    }

    fn sent(&self) -> usize {
        self.calls.lock().unwrap().len()
    }
}

#[derive(Clone)]
struct Service(Arc<Remote>);

impl MacroAiService for Service {
    fn destination(&self) -> &str {
        "https://macro-ai.example.test"
    }

    async fn open_access(
        &self,
        operation_id: &str,
        instance: &ServiceInstance,
    ) -> Result<ServiceCredential, ServiceFailure> {
        self.0.wait().await;
        self.0.check()?;
        let mut opened = self.0.opened.lock().unwrap();
        opened.push((operation_id.into(), instance.clone()));
        Ok(ServiceCredential::new(
            secret(&instance.space_id, opened.len()).into_bytes(),
        ))
    }

    async fn close_access(&self, instance: &ServiceInstance) -> Result<(), ServiceFailure> {
        self.0.check()?;
        self.0.closed.lock().unwrap().push(instance.clone());
        Ok(())
    }

    async fn call(
        &self,
        access: &SecretValue,
        call: ServiceCall<'_>,
    ) -> Result<ServiceAnswer, ServiceFailure> {
        self.0.check()?;
        self.0.calls.lock().unwrap().push((
            call.system_id.into(),
            String::from_utf8(access.expose().to_vec()).unwrap(),
            String::from_utf8(call.body.to_vec()).unwrap(),
        ));
        self.0.wait().await;
        let reply = self.0.replies.lock().unwrap().pop_front();
        let units = match reply.expect("an expected call") {
            Reply::Units(units) => Some(units),
            Reply::NoMeasure => None,
            Reply::Fail(failure) => return Err(failure),
            Reply::Panic => panic!("synthetic failure of the adapter"),
        };
        Ok(ServiceAnswer {
            body: b"synthetic answer".to_vec(),
            units,
        })
    }
}

fn secret(space: &str, number: usize) -> String {
    format!("synthetic-access-{space}-{number}")
}

struct Guest {
    id: &'static str,
    installation: Arc<Installation>,
    clock: TestClock,
    remote: Arc<Remote>,
    store: Arc<SpaceStore>,
    ai: Arc<MacroAi<Service, TestClock>>,
}

fn installation() -> Arc<Installation> {
    let installation = Arc::new(Installation::new());
    std::env::set_var("MACRO_SERVER_TEST_OWNERS", installation.path("owners"));
    create_key(installation.path("").as_path());
    installation
}

fn policy(id: &str, kind: &str, closed: Option<&str>) -> String {
    json!({
        "v": 1, "spaceId": id, "revision": 2, "kind": kind,
        "admission": if closed.is_some() { "closed" } else { "open" }, "reason": closed,
        "account": { "relayOrigin": RELAY, "accountId": format!("account-{id}") },
    })
    .to_string()
}

async fn open_store(installation: &Installation, id: &str) -> Arc<SpaceStore> {
    let root = installation.spaces().join(id);
    let space = SpaceContext::open(ServerSpaceId::parse(id).unwrap(), root, effective_uid())
        .unwrap()
        .lock()
        .unwrap();
    let key = SpaceKey::from_credentials(&installation.path("")).unwrap();
    Arc::new(SpaceStore::open(space, key).await.unwrap())
}

fn command(id: &str) -> Command {
    Command {
        operation_id: id.into(),
        actor_id: "synthetic-operator".into(),
    }
}

/// Synthetic values, which say nothing about those of the product.
fn limit(ceiling: u64) -> DailyLimit {
    DailyLimit {
        unit: "synthetic-unit".into(),
        ceiling,
        renewed_at_ms: RENEWED,
        time_zone: "UTC".into(),
    }
}

fn request(id: &str, maximum: u64) -> CallRequest {
    CallRequest {
        call_id: id.into(),
        system_id: "run-1".into(),
        maximum_units: maximum,
        body: format!("content of {id}").into_bytes(),
    }
}

async fn deployment(
    installation: &Installation,
    id: &str,
    kind: &str,
    mandate: Option<serde_json::Value>,
) -> Arc<SpaceStore> {
    let state = if mandate.is_some() { "active" } else { "none" };
    let configuration = mandate.map_or_else(|| json!({}), |m| json!({"mandate": m}));
    installation.create(id);
    installation.write_policy(id, &policy(id, kind, None));
    let store = open_store(installation, id).await;
    let hash = "a".repeat(64);
    let archive = sha256_hex(&report::archive());
    let artifact = "f".repeat(36);
    let sql = format!(
        "UPDATE server_space SET hold = 'none', relay_origin = '{RELAY}',
                 account_id = 'account-{id}', instance_id = 'instance-{id}',
                 rights_validated_at_ms = 1;
             INSERT INTO architect_projects (id, name) VALUES ('project', 'Synthetic');
             INSERT INTO architect_blueprints (id, project_id, name, artifact_id, storage_state)
                 VALUES ('blueprint', 'project', 'S', '{artifact}', 'draft');
             INSERT INTO architect_versions
                 (blueprint_id, number, revision, artifact_id, storage_state, archive_sha256)
                 VALUES ('blueprint', 1, 1, '{artifact}', 'archive', '{archive}');
             INSERT INTO server_deployments VALUES
                 ('deployment', 'system', 'enabled', '{state}', 1);
             INSERT INTO server_deployment_revisions VALUES
                 ('deployment', 1, 'blueprint', 1, '{hash}', '{configuration}');"
    );
    let mut tx = store.pool().begin().await.unwrap();
    sqlx::raw_sql(AssertSqlSafe(sql))
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    store
}

async fn insert_run(tx: &mut sqlx::SqliteConnection, run: &str, started: i64) {
    let hash = "a".repeat(64);
    let sql = format!(
        "INSERT INTO engine_flow030_runs VALUES
                 ('{run}', 'flow', 'snap', '0', '{{}}', '{{}}',
                  '{{\"verdict\":null,\"stopping\":false,\"activations\":[]}}');
             INSERT INTO engine_start030_requests VALUES
                 ('request-{run}', '{{}}', '{run}', 'flow', 'snap', '0', '{{}}', '{{}}');
             INSERT INTO architect_launch_runs VALUES
                 ('{run}', 'blueprint', 1, '{hash}', NULL, '/synthetic', 0, '{{}}');
             INSERT INTO server_runs VALUES ('{run}', 'deployment', 1, NULL, {started}, NULL);"
    );
    sqlx::raw_sql(AssertSqlSafe(sql)).execute(tx).await.unwrap();
}

impl Guest {
    /// Associated space with one active run, but neither access nor limit.
    async fn bare(installation: &Arc<Installation>, id: &'static str, kind: &str) -> Self {
        let store = deployment(installation, id, kind, None).await;
        let mut tx = store.pool().begin().await.unwrap();
        insert_run(&mut tx, "run-1", 1).await;
        tx.commit().await.unwrap();
        let clock = TestClock(Arc::new(AtomicI64::new(NOW)));
        let remote = Arc::new(Remote::default());
        let ai = MacroAi::open(store.clone(), Service(remote.clone()), clock.clone())
            .await
            .unwrap();
        Self {
            id,
            installation: installation.clone(),
            clock,
            remote,
            store,
            ai,
        }
    }

    async fn ready(installation: &Arc<Installation>, id: &'static str, ceiling: u64) -> Self {
        let guest = Self::bare(installation, id, "guest").await;
        guest.ai.provision(&command("provision")).await.unwrap();
        let revision = guest
            .ai
            .set_limit(&command("limit"), 0, &limit(ceiling))
            .await;
        assert_eq!(revision.unwrap(), 1);
        guest
    }

    /// Close everything, then open the same root as a new process would.
    async fn restart(self) -> Self {
        let Self {
            id,
            installation,
            clock,
            remote,
            store,
            ai,
        } = self;
        drop(ai);
        Arc::try_unwrap(store).unwrap().close().await;
        let store = open_store(&installation, id).await;
        let ai = MacroAi::open(store.clone(), Service(remote.clone()), clock.clone())
            .await
            .unwrap();
        Self {
            id,
            installation,
            clock,
            remote,
            store,
            ai,
        }
    }

    fn close_policy(&self, reason: &str) {
        self.installation
            .write_policy(self.id, &policy(self.id, "guest", Some(reason)));
    }

    async fn call(&self, id: &str, maximum: u64) -> Result<CallOutcome, MacroAiError> {
        self.ai.call(request(id, maximum)).await
    }

    async fn measured(&self, id: &str, maximum: u64, units: u64) {
        self.remote.reply(Reply::Units(units));
        let answer = self.call(id, maximum).await.unwrap();
        assert_eq!(
            answer,
            CallOutcome::Answered {
                body: b"synthetic answer".to_vec(),
                units: Some(units)
            }
        );
    }

    async fn refused(&self, id: &str, maximum: u64) -> &'static str {
        let sent = self.remote.sent();
        let code = self.call(id, maximum).await.unwrap_err().code();
        assert_eq!(self.remote.sent(), sent, "nothing may be sent");
        code
    }

    async fn consumption(&self) -> Consumption {
        self.ai.consumption().await.unwrap().unwrap()
    }

    async fn execute(&self, sql: &'static str) {
        sqlx::raw_sql(sql).execute(self.store.pool()).await.unwrap();
    }
}

#[tokio::test]
async fn two_guests_have_their_own_access_and_consumption() {
    if !is_child("two_guests_have_their_own_access_and_consumption") {
        return;
    }
    let installation = installation();
    let a = Guest::ready(&installation, A, 100).await;
    let b = Guest::ready(&installation, B, 100).await;
    a.measured("same-id", 60, 40).await;
    b.measured("same-id", 60, 5).await;

    assert_eq!(a.consumption().await.measured_units, 40);
    assert_eq!(b.consumption().await.measured_units, 5);
    for (guest, id) in [(&a, A), (&b, B)] {
        let calls = guest.remote.calls.lock().unwrap().clone();
        assert_eq!(
            calls,
            [("run-1".into(), secret(id, 1), "content of same-id".into())]
        );
        let opened = guest.remote.opened.lock().unwrap().clone();
        let expected = ServiceInstance {
            space_id: id.into(),
            relay_origin: RELAY.into(),
            account_id: format!("account-{id}"),
            instance_id: format!("instance-{id}"),
        };
        assert_eq!(opened, [("provision".into(), expected)]);
    }

    // Neither the access nor the content of a call is readable in the root.
    let root = installation.spaces().join(A);
    for directory in ["data", "vault", "connect"] {
        for entry in fs::read_dir(root.join(directory)).unwrap() {
            let bytes = fs::read(entry.unwrap().path()).unwrap();
            for hidden in [secret(A, 1), "content of".into(), "synthetic answer".into()] {
                assert!(!bytes
                    .windows(hidden.len())
                    .any(|part| part == hidden.as_bytes()));
            }
        }
    }
}

#[tokio::test]
async fn the_ceiling_survives_a_restart_until_the_renewal() {
    if !is_child("the_ceiling_survives_a_restart_until_the_renewal") {
        return;
    }
    let installation = installation();
    let a = Guest::ready(&installation, A, 100).await;
    let b = Guest::ready(&installation, B, 100).await;
    a.measured("first", 60, 60).await;
    a.measured("review", 40, 40).await;
    assert_eq!(a.refused("over", 1).await, "MACRO_AI_LIMIT_REACHED");

    let a = a.restart().await;
    assert_eq!(a.refused("over", 1).await, "MACRO_AI_LIMIT_REACHED");
    b.measured("other-guest", 100, 1).await;

    a.clock.0.store(RENEWED + DAY - 1, SeqCst);
    let error = a.call("over", 1).await.unwrap_err();
    assert!(matches!(error, MacroAiError::LimitReached { renews_at_ms }
        if renews_at_ms == RENEWED + DAY));
    a.clock.0.store(RENEWED + DAY, SeqCst);
    a.measured("next-day", 100, 100).await;
    // Setting the clock back gives nothing, even after a restart.
    a.clock.0.store(NOW, SeqCst);
    let a = a.restart().await;
    assert_eq!(a.refused("back", 1).await, "MACRO_AI_LIMIT_REACHED");
    let used = a.consumption().await;
    assert_eq!(
        (used.renewed_at_ms, used.renews_at_ms),
        (RENEWED + DAY, RENEWED + 2 * DAY)
    );
}

#[tokio::test]
async fn a_refusal_also_remembers_the_time() {
    if !is_child("a_refusal_also_remembers_the_time") {
        return;
    }
    let a = Guest::ready(&installation(), A, 10).await;
    a.clock.0.store(RENEWED + DAY, SeqCst);
    assert_eq!(a.refused("too-large", 11).await, "MACRO_AI_LIMIT_REACHED");
    a.clock.0.store(NOW, SeqCst);
    assert_eq!(a.consumption().await.renewed_at_ms, RENEWED + DAY);
}

#[tokio::test(flavor = "multi_thread")]
async fn simultaneous_calls_never_exceed_the_ceiling() {
    if !is_child("simultaneous_calls_never_exceed_the_ceiling") {
        return;
    }
    let a = Guest::ready(&installation(), A, 30).await;
    let calls: Vec<_> = (0..12)
        .map(|index| {
            a.remote.reply(Reply::Units(10));
            let ai = a.ai.clone();
            tokio::spawn(async move { ai.call(request(&format!("call-{index}"), 10)).await })
        })
        .collect();
    let mut answered = 0;
    for call in calls {
        match call.await.unwrap() {
            Ok(_) => answered += 1,
            Err(error) => assert_eq!(error.code(), "MACRO_AI_LIMIT_REACHED"),
        }
    }
    assert_eq!((answered, a.remote.sent()), (3, 3));
    assert_eq!(a.consumption().await.remaining_units, 0);
}

#[tokio::test]
async fn a_missing_measure_stays_counted_and_visible() {
    if !is_child("a_missing_measure_stays_counted_and_visible") {
        return;
    }
    let a = Guest::ready(&installation(), A, 100).await;
    a.remote.reply(Reply::NoMeasure);
    assert!(matches!(
        a.call("unmeasured", 30).await.unwrap(),
        CallOutcome::Answered { units: None, .. }
    ));
    a.remote
        .reply(Reply::Fail(ServiceFailure::Interrupted { units: None }));
    let lost = a.call("lost", 20).await.unwrap_err();
    assert_eq!(lost.code(), "MACRO_AI_OUTCOME_UNKNOWN");
    a.remote.reply(Reply::Panic);
    let broken = a.call("broken", 10).await.unwrap_err();
    assert_eq!(broken.code(), "MACRO_AI_OUTCOME_UNKNOWN");
    a.remote.reply(Reply::Units(u64::MAX));
    a.call("absurd", 5).await.unwrap();

    let a = a.restart().await;
    let used = a.consumption().await;
    assert_eq!(
        (used.missing_calls, used.missing_units, used.measured_units),
        (4, 65, 0)
    );
    assert_eq!(a.refused("over", 36).await, "MACRO_AI_LIMIT_REACHED");

    // A late measure replaces the estimate, once.
    a.ai.record_measure("unmeasured", 7).await.unwrap();
    a.ai.record_measure("unmeasured", 7).await.unwrap();
    let changed = a.ai.record_measure("unmeasured", 8).await.unwrap_err();
    assert_eq!(changed.code(), "MACRO_AI_MEASURE_CONFLICT");
    let unknown = a.ai.record_measure("unknown", 1).await.unwrap_err();
    assert_eq!(unknown.code(), "RESOURCE_NOT_FOUND");
    let used = a.consumption().await;
    assert_eq!((used.missing_calls, used.measured_units), (3, 7));

    // More than the maximum is counted as measured, and blocks what follows.
    a.measured("underestimated", 1, 500).await;
    assert_eq!(a.consumption().await.remaining_units, 0);
}

/// The first runtime disappears during the call, as a stopped process would.
#[test]
fn an_interrupted_call_keeps_its_reservation_after_the_restart() {
    if !is_child("an_interrupted_call_keeps_its_reservation_after_the_restart") {
        return;
    }
    let runtime = || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
    };
    let installation = installation();
    let first = runtime();
    let remote = first.block_on(async {
        let a = Guest::ready(&installation, A, 100).await;
        a.remote.hold.store(true, SeqCst);
        let ai = a.ai.clone();
        // A caller that gives up does not stop the call.
        let waiting =
            tokio::time::timeout(Duration::from_millis(200), ai.call(request("cut", 70))).await;
        assert!(waiting.is_err());
        assert_eq!(a.consumption().await.reserved_units, 70);
        a.remote.clone()
    });
    drop(first);
    assert_eq!(remote.sent(), 1);
    runtime().block_on(async {
        // The lock is released once SQLite has closed its last connection.
        let root = installation.spaces().join(A);
        let id = || ServerSpaceId::parse(A).unwrap();
        for _ in 0..500 {
            let space = SpaceContext::open(id(), root.clone(), effective_uid()).unwrap();
            if space.lock().is_ok() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let store = open_store(&installation, A).await;
        let remote = Arc::new(Remote::default());
        let clock = TestClock(Arc::new(AtomicI64::new(NOW)));
        let ai = MacroAi::open(store, Service(remote.clone()), clock)
            .await
            .unwrap();
        let used = ai.consumption().await.unwrap().unwrap();
        assert_eq!((used.reserved_units, used.missing_units), (0, 70));
        let replayed = ai.call(request("cut", 70)).await.unwrap();
        assert_eq!(replayed, CallOutcome::Replayed(CallState::Missing));
        assert_eq!(remote.sent(), 0);
    });
}

#[tokio::test]
async fn an_outage_never_leads_to_a_personal_provider() {
    if !is_child("an_outage_never_leads_to_a_personal_provider") {
        return;
    }
    let a = Guest::ready(&installation(), A, 100).await;
    // A personal connection that should not even exist in a guest space.
    let personal = ProviderDeclaration {
        connection_id: "personal".into(),
        provider_id: "provider".into(),
        destination: "https://models.example.test/v1".into(),
        local_network: false,
        models: vec![ModelDeclaration {
            name: "demo/model".into(),
            model_id: "model".into(),
            efforts: Vec::new(),
        }],
    };
    let connection = ConnectionRef {
        id: "personal".into(),
        class: ConnectionClass::Model,
        binding_sha256: personal.binding_sha256(),
        generation: 0,
    };
    let operation = Operation {
        id: "personal".into(),
        actor: "synthetic".into(),
        params_sha256: "b".repeat(64),
    };
    a.store
        .write_secret(
            &operation,
            &connection,
            WriteReason::Reconnection,
            b"personal-key",
        )
        .await
        .unwrap();
    let catalog = ProviderCatalog::open(&a.store, Kind::Guest, &[personal]).await;
    assert_eq!(catalog.unwrap_err().code(), "provider_forbidden");

    a.remote.down.store(true, SeqCst);
    assert_eq!(a.refused("down", 50).await, "MACRO_AI_UNAVAILABLE");
    a.remote.down.store(false, SeqCst);
    a.remote.reply(Reply::Fail(ServiceFailure::AccessRejected));
    let rejected = a.call("rejected", 50).await.unwrap_err();
    assert_eq!(rejected.code(), "MACRO_AI_ACCESS_REJECTED");
    // Certainly not processed, so nothing is counted.
    assert_eq!(a.consumption().await.remaining_units, 100);

    a.ai.renew(&command("renew")).await.unwrap();
    a.measured("again", 50, 1).await;
    let calls = a.remote.calls.lock().unwrap().clone();
    let used: Vec<_> = calls.iter().map(|(_, access, _)| access.clone()).collect();
    assert_eq!(used, [secret(A, 1), secret(A, 2)]);

    // Without an adapter, the same space stays closed.
    let closed = MacroAi::open(a.store.clone(), NoMacroAi, a.clock.clone())
        .await
        .unwrap();
    let error = closed.provision(&command("other")).await.unwrap_err();
    assert_eq!(error.code(), "MACRO_AI_UNAVAILABLE");
    // The access of another destination is not reused.
    let error = closed.call(request("none", 1)).await.unwrap_err();
    assert_eq!(error.code(), "MACRO_AI_ACCESS_REQUIRED");
}

#[tokio::test]
async fn a_withdrawal_is_final_and_leaves_the_other_guest_alone() {
    if !is_child("a_withdrawal_is_final_and_leaves_the_other_guest_alone") {
        return;
    }
    let installation = installation();
    let a = Guest::ready(&installation, A, 100).await;
    let b = Guest::ready(&installation, B, 100).await;

    a.remote.hold.store(true, SeqCst);
    a.remote.reply(Reply::Units(9));
    let ai = a.ai.clone();
    let running = tokio::spawn(async move { ai.call(request("running", 10)).await });
    a.remote.entered.notified().await;
    a.remote.down.store(true, SeqCst);
    let pending = a.ai.withdraw(&command("withdraw")).await.unwrap();
    assert!(!pending.service_confirmed);
    a.remote.release.notify_one();
    // The answer arrives after the withdrawal: only its measure is kept.
    let error = running.await.unwrap().unwrap_err();
    assert_eq!(error.code(), "MACRO_AI_WITHDRAWN");
    assert_eq!(a.consumption().await.measured_units, 9);
    a.remote.hold.store(false, SeqCst);
    a.remote.down.store(false, SeqCst);

    let a = a.restart().await;
    assert_eq!(a.refused("after", 1).await, "MACRO_AI_WITHDRAWN");
    for attempt in ["provision", "another"] {
        let error = a.ai.provision(&command(attempt)).await.unwrap_err();
        assert_eq!(error.code(), "MACRO_AI_WITHDRAWN");
    }
    let states: Vec<String> = sqlx::query_scalar("SELECT state FROM server_connections")
        .fetch_all(a.store.pool())
        .await
        .unwrap();
    assert_eq!(states, ["revoked"]);
    assert!(sqlx::query("DELETE FROM server_macro_ai_withdrawal")
        .execute(a.store.pool())
        .await
        .is_err());

    // Repeating the command retries the service, until it confirms once.
    for _ in 0..2 {
        let done = a.ai.withdraw(&command("withdraw")).await.unwrap();
        assert!(done.service_confirmed);
    }
    assert_eq!(a.remote.closed.lock().unwrap().len(), 1);
    b.measured("still-here", 10, 1).await;
}

#[tokio::test]
async fn an_access_opened_during_a_withdrawal_is_dropped() {
    if !is_child("an_access_opened_during_a_withdrawal_is_dropped") {
        return;
    }
    let a = Guest::bare(&installation(), A, "guest").await;
    a.remote.hold.store(true, SeqCst);
    let ai = a.ai.clone();
    let opening = tokio::spawn(async move { ai.provision(&command("provision")).await });
    a.remote.entered.notified().await;
    let ai = a.ai.clone();
    let withdrawing = tokio::spawn(async move { ai.withdraw(&command("withdraw")).await });
    // The local withdrawal does not wait for the service.
    while !sqlx::query_scalar::<_, bool>("SELECT count(*) FROM server_macro_ai_withdrawal")
        .fetch_one(a.store.pool())
        .await
        .unwrap()
    {
        tokio::task::yield_now().await;
    }
    assert!(a.remote.closed.lock().unwrap().is_empty());
    a.remote.release.notify_one();
    let error = opening.await.unwrap().unwrap_err();
    assert_eq!(error.code(), "MACRO_AI_WITHDRAWN");
    assert!(withdrawing.await.unwrap().unwrap().service_confirmed);
    let state: String = sqlx::query_scalar("SELECT state FROM server_connections")
        .fetch_one(a.store.pool())
        .await
        .unwrap();
    assert_eq!(state, "revoked");
}

#[tokio::test]
async fn the_host_policy_and_the_run_are_checked_for_every_call() {
    if !is_child("the_host_policy_and_the_run_are_checked_for_every_call") {
        return;
    }
    let installation = installation();
    let a = Guest::ready(&installation, A, 100).await;
    // A suspension lets the current work finish.
    a.close_policy("suspended");
    a.measured("suspended", 1, 1).await;
    let error = a.ai.renew(&command("renew")).await.unwrap_err();
    assert_eq!(error.code(), "SPACE_ADMISSION_CLOSED");
    for reason in ["machineAuthorizationWithdrawn", "retired"] {
        a.close_policy(reason);
        assert_eq!(a.refused(reason, 1).await, "SPACE_ADMISSION_CLOSED");
    }
    installation.write_policy(A, &policy(A, "guest", None));
    a.execute("UPDATE server_space SET hold = 'restore'").await;
    assert_eq!(a.refused("held", 1).await, "SPACE_ADMISSION_CLOSED");
    a.execute("UPDATE server_space SET hold = 'none', account_id = 'another'")
        .await;
    assert_eq!(a.refused("account", 1).await, "SPACE_IDENTITY_MISMATCH");
    // A replaced instance needs its own access, and keeps the consumption.
    a.execute(
        "UPDATE server_space SET account_id = 'account-' || space_id, instance_id = 'replaced'",
    )
    .await;
    assert_eq!(a.refused("instance", 1).await, "MACRO_AI_ACCESS_REQUIRED");
    a.ai.provision(&command("replaced")).await.unwrap();
    a.measured("replaced", 1, 1).await;
    assert_eq!(a.consumption().await.measured_units, 2);
    a.execute("UPDATE server_runs SET ended_at_ms = started_at_ms")
        .await;
    assert_eq!(a.refused("ended", 1).await, "RUN_NOT_ACTIVE");

    // The owner never gets the access reserved for the guests.
    let owner = Guest::bare(&installation, B, "owner").await;
    let refusals = [
        owner.ai.provision(&command("one")).await.unwrap_err(),
        owner
            .ai
            .set_limit(&command("two"), 0, &limit(1))
            .await
            .unwrap_err(),
        owner.ai.withdraw(&command("three")).await.unwrap_err(),
        owner.call("four", 1).await.unwrap_err(),
    ];
    for error in refusals {
        assert_eq!(error.code(), "provider_forbidden");
    }
    assert!(owner.remote.opened.lock().unwrap().is_empty());
}

#[tokio::test]
async fn repeated_requests_have_one_effect() {
    if !is_child("repeated_requests_have_one_effect") {
        return;
    }
    let a = Guest::ready(&installation(), A, 100).await;
    a.measured("once", 10, 4).await;
    a.ai.renew(&command("renew")).await.unwrap();

    let a = a.restart().await;
    let replayed = a.call("once", 10).await.unwrap();
    assert_eq!(
        replayed,
        CallOutcome::Replayed(CallState::Measured { units: 4 })
    );
    assert_eq!(a.refused("once", 11).await, "OPERATION_CONFLICT");
    a.ai.provision(&command("provision")).await.unwrap();
    a.ai.renew(&command("renew")).await.unwrap();
    assert_eq!(a.remote.opened.lock().unwrap().len(), 2);
    let error = a.ai.provision(&command("renew")).await.unwrap_err();
    assert_eq!(error.code(), "OPERATION_CONFLICT");
    let again = a.ai.set_limit(&command("limit"), 0, &limit(100)).await;
    assert_eq!(again.unwrap(), 1);
    let error = a.ai.set_limit(&command("limit"), 0, &limit(200)).await;
    assert_eq!(error.unwrap_err().code(), "OPERATION_CONFLICT");
    assert_eq!(
        (a.remote.sent(), a.consumption().await.measured_units),
        (1, 4)
    );
}

#[tokio::test]
async fn nothing_is_allowed_before_the_operator_sets_a_limit() {
    if !is_child("nothing_is_allowed_before_the_operator_sets_a_limit") {
        return;
    }
    let a = Guest::bare(&installation(), A, "guest").await;
    assert_eq!(a.refused("access", 1).await, "MACRO_AI_ACCESS_REQUIRED");
    a.ai.provision(&command("provision")).await.unwrap();
    assert_eq!(a.refused("limit", 1).await, "MACRO_AI_LIMIT_UNSET");
    assert_eq!(a.ai.consumption().await.unwrap(), None);

    let change = |edit: fn(&mut DailyLimit)| {
        let mut changed = limit(100);
        edit(&mut changed);
        changed
    };
    let invalid = [
        change(|limit| limit.unit.clear()),
        change(|limit| limit.time_zone = "Nowhere/City".into()),
        change(|limit| limit.renewed_at_ms = NOW + 1),
        change(|limit| limit.ceiling = u64::MAX),
    ];
    for limit in invalid {
        let error = a.ai.set_limit(&command("invalid"), 0, &limit).await;
        assert_eq!(error.unwrap_err().code(), "INVALID_REQUEST");
    }
    a.ai.set_limit(&command("first"), 0, &limit(100))
        .await
        .unwrap();
    a.measured("counted", 50, 50).await;
    let stale = a.ai.set_limit(&command("stale"), 0, &limit(200)).await;
    assert_eq!(stale.unwrap_err().code(), "MACRO_AI_LIMIT_CONFLICT");
    // A lower ceiling applies to what was already consumed.
    a.ai.set_limit(&command("lower"), 1, &limit(40))
        .await
        .unwrap();
    assert_eq!(a.refused("lower", 1).await, "MACRO_AI_LIMIT_REACHED");
    // Two units cannot be added: wait for the renewal.
    let other = change(|limit| limit.unit = "another-unit".into());
    a.ai.set_limit(&command("unit"), 2, &other).await.unwrap();
    assert_eq!(a.refused("unit", 1).await, "MACRO_AI_UNIT_CHANGED");
    a.clock.0.store(RENEWED + DAY, SeqCst);
    a.measured("renewed", 100, 1).await;
}

/// On 29 March 2026 the day has 23 hours in Paris.
#[tokio::test]
async fn the_renewal_keeps_its_wall_time() {
    if !is_child("the_renewal_keeps_its_wall_time") {
        return;
    }
    let a = Guest::bare(&installation(), A, "guest").await;
    let paris = DailyLimit {
        time_zone: "Europe/Paris".into(),
        ..limit(100)
    };
    a.ai.set_limit(&command("limit"), 0, &paris).await.unwrap();
    let before_change = RENEWED + 77 * DAY;
    a.clock.0.store(before_change, SeqCst);
    let used = a.consumption().await;
    assert_eq!(
        (used.renewed_at_ms, used.renews_at_ms),
        (before_change, before_change + 23 * HOUR)
    );
}
