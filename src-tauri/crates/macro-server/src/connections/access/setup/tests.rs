//! Setup by the device that a real association recorded, under a policy file that
//! belongs to the user of the test. Every key is fictitious and no provider is
//! contacted.
use super::*;
use crate::{
    connect::{
        association::Associated,
        association_store::tests::{installed_space, record_owner, restart},
        canonical::millis,
        session::RelayOrigin,
    },
    connections::{
        access::Protocol, providers::ModelDeclaration, reserve, ConnectionClass, ConnectionRef,
    },
    deployment::{ApprovedModel, ModelAccess, ModelUse, Provider},
    support::{Spaces, A},
};
use std::{
    fs,
    path::Path,
    sync::atomic::{AtomicI64, Ordering},
    time::Duration,
};

mod mcp;

const FIRST: &str = "synthetic-key-first-0001";
const SECOND: &str = "synthetic-key-second-0002";
const RENEWED: &str = "synthetic-key-renewed-0003";
const REAUTH: &str = "CONNECTION_REAUTH_REQUIRED";
const CONFLICT: &str = "GENERATION_CONFLICT";

#[derive(Clone)]
struct TestClock(Arc<AtomicI64>);

impl Clock for TestClock {
    fn now(&self) -> i64 {
        self.0.load(Ordering::Relaxed)
    }
}

struct Bench {
    spaces: Spaces,
    store: Arc<SpaceStore>,
    setup: Arc<PersonalSetup<TestClock>>,
    clock: TestClock,
    associated: Associated,
    owner: Device,
}

fn origin() -> RelayOrigin {
    RelayOrigin::parse("https://relay.example").unwrap()
}

fn policy(account: Option<&str>, kind: &str, reason: Option<&str>) -> Value {
    json!({
        "v": 1, "spaceId": A, "revision": 3, "kind": kind,
        "account": account.map(|id| json!({ "relayOrigin": origin().as_str(), "accountId": id })),
        "admission": if reason.is_some() { "closed" } else { "open" }, "reason": reason,
    })
}

fn write_policy(spaces: &Spaces, policy: &Value) {
    let file = spaces.path().join("policy").join(format!("{A}.json"));
    fs::write(file, policy.to_string()).unwrap();
}

async fn start(
    store: &Arc<SpaceStore>,
    associated: &Associated,
    clock: &TestClock,
) -> Arc<PersonalSetup<TestClock>> {
    let binding = associated.binding();
    let gate = PolicyGate::for_local_owner(store, &origin(), &binding.account_id);
    let (instance, _) = SpaceInstanceStore::resume(store, &origin(), &binding.instance_id)
        .await
        .unwrap();
    PersonalSetup::open_under(gate, store.clone(), instance, clock.clone())
        .await
        .unwrap()
}

impl Bench {
    async fn new() -> Self {
        let (spaces, store) = installed_space().await;
        let gate = PolicyGate::for_local_owner(&store, &origin(), "account-alice");
        write_policy(&spaces, &policy(None, "owner", Some("associationRequired")));
        let associated = record_owner(&store, &gate).await;
        let clock = TestClock(Arc::new(AtomicI64::new(
            millis("2026-01-10T07:02:00Z").unwrap(),
        )));
        let store = Arc::new(store);
        let setup = start(&store, &associated, &clock).await;
        let owner = associated.receipt().actor.clone();
        Self {
            spaces,
            store,
            setup,
            clock,
            associated,
            owner,
        }
    }

    /// Release every reference to the space, then open the same files.
    async fn restart(self) -> Self {
        let Self {
            spaces,
            store,
            setup,
            clock,
            associated,
            owner,
        } = self;
        drop(setup);
        let store = Arc::try_unwrap(store).expect("the setup released its storage");
        let store = Arc::new(restart(store).await);
        let setup = start(&store, &associated, &clock).await;
        Self {
            spaces,
            store,
            setup,
            clock,
            associated,
            owner,
        }
    }

    async fn configure(&self, request: Configure) -> Result<Receipt, &'static str> {
        let done = self.setup.configure(&self.owner, request).await;
        done.map_err(|error| error.code())
    }

    async fn renew(&self, id: &str, generation: i64, key: &str) -> Result<Receipt, &'static str> {
        let request = Renew {
            operation_id: id.into(),
            connection_id: "conn_first".into(),
            key: new_key(generation, key),
        };
        let done = self.setup.renew(&self.owner, request).await;
        done.map_err(|error| error.code())
    }

    async fn revoke(&self, id: &str, connection: &str) -> Result<Receipt, &'static str> {
        let done = self.setup.revoke(&self.owner, id.into(), connection.into());
        done.await.map_err(|error| error.code())
    }

    /// Generation of the settings, then each connection.
    async fn state(&self) -> (i64, Vec<(String, i64, String)>) {
        let state = self.setup.state(&self.owner).await.unwrap();
        let connections = state.connections.into_iter();
        (
            state.settings.generation(),
            connections
                .map(|it| (it.connection_id, it.generation, it.state))
                .collect(),
        )
    }

    /// Connections, even for a device that may no longer read the state.
    async fn connections(&self) -> Vec<(String, i64, String)> {
        sqlx::query_as(
            "SELECT connection_id, generation, state FROM server_connections
             ORDER BY connection_id",
        )
        .fetch_all(self.store.pool())
        .await
        .unwrap()
    }

    /// Recorded operations of a request, including those of its keys.
    async fn operations(&self, id: &str) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*) FROM server_operations
             WHERE operation_id = ?1 OR operation_id LIKE ?1 || '/%'",
        )
        .bind(id)
        .fetch_one(self.store.pool())
        .await
        .unwrap()
    }

    async fn key(&self, name: &str) -> Result<String, &'static str> {
        let key = self.setup.models().key(&approved(name)).await;
        key.map(|key| String::from_utf8(key.expose().to_vec()).unwrap())
            .map_err(|error| error.code())
    }

    fn default_model(&self) -> Option<String> {
        self.setup.models().default_model().unwrap()
    }

    async fn sql(&self, statement: &'static str) {
        sqlx::raw_sql(statement)
            .execute(self.store.pool())
            .await
            .unwrap();
    }

    fn write_policy(&self, kind: &str, account: &str, reason: Option<&str>) {
        write_policy(&self.spaces, &policy(Some(account), kind, reason));
    }

    fn account(&self) -> &str {
        &self.associated.binding().account_id
    }
}

fn provider(name: &str) -> PersonalProvider {
    PersonalProvider {
        declaration: ProviderDeclaration {
            connection_id: format!("conn_{name}"),
            provider_id: format!("provider-{name}"),
            destination: format!("https://{name}.example.test/v1"),
            local_network: false,
            models: vec![ModelDeclaration {
                name: format!("{name}/gpt-5.4"),
                model_id: "gpt-5.4".into(),
                efforts: Vec::new(),
            }],
        },
        protocol: Protocol::OpenAiResponses,
    }
}

fn approved(name: &str) -> ApprovedModel {
    let declaration = provider(name).declaration;
    ApprovedModel {
        name: declaration.models[0].name.clone(),
        effort: None,
        host_default: false,
        local_network: false,
        approved: ModelUse {
            component: "agents/main".into(),
            provider: Provider::OwnerProvider,
            provider_id: declaration.provider_id,
            model_id: declaration.models[0].model_id.clone(),
            destination: declaration.destination,
        },
    }
}

fn new_key(generation: i64, value: &str) -> NewKey {
    NewKey {
        generation,
        value: ProviderKey::new(value.into()).unwrap(),
    }
}

type Key<'a> = Option<(i64, &'a str)>;

fn request(id: &str, generation: i64, keys: [Key<'_>; 2], default: &str) -> Configure {
    let providers = ["first", "second"].into_iter().zip(keys);
    Configure {
        operation_id: id.into(),
        generation,
        providers: providers
            .map(|(name, key)| ConfiguredProvider {
                provider: provider(name),
                key: key.map(|(generation, value)| new_key(generation, value)),
            })
            .collect(),
        default_model: Some(format!("{default}/gpt-5.4")),
    }
}

/// First configuration, with both keys.
fn both(id: &str) -> Configure {
    request(id, 0, [Some((0, FIRST)), Some((0, SECOND))], "second")
}

fn connection(name: &str, generation: i64, state: &str) -> (String, i64, String) {
    (format!("conn_{name}"), generation, state.into())
}

/// No file of the space, database included, holds a key.
fn assert_sealed(directory: &Path) {
    for entry in fs::read_dir(directory).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            assert_sealed(&path);
            continue;
        }
        let bytes = fs::read(&path).unwrap();
        let needle = b"synthetic-key";
        let found = bytes.windows(needle.len()).any(|part| part == needle);
        assert!(!found, "{}", path.display());
    }
}

#[tokio::test]
async fn two_providers_are_configured_renewed_revoked_and_restored() {
    let bench = Bench::new().await;
    assert_eq!(bench.state().await, (0, vec![]));
    let configured = bench.configure(both("configure-1")).await.unwrap();
    assert_eq!(
        configured.body,
        json!({
            "generation": 1, "defaultModel": "second/gpt-5.4",
            "connections": [
                { "connectionId": "conn_first", "generation": 1, "active": true },
                { "connectionId": "conn_second", "generation": 1, "active": true },
            ],
        })
    );
    // Without a restart, the models given to the launches follow.
    assert_eq!(bench.default_model().as_deref(), Some("second/gpt-5.4"));
    assert_eq!(bench.key("first").await.unwrap(), FIRST);
    assert_eq!(bench.key("second").await.unwrap(), SECOND);

    let renewed = bench.renew("renew-1", 1, RENEWED).await.unwrap();
    assert_eq!(renewed.body["generation"], 2);
    assert_eq!(bench.key("first").await.unwrap(), RENEWED);
    assert_eq!(bench.renew("renew-late", 1, FIRST).await, Err(CONFLICT));

    let bench = bench.restart().await;
    assert_eq!(bench.default_model().as_deref(), Some("second/gpt-5.4"));
    assert_eq!(bench.key("first").await.unwrap(), RENEWED);
    let revoked = bench.revoke("revoke-1", "conn_second").await.unwrap();
    assert_eq!(bench.key("second").await, Err(REAUTH));

    let bench = bench.restart().await;
    // The revoked choice stays, and no other model replaces it.
    assert_eq!(bench.default_model().as_deref(), Some("second/gpt-5.4"));
    assert_eq!(bench.key("second").await, Err(REAUTH));
    let after = (
        1,
        vec![
            connection("first", 2, "active"),
            connection("second", 2, "revoked"),
        ],
    );
    assert_eq!(bench.state().await, after);
    // As if the first attempt had lost the answer of its commit.
    bench.setup.models().apply(&PersonalSettings::default());
    // Every repetition gives its first receipt and changes nothing.
    let again = bench.configure(both("configure-1")).await;
    assert_eq!(again.unwrap(), configured);
    assert_eq!(bench.default_model().as_deref(), Some("second/gpt-5.4"));
    assert_eq!(bench.renew("renew-1", 1, FIRST).await.unwrap(), renewed);
    let again = bench.revoke("revoke-1", "conn_second").await;
    assert_eq!(again.unwrap(), revoked);
    assert_eq!(bench.state().await, after);
    assert_eq!(bench.key("first").await.unwrap(), RENEWED);

    // A renewal does not undo a revocation. A new configuration does.
    let keep = request("configure-2", 1, [None, None], "second");
    assert_eq!(bench.configure(keep).await, Err(REAUTH));
    let first = request("configure-3", 1, [None, None], "first");
    assert_eq!(bench.configure(first).await.unwrap().body["generation"], 2);
    let connect = request("configure-4", 2, [None, Some((2, SECOND))], "second");
    bench.configure(connect).await.unwrap();
    assert_eq!(bench.key("second").await.unwrap(), SECOND);
    assert_sealed(bench.store.space().context().root());
}

#[tokio::test]
async fn an_interrupted_configuration_keeps_the_previous_one_then_goes_on() {
    let bench = Bench::new().await;
    // The process stops once the first key is stored.
    let plan = Plan::new(&bench.owner, both("configure-1")).unwrap();
    let first = provider("first").declaration;
    let stored = bench
        .store
        .write_secret(
            &plan.key_operation(&first),
            &first.connection(0),
            WriteReason::Reconnection,
            FIRST.as_bytes(),
        )
        .await;
    assert!(stored.unwrap().succeeded);
    let bench = bench.restart().await;
    assert_eq!(bench.default_model(), None);
    let partial = vec![connection("first", 1, "active")];
    assert_eq!(bench.state().await, (0, partial));

    // Then the last transaction fails, after both keys.
    bench
        .sql(
            "CREATE TRIGGER synthetic_failure BEFORE INSERT ON server_operations
             WHEN NEW.kind = 'providers.configure'
             BEGIN SELECT RAISE(ABORT, 'synthetic_failure'); END",
        )
        .await;
    let failed = bench.configure(both("configure-1")).await;
    assert_eq!(failed, Err("SPACE_STORAGE_FAILED"));
    let connected = vec![
        connection("first", 1, "active"),
        connection("second", 1, "active"),
    ];
    assert_eq!(bench.state().await, (0, connected.clone()));
    assert_eq!(bench.default_model(), None);
    bench.sql("DROP TRIGGER synthetic_failure").await;

    let bench = bench.restart().await;
    bench.configure(both("configure-1")).await.unwrap();
    assert_eq!(bench.state().await, (1, connected));
    assert_eq!(bench.key("first").await.unwrap(), FIRST);
}

#[tokio::test]
async fn a_key_lost_before_the_vault_needs_a_new_operation() {
    let bench = Bench::new().await;
    let plan = Plan::new(&bench.owner, both("configure-1")).unwrap();
    let first = provider("first").declaration;
    let reserved = reserve(
        bench
            .store
            .pool()
            .begin_with("BEGIN IMMEDIATE")
            .await
            .unwrap(),
        &plan.key_operation(&first),
        &first.connection(0),
        WriteReason::Reconnection,
    )
    .await;
    assert_eq!(reserved.unwrap(), None);
    let bench = bench.restart().await;
    let lost = bench.configure(both("configure-1")).await;
    assert_eq!(lost, Err("VAULT_UNAVAILABLE"));
    assert_eq!(bench.state().await.0, 0);
    bench.configure(both("configure-2")).await.unwrap();
    assert_eq!(bench.key("second").await.unwrap(), SECOND);
}

#[tokio::test]
async fn a_caller_that_leaves_does_not_stop_the_configuration() {
    let bench = Bench::new().await;
    let left = bench.setup.configure(&bench.owner, both("configure-1"));
    assert!(tokio::time::timeout(Duration::ZERO, left).await.is_err());
    for _ in 0..500 {
        if bench.default_model().is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(bench.state().await.0, 1);
    assert_eq!(bench.key("first").await.unwrap(), FIRST);
}

#[tokio::test]
async fn a_stale_or_invalid_request_writes_nothing() {
    let bench = Bench::new().await;
    let stale = request("a", 1, [Some((0, FIRST)), Some((0, SECOND))], "first");
    assert_eq!(bench.configure(stale).await, Err(CONFLICT));
    // The second key is refused before the first one is stored.
    let stale = request("b", 0, [Some((0, FIRST)), Some((4, SECOND))], "first");
    assert_eq!(bench.configure(stale).await, Err(CONFLICT));
    let missing = request("c", 0, [Some((0, FIRST)), None], "first");
    assert_eq!(bench.configure(missing).await, Err(REAUTH));
    let unknown = request("d", 0, [Some((0, FIRST)), Some((0, SECOND))], "third");
    assert_eq!(bench.configure(unknown).await, Err("validation_failed"));
    let mut malformed = both("e");
    malformed.providers[1].provider.declaration.connection_id = "conn/second".into();
    assert_eq!(bench.configure(malformed).await, Err("INVALID_REQUEST"));
    assert_eq!(bench.configure(both("f/g")).await, Err("INVALID_REQUEST"));
    for value in ["", "synthetic key", "synthetic-key\n", "clé"] {
        let refused = ProviderKey::new(value.into()).unwrap_err();
        assert_eq!(refused.code(), "INVALID_REQUEST");
    }
    assert_eq!(bench.state().await, (0, vec![]));
    assert_eq!(bench.renew("h", 0, FIRST).await, Err("RESOURCE_NOT_FOUND"));

    // One of two simultaneous configurations wins, with its own keys.
    let other = request("j", 0, [Some((0, RENEWED)), Some((0, RENEWED))], "first");
    let (a, b) = tokio::join!(bench.configure(both("i")), bench.configure(other));
    let expected = if a.is_ok() { FIRST } else { RENEWED };
    assert_eq!(a.is_ok(), b.is_err());
    assert_eq!(a.err().or(b.err()), Some(CONFLICT));
    assert_eq!(bench.key("first").await.unwrap(), expected);

    // The same identifier never serves another request.
    let id = if expected == FIRST { "i" } else { "j" };
    let reused = request(id, 1, [None, None], "first");
    assert_eq!(bench.configure(reused).await, Err("OPERATION_CONFLICT"));
    assert_eq!(bench.renew(id, 1, FIRST).await, Err("OPERATION_CONFLICT"));

    // Another destination needs another connection, not the stored key.
    let mut moved = request("k", 1, [None, None], "first");
    moved.providers[0].provider.declaration.destination = "https://other.example.test/v1".into();
    assert_eq!(bench.configure(moved).await, Err(REAUTH));
    assert_eq!(bench.state().await.0, 1);
}

#[tokio::test]
async fn only_an_entitled_device_of_the_owner_changes_the_providers() {
    let bench = Bench::new().await;
    bench.configure(both("configure-1")).await.unwrap();
    let before = bench.state().await;
    let account = bench.account().to_owned();
    let next = || request("configure-2", 1, [None, None], "first");

    for reason in [None, Some("suspended")] {
        bench.write_policy("guest", &account, reason);
        assert_eq!(bench.configure(next()).await, Err("provider_forbidden"));
        let renewed = bench.renew("renew-1", 1, RENEWED).await;
        assert_eq!(renewed, Err("provider_forbidden"));
        let revoked = bench.revoke("revoke-1", "conn_first").await;
        assert_eq!(revoked, Err("provider_forbidden"));
        let read = bench.setup.state(&bench.owner).await.unwrap_err();
        assert_eq!(read.code(), "provider_forbidden");
    }
    bench.write_policy("owner", "account-other", None);
    assert_eq!(
        bench.configure(next()).await,
        Err("SPACE_IDENTITY_MISMATCH")
    );
    let revoked = bench.revoke("revoke-1", "conn_first").await;
    assert_eq!(revoked, Err("SPACE_IDENTITY_MISMATCH"));
    bench.write_policy("owner", &account, None);

    // Another account, session or device has no rights here.
    let changes: [fn(&mut Device); 3] = [
        |device| device.account_id = "account-other".into(),
        |device| device.session_id = "session-other".into(),
        |device| device.device_id = "device-other".into(),
    ];
    for change in changes {
        let mut other = bench.owner.clone();
        change(&mut other);
        let refused = bench.setup.configure(&other, next()).await.unwrap_err();
        assert_eq!(refused.code(), "forbidden");
        assert_eq!(
            bench.setup.state(&other).await.unwrap_err().code(),
            "forbidden"
        );
    }
    assert_eq!(bench.state().await, before);

    // Rights that are too old, or a suspension, still let the owner revoke.
    let now = bench.clock.now();
    bench.clock.0.store(now + MANDATE_MS, Ordering::Relaxed);
    assert_eq!(bench.configure(next()).await, Err("rights_expired"));
    let renewed = bench.renew("renew-1", 1, RENEWED).await;
    assert_eq!(renewed, Err("rights_expired"));
    let revoked = bench.revoke("revoke-1", "conn_first").await;
    assert!(revoked.unwrap().succeeded);
    bench.clock.0.store(now, Ordering::Relaxed);
    bench.write_policy("owner", &account, Some("suspended"));
    assert_eq!(bench.configure(next()).await, Err("SPACE_ADMISSION_CLOSED"));
    let revoked = bench.revoke("revoke-2", "conn_second").await;
    assert!(revoked.unwrap().succeeded);
    bench.write_policy("owner", &account, None);

    // A device that keeps only the other rights, then none.
    bench
        .sql(
            "UPDATE server_devices SET generation = generation + 1,
                 permissions_json = '[\"server.read\",\"connections.manage\"]'",
        )
        .await;
    assert_eq!(bench.configure(next()).await, Err("forbidden"));
    let revoked = bench.revoke("revoke-3", "conn_first").await;
    assert_eq!(revoked, Err("forbidden"));
    bench
        .sql(
            "UPDATE server_devices SET generation = generation + 1,
                 permissions_json = '[]', encryption_key = NULL",
        )
        .await;
    assert_eq!(bench.configure(next()).await, Err("forbidden"));
}

#[tokio::test]
async fn a_change_during_the_configuration_prevents_the_settings() {
    let bench = Bench::new().await;
    // The right disappears once the first key is stored.
    bench
        .sql(
            "CREATE TRIGGER synthetic_withdrawal AFTER UPDATE ON server_connections
             WHEN NEW.state = 'active' AND NEW.connection_id = 'conn_second'
             BEGIN UPDATE server_devices SET generation = generation + 1,
                 permissions_json = '[]', encryption_key = NULL; END",
        )
        .await;
    let refused = bench.configure(both("configure-1")).await;
    assert_eq!(refused, Err("forbidden"));
    assert_eq!(bench.default_model(), None);
    let settings = PersonalSettings::load(&bench.store, Kind::Owner).await;
    assert_eq!(settings.unwrap().generation(), 0);
}

#[tokio::test]
async fn a_right_withdrawn_between_two_keys_stops_the_second_one() {
    let bench = Bench::new().await;
    bench
        .sql(
            "CREATE TRIGGER synthetic_withdrawal AFTER UPDATE ON server_connections
             WHEN NEW.state = 'active' AND NEW.connection_id = 'conn_first'
             BEGIN UPDATE server_devices SET generation = generation + 1,
                 permissions_json = '[]', encryption_key = NULL; END",
        )
        .await;
    let refused = bench.configure(both("configure-1")).await;
    assert_eq!(refused, Err("forbidden"));
    // The first key preceded the withdrawal. The second one left no trace.
    assert_eq!(
        bench.connections().await,
        [connection("first", 1, "active")]
    );
    assert_eq!(bench.operations("configure-1").await, 1);
}

#[tokio::test]
async fn a_right_withdrawn_before_the_reservation_stops_a_renewal() {
    let bench = Bench::new().await;
    bench.configure(both("configure-1")).await.unwrap();
    // The vault cancels this older write after the first check of the renewal and
    // before its reservation. The right disappears at that exact point.
    let tx = bench.store.pool().begin_with("BEGIN IMMEDIATE").await;
    let first = provider("first").declaration;
    let older = operation(&bench.owner, "older".into(), &json!([])).unwrap();
    let reserved = reserve(
        tx.unwrap(),
        &older,
        &first.connection(1),
        WriteReason::Renewal,
    )
    .await;
    assert_eq!(reserved.unwrap(), None);
    bench
        .sql(
            "CREATE TRIGGER synthetic_withdrawal AFTER UPDATE ON server_connections
             WHEN OLD.pending_operation_id = 'older' AND NEW.pending_operation_id IS NULL
             BEGIN UPDATE server_devices SET generation = generation + 1,
                 permissions_json = '[]', encryption_key = NULL; END",
        )
        .await;
    let refused = bench.renew("renew-1", 1, RENEWED).await;
    assert_eq!(refused, Err("forbidden"));
    assert_eq!(bench.operations("renew-1").await, 0);
    assert_eq!(
        bench.connections().await[0],
        connection("first", 1, "active")
    );
    assert_eq!(bench.key("first").await.unwrap(), FIRST);
}

#[tokio::test]
async fn a_revocation_follows_what_was_committed_before_it() {
    let bench = Bench::new().await;
    bench.configure(both("configure-1")).await.unwrap();
    let account = bench.account().to_owned();
    let changes = [
        // A suspension that comes first does not prevent it.
        ("conn_second", "SELECT 1", None),
        (
            "conn_first",
            "UPDATE server_devices SET generation = generation + 1,
                 permissions_json = '[]', encryption_key = NULL",
            Some("forbidden"),
        ),
    ];
    for (id, change, refusal) in changes {
        // Another writer holds SQLite, so the revocation has to wait for it.
        let begun = bench.store.pool().begin_with("BEGIN IMMEDIATE").await;
        let mut writer = begun.unwrap();
        let mut revoked = Box::pin(bench.revoke(id, id));
        let waiting = tokio::time::timeout(Duration::from_millis(200), &mut revoked).await;
        assert!(waiting.is_err());
        bench.write_policy("owner", &account, Some("suspended"));
        sqlx::raw_sql(change).execute(&mut *writer).await.unwrap();
        writer.commit().await.unwrap();
        assert_eq!(revoked.await.err(), refusal);
    }
    let expected = [
        connection("first", 1, "active"),
        connection("second", 2, "revoked"),
    ];
    assert_eq!(bench.connections().await, expected);
    assert_eq!(bench.operations("conn_first").await, 0);
}

#[tokio::test]
async fn the_connection_of_another_service_is_not_reachable() {
    let bench = Bench::new().await;
    let mcp = ConnectionRef {
        id: "conn_first".into(),
        class: ConnectionClass::Mcp,
        binding_sha256: "b".repeat(64),
        generation: 0,
    };
    let operation = operation(&bench.owner, "mcp".into(), &json!([])).unwrap();
    let reason = WriteReason::Reconnection;
    let written = bench
        .store
        .write_secret(&operation, &mcp, reason, b"synthetic-key-mcp");
    assert!(written.await.unwrap().succeeded);
    assert_eq!(bench.state().await, (0, vec![]));
    let revoked = bench.revoke("revoke-1", "conn_first").await;
    assert_eq!(revoked, Err("RESOURCE_NOT_FOUND"));
    assert_eq!(bench.configure(both("configure-1")).await, Err(REAUTH));
    let mcp = ConnectionRef {
        generation: 1,
        ..mcp
    };
    assert!(bench.store.read_secret(&mcp).await.is_ok());
}
