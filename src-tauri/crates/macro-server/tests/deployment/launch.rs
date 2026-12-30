//! Launches of real published versions: real archive, library, SQLite, host
//! policy, engine and Argentic adapter. Only the model provider is simulated, by
//! an HTTP server of this process.
//!
//! The policy must belong to `root`. Each test therefore runs again in a child
//! process that loads `support/owners.c`, like the tests of the binary.
use super::{installation::*, *};
use argentic_runtime::{content_io::file_helper, harness::ArgenticAdapter030};
use macro_engine::schedule::{
    DepartureLauncher, Occurrence, Outcome, Planner, Refusal, Repeat, ScheduleStore,
    ScheduleTransaction, TimingInput,
};
use macro_server::{
    connect::canonical::millis,
    connections::providers::{ModelDeclaration, ProviderCatalog, ProviderDeclaration},
    host::Kind,
    recovery::{delete_run, StartupReport},
    schedule::Schedules,
};
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions};
use std::{process::Command, sync::mpsc, time::Duration};

const CHILD: &str = "MACRO_SERVER_TEST_LAUNCH";
const DESTINATION: &str = "https://models.example.test/v1";
const RELAY: &str = "https://relay.example.test";
const HOUR: i64 = 60 * MINUTE;
const DAY: i64 = 24 * HOUR;

/// The engine reads the files of an archive by running its own executable again.
/// The `main` of a host answers first. Here the test harness owns `main`, so this
/// forwards the inherited directory descriptor to the actual server binary.
#[used]
#[link_section = ".init_array"]
static READ_CONTENT: extern "C" fn() = {
    extern "C" fn read_content() {
        let args: Vec<_> = std::env::args_os().skip(1).collect();
        if args
            .first()
            .is_some_and(|first| first == file_helper::HELPER_ARGUMENT)
        {
            use std::os::unix::process::CommandExt;
            let _ = Command::new(env!("CARGO_BIN_EXE_macro-server"))
                .args(args)
                .exec();
            std::process::exit(1);
        }
    }
    read_content
};

/// Run the calling test in a child process, or tell that this is the child.
fn is_child(test: &str) -> bool {
    if std::env::var_os(CHILD).is_some() {
        return true;
    }
    let home = tempfile::tempdir().unwrap();
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args([
            "--exact",
            &format!("launch::{test}"),
            "--nocapture",
            "--include-ignored",
        ])
        .env(CHILD, "1")
        .env("TZ", "UTC")
        // Argentic needs a home for the paths of permissions, even an empty one.
        .env("HOME", home.path());
    let output = with_owners(command, &home.path().join("spaces").join(A))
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

#[path = "../support/provider.rs"]
mod provider;
use provider::Provider;

/// Change of the database by another connection.
#[derive(Clone)]
struct Database(PathBuf);

impl Database {
    fn change(&self, sql: &'static str) {
        let path = self.0.clone();
        let change = async move {
            let options = SqliteConnectOptions::new().filename(path);
            let mut db = options.connect().await.unwrap();
            sqlx::raw_sql(sql).execute(&mut db).await.unwrap();
        };
        std::thread::spawn(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(change)
        })
        .join()
        .unwrap();
    }
}

/// Called once, at the point of a launch that owns it.
type Hook = Arc<Mutex<Option<Box<dyn FnOnce() + Send>>>>;

fn call(hook: &Hook) {
    let hook = hook.lock().unwrap().take();
    if let Some(hook) = hook {
        hook();
    }
}

/// Simulated provider behind the destination that the user approved.
struct Models {
    declared: ProviderDeclaration,
    default_model: DefaultModel,
    base_url: String,
    prepared: Hook,
}

/// Choice of the owner, which a test may change at any time.
type DefaultModel = Arc<Mutex<Option<&'static str>>>;

impl ModelAccess for Models {
    fn declarations(&self) -> argentic_runtime::persistence::Result<Vec<ProviderDeclaration>> {
        Ok(vec![self.declared.clone()])
    }

    fn default_model(&self) -> argentic_runtime::persistence::Result<Option<String>> {
        Ok(self.default_model.lock().unwrap().map(str::to_owned))
    }

    fn adapter(
        &self,
        approved: &[ApprovedModel],
    ) -> argentic_runtime::persistence::Result<Arc<ArgenticAdapter030>> {
        let components: Vec<_> = approved.iter().map(|m| &*m.approved.component).collect();
        assert!(["agents/analyst", "agents/writer"].starts_with(&components));
        let expected = |component: &str| ApprovedModel {
            name: "demo/model".into(),
            effort: None,
            host_default: approved[0].host_default,
            local_network: false,
            approved: ModelUse {
                component: component.into(),
                provider: macro_server::deployment::Provider::OwnerProvider,
                provider_id: "provider-demo".into(),
                model_id: "model-demo".into(),
                destination: DESTINATION.into(),
            },
        };
        assert!(!approved.is_empty());
        assert_eq!(
            approved,
            components.into_iter().map(expected).collect::<Vec<_>>()
        );
        // The version is read. Its admission has not begun.
        call(&self.prepared);
        let mut config = json!({ "providers": { "demo": {
            "protocol": "chat-completions", "baseUrl": self.base_url, "models": ["model"],
        }}});
        if approved[0].host_default {
            config["defaultModel"] = json!("demo/model");
        }
        ArgenticAdapter030::new(serde_json::from_value(config).unwrap()).map(Arc::new)
    }
}

/// Read by a launch after the host policy, in its transaction.
#[derive(Clone)]
struct HookedClock(TestClock, Hook);

impl Clock for HookedClock {
    fn now(&self) -> i64 {
        call(&self.1);
        self.0.now()
    }
}

type TestLaunches = Arc<Launches<Models, HookedClock>>;

struct Fixture {
    server: Server,
    installation: Arc<Installation>,
    launches: Option<TestLaunches>,
    default_model: DefaultModel,
    prepared: Hook,
    admitted: Hook,
}

fn declaration(model: &str) -> ProviderDeclaration {
    ProviderDeclaration {
        connection_id: "connection_demo".into(),
        provider_id: "provider-demo".into(),
        destination: DESTINATION.into(),
        local_network: false,
        models: vec![ModelDeclaration {
            name: model.into(),
            model_id: "model-demo".into(),
            efforts: Vec::new(),
        }],
    }
}

fn open_policy() -> String {
    json!({
        "v": 1, "spaceId": A, "revision": 2, "kind": "owner", "admission": "open", "reason": null,
        "account": { "relayOrigin": RELAY, "accountId": "account-alice" },
    })
    .to_string()
}

#[path = "control.rs"]
mod control;
#[path = "detail.rs"]
mod detail;
#[path = "inventory.rs"]
mod inventory;
#[path = "lifecycle.rs"]
mod lifecycle;
#[path = "manual.rs"]
mod manual;
#[path = "mcp.rs"]
mod mcp;
#[path = "perimeter.rs"]
mod perimeter;
#[path = "private_files.rs"]
mod private_files;
#[path = "providers.rs"]
mod providers;
#[path = "remote.rs"]
mod remote;
#[path = "../support/report.rs"]
mod report;
use report::{archive, archive_files, archive_for, archive_with};
#[path = "skills.rs"]
mod skills;

impl Fixture {
    async fn unconfigured() -> Self {
        let installation = Arc::new(Installation::new());
        std::env::set_var("MACRO_SERVER_TEST_OWNERS", installation.path("owners"));
        assert_eq!(file_helper::initialize().unwrap(), None);
        let root = installation.create(A);
        let server = Server::at(root, installation.clone()).await;
        server
            .execute("UPDATE server_space SET rights_validated_at_ms = 1768028400000")
            .await;
        installation.write_policy(A, &open_policy());
        Self {
            server,
            installation,
            launches: None,
            default_model: DefaultModel::default(),
            prepared: Hook::default(),
            admitted: Hook::default(),
        }
    }

    async fn new(provider: &Provider) -> Self {
        let mut fixture = Self::unconfigured().await;
        let server = &mut fixture.server;
        let declared = declaration("demo/model");
        let connection = ConnectionRef {
            id: declared.connection_id.clone(),
            class: ConnectionClass::Model,
            binding_sha256: declared.binding_sha256(),
            generation: 0,
        };
        let operation = Operation {
            id: "operation-provider".into(),
            actor: "synthetic".into(),
            params_sha256: sha256_hex(b"connection_demo"),
        };
        assert!(
            server
                .store
                .write_secret(
                    &operation,
                    &connection,
                    WriteReason::Reconnection,
                    b"synthetic-key"
                )
                .await
                .unwrap()
                .succeeded
        );
        server.inspector.1 = Some(
            ProviderCatalog::open(&server.store, Kind::Owner, &[declared])
                .await
                .unwrap()
                .inspector()
                .with_entry_reviews(true),
        );
        server.qualified = [AgentCapability::Models, AgentCapability::PrivateFiles].into();
        server.start().await;
        fixture.open(provider).await;
        fixture
    }

    /// Open the launches again, as a new process would.
    async fn open(&mut self, provider: &Provider) -> StartupReport {
        self.open_with(provider, declaration("demo/model")).await
    }

    async fn open_with(
        &mut self,
        provider: &Provider,
        declared: ProviderDeclaration,
    ) -> StartupReport {
        let models = Models {
            declared,
            default_model: self.default_model.clone(),
            base_url: provider.base_url.clone(),
            prepared: self.prepared.clone(),
        };
        let (launches, report) = Launches::open_with_entry_reviews(
            self.server.store.clone(),
            models,
            HookedClock(self.server.clock.clone(), self.admitted.clone()),
            self.server.qualified.clone(),
            true,
        )
        .await
        .unwrap();
        self.launches = Some(launches);
        report
    }

    /// Publish and activate a version. Return its deployment.
    async fn publish(&self, target: Value, version: i64) -> Value {
        self.publish_archive(target, version, archive()).await
    }

    async fn publish_archive(&self, target: Value, version: i64, archive: Vec<u8>) -> Value {
        self.publish_with_inputs(
            target,
            version,
            archive,
            br#"{"schemaVersion":1,"hiddenAgentIds":[],"workingFolderMode":"perExecution"}"#,
            json!([{ "key": "orders", "type": "number", "value": "3" }]),
        )
        .await
    }

    async fn publish_with_inputs(
        &self,
        target: Value,
        version: i64,
        archive: Vec<u8>,
        settings: &[u8],
        inputs: Value,
    ) -> Value {
        let configuration = json!({ "start_message": null, "connections": [], "inputs": inputs });
        self.publish_configured(target, version, archive, settings, configuration)
            .await
    }

    async fn publish_configured(
        &self,
        target: Value,
        version: i64,
        archive: Vec<u8>,
        settings: &[u8],
        configuration: Value,
    ) -> Value {
        let prepared = self
            .prepare_configured(target, version, archive, settings, configuration)
            .await;
        let confirm = format!("operation-confirm-{version}");
        applied(self.server.confirm(&confirm, &prepared).await)["deployment"].clone()
    }

    async fn prepare_configured(
        &self,
        target: Value,
        version: i64,
        archive: Vec<u8>,
        settings: &[u8],
        configuration: Value,
    ) -> Value {
        let server = &self.server;
        let begin = format!("operation-begin-{version}");
        let mut body = server.begin_body(&begin, target, version, &archive);
        body["settings"] = json!({ "bytes": settings.len(), "sha256": sha256_hex(settings) });
        let begun = server.call("publication.begin", body).await.unwrap();
        let publication = id(&begun["receipt"]["result"]["publication_id"]);
        for (part, bytes) in [("archive", &archive[..]), ("settings", settings)] {
            server.chunk(&publication, part, 0, bytes).await.unwrap();
        }
        let prepared = server
            .call(
                "publication.prepare",
                json!({ "publication_id": publication, "configuration": configuration }),
            )
            .await
            .unwrap();
        assert_eq!(prepared["outcome"], "ready", "{prepared}");
        prepared
    }

    async fn launch(&self, operation: &str, deployment: &Value) -> Result<Launched, String> {
        self.launch_as(operation, "alice", deployment).await
    }

    async fn launch_as(
        &self,
        operation: &str,
        actor: &str,
        deployment: &Value,
    ) -> Result<Launched, String> {
        let request = LaunchRequest {
            operation_id: operation.into(),
            actor_id: actor.into(),
            deployment_id: id(&deployment["deployment_id"]),
            revision: deployment["revision"].as_i64().unwrap(),
        };
        let launched = self.launches.as_ref().unwrap().launch(request).await;
        launched.map_err(|error| {
            if error.code.chars().any(char::is_lowercase) {
                assert_eq!(error.message, "The deployment could not be started");
            }
            error.code
        })
    }

    /// Planner of the current launches, as the service would create it.
    fn planner(&self) -> Planner<impl ScheduleStore, impl DepartureLauncher> {
        self.launches.as_ref().unwrap().planner().unwrap()
    }

    fn set_clock(&self, now: i64) {
        self.server.clock.0.store(now, Relaxed);
    }

    /// Schedule the deployment as its user would agree from Paris.
    async fn schedule(
        &self,
        operation: &str,
        deployment: &Value,
        first: i64,
        repeat: Repeat,
    ) -> String {
        let request = schedule_request(operation, deployment, first, repeat);
        let scheduled = self.create_schedule(request).await.unwrap();
        assert!(!scheduled.replayed);
        scheduled.schedule_id
    }

    async fn create_schedule(&self, request: ScheduleRequest) -> Result<Scheduled, String> {
        let scheduled = self.launches.as_ref().unwrap().schedule(request).await;
        scheduled.map_err(|error| {
            assert_eq!(error.message, "The schedule could not be created");
            error.code
        })
    }

    async fn assert_nothing_scheduled(&self) {
        for table in [
            "architect_launch_schedules",
            "server_schedules",
            "server_departures",
            "server_operations WHERE kind = 'schedule.create'",
        ] {
            assert_eq!(self.server.count(table).await, 0, "{table}");
        }
    }

    /// Every departure as `state code`, with its last deadline and its run.
    async fn departures(&self) -> Vec<(String, i64, Option<String>)> {
        sqlx::query_as(
            "SELECT state || coalesce(' ' || code, ''), due_at_ms, system_id
             FROM server_departures ORDER BY due_at_ms, schedule_id",
        )
        .fetch_all(self.server.store.pool())
        .await
        .unwrap()
    }

    /// Wait for the verdict of the last run and the end of its workers, without
    /// telling the server.
    async fn verdict(&self) -> Value {
        for _ in 0..1000 {
            let state = self.state().await;
            let mut activations = state["activations"].as_array().unwrap().iter();
            if !state["verdict"].is_null() && activations.all(|found| found["physical"] == false) {
                return state["verdict"].clone();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the run did not end: {}", self.state().await);
    }

    /// Wait until every run ended.
    async fn finish(&self) {
        for _ in 0..1000 {
            self.launches.as_ref().unwrap().settle_runs().await.unwrap();
            if self.open_runs().await == 0 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the run did not end: {}", self.state().await);
    }

    async fn open_runs(&self) -> i64 {
        self.server
            .count("server_runs WHERE ended_at_ms IS NULL")
            .await
    }

    /// State of the last run in the journal of the engine.
    async fn state(&self) -> Value {
        let state: String = sqlx::query_scalar(
            "SELECT state_json FROM engine_flow030_runs ORDER BY rowid DESC LIMIT 1",
        )
        .fetch_one(self.server.store.pool())
        .await
        .unwrap();
        serde_json::from_str(&state).unwrap()
    }

    async fn operation(&self, operation: &str) -> (String, Value) {
        let (state, receipt): (String, String) = sqlx::query_as(
            "SELECT state, receipt_json FROM server_operations WHERE operation_id = ?",
        )
        .bind(operation)
        .fetch_one(self.server.store.pool())
        .await
        .unwrap();
        (state, serde_json::from_str(&receipt).unwrap())
    }

    fn folders(&self) -> Vec<PathBuf> {
        children(&self.server.root.join("data/agsdl-working-folders"))
    }

    async fn assert_nothing_started(&self) {
        for table in [
            "engine_start030_requests",
            "engine_flow030_runs",
            "architect_launch_runs",
            "architect_version_uses",
            "server_runs",
            "server_operations WHERE kind = 'run.launch'",
        ] {
            assert_eq!(self.server.count(table).await, 0, "{table}");
        }
        assert_eq!(self.folders(), Vec::<PathBuf>::new());
    }
}

impl Drop for Fixture {
    /// The retained copies are read-only, which prevents their removal.
    fn drop(&mut self) {
        fn unseal(path: &Path) {
            if path.symlink_metadata().is_ok_and(|found| found.is_dir()) {
                set_mode(path, 0o700);
                children(path).iter().for_each(|child| unseal(child));
            }
        }
        unseal(&self.server.root.join("config"));
    }
}

async fn wait_for_requests(provider: &Provider, count: usize) {
    for _ in 0..1000 {
        if provider.requests().len() >= count {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(provider.requests().len(), count);
}

/// Run started by the only departure of a pass.
fn started(settled: &[(Occurrence, Outcome)], due: i64) -> String {
    match settled {
        [(occurrence, Outcome::Started { system_id })] if occurrence.due_at_ms == due => {
            system_id.clone()
        }
        other => panic!("{other:?}"),
    }
}

fn schedule_request(
    operation: &str,
    deployment: &Value,
    first: i64,
    repeat: Repeat,
) -> ScheduleRequest {
    ScheduleRequest {
        operation_id: operation.into(),
        actor_id: "alice".into(),
        deployment_id: id(&deployment["deployment_id"]),
        revision: deployment["revision"].as_i64().unwrap(),
        timing: TimingInput {
            first_at_ms: first,
            time_zone: "Europe/Paris".into(),
            repeat,
        },
    }
}

fn new() -> Value {
    json!({ "kind": "new" })
}

#[tokio::test]
async fn a_published_version_starts_from_storage_once_per_operation() {
    if !is_child("a_published_version_starts_from_storage_once_per_operation") {
        return;
    }
    let provider = Provider::working();
    let mut fixture = Fixture::new(&provider).await;
    let deployment = fixture.publish(new(), 3).await;
    assert_eq!(deployment["run_started"], false);
    fixture.assert_nothing_started().await;

    // Only the files and the database remain from the publication.
    fixture.launches = None;
    fixture.server.restart().await;
    assert_eq!(fixture.open(&provider).await, StartupReport::default());
    let first = fixture.launch("operation-run-1", &deployment).await;
    let first = first.unwrap();
    assert!(!first.replayed);
    fixture.finish().await;

    let state = fixture.state().await;
    assert_eq!(state["verdict"], "succeeded", "{state}");
    let output = &state["activations"][0]["result"]["outputJson"];
    assert!(output.as_str().unwrap().contains("three orders"), "{state}");
    let requests = provider.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0]["model"], "model");
    let sent = requests[0]["messages"].to_string();
    for expected in ["Report the orders.", "Count every order once."] {
        assert!(sent.contains(expected), "{expected}: {sent}");
    }
    let tools = requests[0]["tools"].to_string();
    for forbidden in ["\"write\"", "\"edit\"", "\"shell\"", "\"bash\""] {
        assert!(!tools.contains(forbidden), "{tools}");
    }
    let listed = requests[1]["messages"].to_string();
    assert!(listed.contains("next_cursor"), "{listed}");

    let row: (String, i64, String, i64, String) = sqlx::query_as(
        "SELECT s.deployment_id, s.revision, s.operation_id, l.number, l.working_folder
         FROM server_runs s JOIN architect_launch_runs l USING (system_id)
         JOIN architect_version_uses u ON u.owner_id = s.system_id
         JOIN engine_start030_requests q USING (system_id) WHERE s.system_id = ?",
    )
    .bind(&first.system_id)
    .fetch_one(fixture.server.store.pool())
    .await
    .unwrap();
    assert_eq!(fixture.folders(), [PathBuf::from(&row.4)]);
    assert_eq!(
        (row.0, row.1, row.2.as_str(), row.3),
        (id(&deployment["deployment_id"]), 1, "operation-run-1", 3)
    );
    let receipt = json!({ "system_id": first.system_id, "code": null });
    assert_eq!(
        fixture.operation("operation-run-1").await,
        ("succeeded".into(), receipt)
    );

    // The same operation finds its run, even after a restart and a suspension.
    fixture.open(&provider).await;
    fixture
        .server
        .execute("UPDATE server_deployments SET state = 'suspended'")
        .await;
    let again = fixture.launch("operation-run-1", &deployment).await;
    let replayed = Launched {
        replayed: true,
        ..first.clone()
    };
    assert_eq!(again.unwrap(), replayed);
    fixture
        .server
        .execute("UPDATE server_deployments SET state = 'enabled'")
        .await;
    let conflict = Err("operation_conflict".to_owned());
    let other = fixture.launch_as("operation-run-1", "bob", &deployment);
    assert_eq!(other.await, conflict);
    let taken = fixture.launch("operation-confirm-3", &deployment).await;
    assert_eq!(taken, conflict);
    assert_eq!(provider.requests().len(), 2);

    // Another operation is another run.
    let second = fixture.launch("operation-run-2", &deployment).await;
    assert_ne!(second.unwrap().system_id, first.system_id);
    fixture.finish().await;
    assert_eq!(provider.requests().len(), 4);
    assert_eq!(fixture.server.count("server_runs").await, 2);
}

/// Tables that still name a run, whatever the column.
async fn naming(store: &SpaceStore, run: &str) -> Vec<String> {
    let tables: Vec<String> = sqlx::query_scalar(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
         AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name",
    )
    .fetch_all(store.pool())
    .await
    .unwrap();
    let mut found = Vec::new();
    for table in tables {
        let columns: Vec<String> = sqlx::query_scalar("SELECT name FROM pragma_table_info(?)")
            .bind(&table)
            .fetch_all(store.pool())
            .await
            .unwrap();
        let named: Vec<_> = columns
            .iter()
            .map(|column| format!("instr(CAST(\"{column}\" AS TEXT), ?1) > 0"))
            .collect();
        let query = format!(
            "SELECT EXISTS (SELECT 1 FROM \"{table}\" WHERE {})",
            named.join(" OR ")
        );
        let names: bool = sqlx::query_scalar(sqlx::AssertSqlSafe(query))
            .bind(run)
            .fetch_one(store.pool())
            .await
            .unwrap();
        if names {
            found.push(table);
        }
    }
    found
}

#[tokio::test]
async fn a_deleted_run_leaves_only_its_receipt_and_never_starts_again() {
    if !is_child("a_deleted_run_leaves_only_its_receipt_and_never_starts_again") {
        return;
    }
    let provider = Provider::working();
    let mut fixture = Fixture::new(&provider).await;
    let deployment = fixture.publish(new(), 3).await;
    let mut runs = Vec::new();
    for operation in ["operation-run-1", "operation-run-2"] {
        runs.push(fixture.launch(operation, &deployment).await.unwrap());
        fixture.finish().await;
    }
    let first = runs[0].system_id.clone();
    let named = naming(&fixture.server.store, &first).await;
    assert!(
        named.contains(&"engine_flow030_events".to_owned()),
        "{named:?}"
    );
    let receipt = fixture.operation("operation-run-1").await;
    let folder = |run: &str| {
        let run = run.to_owned();
        let pool = fixture.server.store.pool().clone();
        async move {
            sqlx::query_scalar::<_, String>(
                "SELECT working_folder FROM architect_launch_runs WHERE system_id = ?",
            )
            .bind(run)
            .fetch_one(&pool)
            .await
            .map(PathBuf::from)
            .unwrap()
        }
    };
    let (gone, kept) = (folder(&first).await, folder(&runs[1].system_id).await);
    let copies = fixture.server.root.join("config/agsdl-snapshots");
    assert_eq!(children(&copies).len(), 1);

    let account = Account {
        relay_origin: "https://relay.example.test".into(),
        account_id: "account-alice".into(),
    };
    fixture.launches.take().unwrap().shutdown().await.unwrap();
    let delete = async |space| delete_run(space, &account, &first).await.unwrap();
    fixture.server.offline(delete).await;
    assert_eq!(
        naming(&fixture.server.store, &first).await,
        ["server_operations"]
    );
    assert_eq!(fixture.folders(), [kept]);
    assert!(!gone.exists());
    // The other run uses the same version.
    assert_eq!(children(&copies).len(), 1);

    assert_eq!(fixture.open(&provider).await, StartupReport::default());
    assert_eq!(fixture.operation("operation-run-1").await, receipt);
    let requests = provider.requests().len();
    let again = fixture.launch("operation-run-1", &deployment).await;
    assert_eq!(
        again.unwrap(),
        Launched {
            replayed: true,
            ..runs[0].clone()
        }
    );
    assert_eq!(provider.requests().len(), requests);
    assert_eq!(fixture.server.count("server_runs").await, 1);

    // Without any run left, the version can still be started.
    fixture.launches.take().unwrap().shutdown().await.unwrap();
    let second = runs[1].system_id.clone();
    let delete = async |space| delete_run(space, &account, &second).await.unwrap();
    fixture.server.offline(delete).await;
    assert_eq!(children(&copies), Vec::<PathBuf>::new());
    fixture.open(&provider).await;
    let third = fixture.launch("operation-run-3", &deployment).await;
    assert!(!third.unwrap().replayed);
    fixture.finish().await;
    assert_eq!(fixture.state().await["verdict"], "succeeded");
}

#[tokio::test]
async fn a_change_during_the_preparation_refuses_the_departure() {
    if !is_child("a_change_during_the_preparation_refuses_the_departure") {
        return;
    }
    let provider = Provider::working();
    let mut fixture = Fixture::new(&provider).await;
    let deployment = fixture.publish(new(), 3).await;
    let database = Database(fixture.server.root.join("data/macro.db"));
    for (change, undo, code) in [
        (
            "UPDATE server_connections SET state = 'revoked' WHERE class = 'model'",
            "UPDATE server_connections SET state = 'active' WHERE class = 'model'",
            "CONNECTION_REAUTH_REQUIRED",
        ),
        (
            "UPDATE server_deployments SET state = 'suspended'",
            "UPDATE server_deployments SET state = 'enabled'",
            "deployment_suspended",
        ),
        (
            "UPDATE server_deployments SET mandate = 'revoked'",
            "UPDATE server_deployments SET mandate = 'active'",
            "mandate_revoked",
        ),
        (
            "BEGIN IMMEDIATE;
             INSERT INTO server_deployment_revisions
                 SELECT deployment_id, 2, blueprint_id, number, plan_sha256, configuration_json
                 FROM server_deployment_revisions;
             UPDATE server_deployments SET active_revision = 2;
             COMMIT;",
            "BEGIN IMMEDIATE;
             UPDATE server_deployments SET active_revision = 1;
             DELETE FROM server_deployment_revisions WHERE revision = 2;
             COMMIT;",
            "stale_revision",
        ),
        (
            "UPDATE server_space SET hold = 'restore'",
            "UPDATE server_space SET hold = 'none'",
            "SPACE_ADMISSION_CLOSED",
        ),
        (
            "UPDATE server_space SET account_id = 'account-bob'",
            "UPDATE server_space SET account_id = 'account-alice'",
            "SPACE_IDENTITY_MISMATCH",
        ),
        (
            "UPDATE server_space SET rights_validated_at_ms = 1",
            "UPDATE server_space SET rights_validated_at_ms = 1768028400000",
            "rights_expired",
        ),
    ] {
        let changed = database.clone();
        *fixture.prepared.lock().unwrap() = Some(Box::new(move || changed.change(change)));
        let refused = fixture.launch("operation-run-1", &deployment).await;
        assert_eq!(refused.unwrap_err(), code);
        assert!(fixture.prepared.lock().unwrap().is_none(), "{code}");
        fixture.assert_nothing_started().await;
        database.change(undo);
    }

    let installation = fixture.installation.clone();
    *fixture.prepared.lock().unwrap() = Some(Box::new(move || {
        installation.write_policy(A, &closed_policy(A, "associationRequired"));
    }));
    let refused = fixture.launch("operation-run-1", &deployment).await;
    assert_eq!(refused.unwrap_err(), "SPACE_ADMISSION_CLOSED");
    fixture.assert_nothing_started().await;
    fixture.installation.write_policy(A, &open_policy());

    // Expiry is exclusive, and setting the clock back afterwards gains nothing.
    fixture.server.advance(DAY);
    let refused = fixture.launch("operation-run-1", &deployment).await;
    assert_eq!(refused.unwrap_err(), "mandate_expired");
    fixture.server.advance(-DAY);
    let refused = fixture.launch("operation-run-1", &deployment).await;
    assert_eq!(refused.unwrap_err(), "clock_untrusted");
    fixture.assert_nothing_started().await;
    fixture
        .server
        .execute("UPDATE server_space SET clock_floor_ms = 0")
        .await;

    // The host no longer offers what the user approved.
    fixture
        .open_with(&provider, declaration("demo/other"))
        .await;
    let refused = fixture.launch("operation-run-1", &deployment).await;
    assert_eq!(refused.unwrap_err(), "model_unavailable");
    fixture.server.qualified.clear();
    fixture.open(&provider).await;
    let refused = fixture.launch("operation-run-1", &deployment).await;
    assert_eq!(refused.unwrap_err(), "capability_unavailable");
    fixture.assert_nothing_started().await;
    fixture.server.qualified = [AgentCapability::Models, AgentCapability::PrivateFiles].into();
    fixture.open(&provider).await;
    assert_eq!(provider.requests().len(), 0);

    // No refusal used the operation.
    let launched = fixture.launch("operation-run-1", &deployment).await;
    assert!(!launched.unwrap().replayed);
    fixture.finish().await;

    // An update replaces the version, and an altered copy never starts.
    let updated = fixture.publish(update(&deployment), 4).await;
    let refused = fixture.launch("operation-run-2", &deployment).await;
    assert_eq!(refused.unwrap_err(), "stale_revision");
    let copies = fixture.server.copies();
    assert_eq!(copies.len(), 2);
    for copy in copies {
        let path = copy.join("version.agsdl");
        let mut bytes = fs::read(&path).unwrap();
        bytes[40] ^= 1;
        fs::write(&path, bytes).unwrap();
    }
    let refused = fixture.launch("operation-run-2", &updated).await;
    assert_eq!(refused.unwrap_err(), "integrity_failed");
    assert_eq!(fixture.server.count("server_runs").await, 1);
}

#[tokio::test]
async fn a_version_without_a_model_only_starts_with_the_approved_default() {
    if !is_child("a_version_without_a_model_only_starts_with_the_approved_default") {
        return;
    }
    let provider = Provider::working();
    let mut fixture = Fixture::new(&provider).await;
    // Both names stand for the same model, so the plan cannot tell them apart.
    let mut declared = declaration("demo/model");
    let mut other = declared.models[0].clone();
    other.name = "demo/other".into();
    declared.models.push(other);
    let catalog =
        ProviderCatalog::open(&fixture.server.store, Kind::Owner, &[declared.clone()]).await;
    let catalog = catalog.unwrap().with_default_model(Some("demo/model"));
    fixture.server.inspector.1 = Some(catalog.inspector());
    fixture.server.start().await;
    fixture.open_with(&provider, declared).await;

    let archive = archive_for(json!({}));
    let deployment = fixture.publish_archive(new(), 3, archive.clone()).await;
    let stored: String =
        sqlx::query_scalar("SELECT configuration_json FROM server_deployment_revisions")
            .fetch_one(fixture.server.store.pool())
            .await
            .unwrap();
    let stored: Value = serde_json::from_str(&stored).unwrap();
    assert_eq!(stored["default_model"], "demo/model");
    assert_eq!(
        stored["plan"]["models"],
        json!([{ "component": "agents/analyst", "provider": "owner_provider",
            "provider_id": "provider-demo", "model_id": "model-demo", "destination": DESTINATION }])
    );

    // Another default, or none, never starts what was approved with the first.
    for (now, code) in [
        (Some("demo/other"), "plan_changed"),
        (Some("demo/absent"), "model_unavailable"),
        (None, "model_unavailable"),
    ] {
        *fixture.default_model.lock().unwrap() = now;
        let refused = fixture.launch("operation-run-1", &deployment).await;
        assert_eq!(refused.unwrap_err(), code, "{now:?}");
        fixture.assert_nothing_started().await;
    }
    // The same change between the preparation and the admission.
    *fixture.default_model.lock().unwrap() = Some("demo/model");
    let default_model = fixture.default_model.clone();
    *fixture.prepared.lock().unwrap() = Some(Box::new(move || {
        *default_model.lock().unwrap() = Some("demo/other");
    }));
    let refused = fixture.launch("operation-run-1", &deployment).await;
    assert_eq!(refused.unwrap_err(), "plan_changed");
    assert!(fixture.prepared.lock().unwrap().is_none());
    fixture.assert_nothing_started().await;
    assert_eq!(provider.requests().len(), 0);

    *fixture.default_model.lock().unwrap() = Some("demo/model");
    let launched = fixture.launch("operation-run-1", &deployment).await;
    assert!(!launched.unwrap().replayed);
    fixture.finish().await;
    assert_eq!(fixture.state().await["verdict"], "succeeded");
    assert_eq!(provider.requests()[0]["model"], "model");
    // The published archive is kept byte for byte.
    let copies = fixture.server.copies();
    assert_eq!(copies.len(), 1);
    assert_eq!(fs::read(copies[0].join("version.agsdl")).unwrap(), archive);

    // A version that names its model does not depend on the default.
    let named = fixture.publish(update(&deployment), 4).await;
    *fixture.default_model.lock().unwrap() = Some("demo/other");
    let launched = fixture.launch("operation-run-2", &named).await;
    assert!(!launched.unwrap().replayed);
    fixture.finish().await;
    assert_eq!(fixture.state().await["verdict"], "succeeded");
}

#[tokio::test]
async fn one_run_at_a_time_and_a_restart_never_resumes_it() {
    if !is_child("one_run_at_a_time_and_a_restart_never_resumes_it") {
        return;
    }
    let provider = Provider::start(|_| None);
    let mut fixture = Fixture::new(&provider).await;
    let deployment = fixture.publish(new(), 3).await;
    let (left, right) = tokio::join!(
        fixture.launch("operation-run-1", &deployment),
        fixture.launch("operation-run-1", &deployment),
    );
    let (left, right) = (left.unwrap(), right.unwrap());
    assert_eq!(left.system_id, right.system_id);
    assert_ne!(left.replayed, right.replayed);
    wait_for_requests(&provider, 1).await;
    let refused = fixture.launch("operation-run-2", &deployment).await;
    assert_eq!(refused.unwrap_err(), "deployment_busy");
    assert_eq!(fixture.server.count("engine_flow030_runs").await, 1);
    assert_eq!(fixture.folders().len(), 1);

    // As if the process had stopped before it wrote the receipt.
    fixture
        .server
        .execute(
            "INSERT INTO server_operations
             (operation_id, actor_id, kind, target_id, params_sha256, created_at_ms)
             SELECT 'operation-run-3', actor_id, kind, target_id, params_sha256, created_at_ms
             FROM server_operations WHERE operation_id = 'operation-run-1';
             UPDATE server_runs SET operation_id = 'operation-run-3';",
        )
        .await;
    let report = fixture.open(&provider).await;
    assert_eq!(report.interrupted_runs, [left.system_id.as_str()]);
    assert_eq!(report.started_operations.len(), 1);
    assert_eq!(fixture.open_runs().await, 0);
    let again = fixture.launch("operation-run-3", &deployment).await;
    assert_eq!(again.unwrap().system_id, left.system_id);
    assert_eq!(fixture.operation("operation-run-3").await.0, "succeeded");
    assert_eq!(provider.requests().len(), 1);
}

#[tokio::test]
async fn a_policy_closed_after_the_admission_starts_no_work() {
    if !is_child("a_policy_closed_after_the_admission_starts_no_work") {
        return;
    }
    // Once allowed to run, the agent still cannot leave its folder.
    let provider = Provider::start(|index| {
        Some(if index == 0 {
            ("read", json!({ "path": "/etc/passwd" }))
        } else {
            (
                "agsdl_submit_result",
                json!({ "results": { "report": "nothing read" } }),
            )
        })
    });
    let fixture = Fixture::new(&provider).await;
    let deployment = fixture.publish(new(), 3).await;
    // The transaction reads the clock after the policy. The run is committed.
    let installation = fixture.installation.clone();
    *fixture.admitted.lock().unwrap() = Some(Box::new(move || {
        installation.write_policy(A, &closed_policy(A, "associationRequired"));
    }));
    let refused = fixture.launch("operation-run-1", &deployment).await;
    assert_eq!(refused.unwrap_err(), "SPACE_ADMISSION_CLOSED");
    assert_eq!(fixture.server.count("server_runs").await, 1);
    assert_eq!(fixture.open_runs().await, 0);
    let (state, receipt) = fixture.operation("operation-run-1").await;
    assert_eq!(state, "failed");
    assert_eq!(receipt["code"], "SPACE_ADMISSION_CLOSED");

    // The refusal is the answer of the operation, even once the host reopens.
    fixture.installation.write_policy(A, &open_policy());
    let again = fixture.launch("operation-run-1", &deployment).await;
    assert_eq!(again.unwrap_err(), "SPACE_ADMISSION_CLOSED");
    assert_eq!(provider.requests().len(), 0);
    let next = fixture.launch("operation-run-2", &deployment).await;
    assert!(!next.unwrap().replayed);
    fixture.finish().await;
    assert_eq!(fixture.state().await["verdict"], "succeeded");
    let answer = provider.requests()[1]["messages"].to_string();
    assert!(
        answer.contains("outside the workspace") && !answer.contains("root:"),
        "{answer}"
    );
}

#[tokio::test]
async fn eight_in_paris_starts_one_real_run_a_day_on_a_utc_server() {
    if !is_child("eight_in_paris_starts_one_real_run_a_day_on_a_utc_server") {
        return;
    }
    assert_eq!(std::env::var("TZ").unwrap(), "UTC");
    let provider = Provider::working();
    let mut fixture = Fixture::new(&provider).await;
    // The clocks of Paris change in the night between the two departures.
    let first = millis("2026-03-28T07:00:00.000Z").unwrap();
    let second = millis("2026-03-29T06:00:00.000Z").unwrap();
    let agreed = first - 5 * MINUTE;
    fixture.set_clock(agreed);
    sqlx::query("UPDATE server_space SET rights_validated_at_ms = ?")
        .bind(agreed)
        .execute(fixture.server.store.pool())
        .await
        .unwrap();
    let deployment = fixture.publish(new(), 3).await;
    fixture
        .schedule("operation-daily", &deployment, first, Repeat::Daily)
        .await;

    let mut planner = fixture.planner();
    let mut runs = Vec::new();
    for (day, due) in [first, second].into_iter().enumerate() {
        fixture.set_clock(due - 1);
        let early = planner.tick().await;
        assert!(early.failures.is_empty(), "{early:?}");
        assert!(early.settled.is_empty() && early.refused.is_empty());
        fixture.set_clock(due);
        // Nothing but the planner records the end of the previous run.
        runs.push(started(&planner.tick().await.settled, due));
        assert!(planner.tick().await.settled.is_empty());
        assert_eq!(fixture.verdict().await, "succeeded");
        assert_eq!(provider.requests().len(), 2 * (day + 1));
    }

    // A new process, still within the tolerance, does not start it again.
    drop(planner);
    fixture.open(&provider).await;
    fixture.set_clock(second + 1000);
    let again = fixture.planner().tick().await;
    assert!(again.settled.is_empty() && again.refused.is_empty());
    assert_eq!(provider.requests().len(), 4);
    assert_eq!(fixture.server.count("engine_flow030_runs").await, 2);
    assert_eq!(
        fixture.departures().await,
        [
            ("started".into(), first, Some(runs[0].clone())),
            ("started".into(), second, Some(runs[1].clone())),
        ]
    );
    // The deadline identifies these runs. They have no operation.
    let linked: Vec<(String, i64, i64, Option<String>)> = sqlx::query_as(
        "SELECT s.system_id, l.due_at_ms, s.started_at_ms, s.operation_id
         FROM server_runs s JOIN architect_launch_schedule_runs l USING (system_id)
         JOIN architect_launch_runs USING (system_id)
         JOIN architect_version_uses u ON u.owner_id = s.system_id
         JOIN engine_start030_requests USING (system_id) ORDER BY l.due_at_ms",
    )
    .fetch_all(fixture.server.store.pool())
    .await
    .unwrap();
    assert_eq!(
        linked,
        [
            (runs[0].clone(), first, first, None),
            (runs[1].clone(), second, second, None),
        ]
    );
}

#[tokio::test]
async fn a_change_after_the_reservation_starts_nothing_and_is_not_caught_up() {
    if !is_child("a_change_after_the_reservation_starts_nothing_and_is_not_caught_up") {
        return;
    }
    let provider = Provider::working();
    let fixture = Fixture::new(&provider).await;
    let deployment = fixture.publish(new(), 3).await;
    let hourly = || Repeat::Hourly { hours: 1 };
    let mut due = START + HOUR;
    fixture
        .schedule("operation-hourly-1", &deployment, due, hourly())
        .await;
    let database = Database(fixture.server.root.join("data/macro.db"));
    let mut planner = fixture.planner();
    let mut expected = Vec::new();
    for (change, undo, code) in [
        (
            "UPDATE server_deployments SET mandate = 'revoked'",
            "UPDATE server_deployments SET mandate = 'active'",
            "mandate_revoked",
        ),
        (
            "UPDATE server_space SET rights_validated_at_ms = 1",
            "UPDATE server_space SET rights_validated_at_ms = 1768028400000",
            "rights_expired",
        ),
        (
            "UPDATE server_space SET account_id = 'account-bob'",
            "UPDATE server_space SET account_id = 'account-alice'",
            "SPACE_IDENTITY_MISMATCH",
        ),
        (
            "UPDATE server_connections SET state = 'revoked' WHERE class = 'model'",
            "UPDATE server_connections SET state = 'active' WHERE class = 'model'",
            "CONNECTION_REAUTH_REQUIRED",
        ),
        (
            "UPDATE server_deployments SET state = 'suspended'",
            "UPDATE server_deployments SET state = 'enabled'",
            "deployment_suspended",
        ),
        (
            "UPDATE architect_launch_schedules SET suspended = 1",
            "UPDATE architect_launch_schedules SET suspended = 0",
            "deployment_suspended",
        ),
        (
            "DELETE FROM architect_launch_schedules",
            "SELECT 1",
            "SCHEDULE_CANCELLED",
        ),
    ] {
        let changed = database.clone();
        *fixture.prepared.lock().unwrap() = Some(Box::new(move || changed.change(change)));
        fixture.set_clock(due);
        let report = planner.tick().await;
        assert!(report.failures.is_empty(), "{report:?}");
        let failed = Outcome::Failed { code: code.into() };
        assert_eq!(report.settled[0].1, failed);
        assert!(fixture.prepared.lock().unwrap().is_none(), "{code}");
        fixture.assert_nothing_started().await;
        database.change(undo);
        // The cause is gone, still on time: the deadline is not tried again.
        fixture.set_clock(due + 1000);
        let again = planner.tick().await;
        assert!(again.settled.is_empty() && again.refused.is_empty());
        expected.push((format!("failed {code}"), due, None));
        due += HOUR;
    }
    fixture
        .schedule("operation-hourly-2", &deployment, due, hourly())
        .await;

    // A hold also prevents the result. The reservation waits for its release.
    let changed = database.clone();
    *fixture.prepared.lock().unwrap() = Some(Box::new(move || {
        changed.change("UPDATE server_space SET hold = 'restore'");
    }));
    fixture.set_clock(due);
    let report = planner.tick().await;
    assert_eq!(report.failures[0].code, "SPACE_ADMISSION_CLOSED");
    database.change("UPDATE server_space SET hold = 'none'");
    let report = planner.tick().await;
    assert_eq!(report.settled[0].1, Outcome::Interrupted);
    expected.push(("interrupted".into(), due, None));
    fixture.assert_nothing_started().await;
    assert_eq!(fixture.departures().await, expected);
    assert_eq!(provider.requests().len(), 0);

    // Closed after the commit: the run exists, so the departure did start, but
    // the engine interrupts it before any work.
    due += HOUR;
    let (installation, admitted) = (fixture.installation.clone(), fixture.admitted.clone());
    *fixture.prepared.lock().unwrap() = Some(Box::new(move || {
        *admitted.lock().unwrap() = Some(Box::new(move || {
            installation.write_policy(A, &closed_policy(A, "associationRequired"));
        }));
    }));
    fixture.set_clock(due);
    let interrupted = started(&planner.tick().await.settled, due);
    assert_eq!(fixture.open_runs().await, 0);
    assert_eq!(provider.requests().len(), 0);
    fixture.installation.write_policy(A, &open_policy());

    due += HOUR;
    fixture.set_clock(due);
    let working = started(&planner.tick().await.settled, due);
    assert_ne!(working, interrupted);
    assert_eq!(fixture.verdict().await, "succeeded");
    assert_eq!(provider.requests().len(), 2);

    // Without a new validation, the mandate ends 24 hours after the agreement.
    fixture.set_clock(START + DAY);
    let report = planner.tick().await;
    let codes: Vec<_> = report.refused.iter().map(|r| r.refusal.code()).collect();
    assert_eq!(codes, ["schedule_missed", "mandate_expired"]);
    assert_eq!(fixture.server.count("server_runs").await, 2);
    assert_eq!(provider.requests().len(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_never_repeats_nor_catches_up_a_departure() {
    if !is_child("a_stop_never_repeats_nor_catches_up_a_departure") {
        return;
    }
    let provider = Provider::start(|_| None);
    let mut fixture = Fixture::new(&provider).await;
    let deployment = fixture.publish(new(), 3).await;
    let first = START + HOUR;
    let hourly = Repeat::Hourly { hours: 1 };
    let schedule_id = fixture
        .schedule("operation-hourly", &deployment, first, hourly)
        .await;

    // Stopped between the reservation and the run.
    fixture.set_clock(first);
    let schedules = Schedules::new(fixture.server.store.clone(), Kind::Owner);
    let mut tx = schedules.begin().await.unwrap();
    let occurrence = Occurrence {
        schedule_id: schedule_id.clone(),
        due_at_ms: first,
        scope: tx.schedule(&schedule_id).await.unwrap().unwrap().scope,
    };
    tx.reserve(&occurrence).await.unwrap();
    tx.commit().await.unwrap();
    drop(schedules);
    fixture.launches = None;
    fixture.server.restart().await;
    fixture.open(&provider).await;
    let mut planner = fixture.planner();
    let report = planner.tick().await;
    assert_eq!(report.settled, [(occurrence, Outcome::Interrupted)]);
    assert!(planner.tick().await.settled.is_empty());
    fixture.assert_nothing_started().await;

    // Stopped after the run, before its result: the planner disappears while the
    // version is prepared, and the launch ends without it.
    let second = first + HOUR;
    let (reached, is_reached) = mpsc::channel();
    let (release, is_released) = mpsc::channel::<()>();
    *fixture.prepared.lock().unwrap() = Some(Box::new(move || {
        reached.send(()).unwrap();
        is_released.recv().unwrap();
    }));
    fixture.set_clock(second);
    let pass = tokio::spawn(async move { planner.tick().await });
    tokio::task::spawn_blocking(move || is_reached.recv().unwrap())
        .await
        .unwrap();
    pass.abort();
    assert!(pass.await.unwrap_err().is_cancelled());
    release.send(()).unwrap();
    wait_for_requests(&provider, 1).await;
    let (state, due, system_id) = fixture.departures().await.pop().unwrap();
    assert_eq!((state.as_str(), due), ("reserved", second));
    let system_id = system_id.expect("linked in the transaction of the run");
    let report = fixture.open(&provider).await;
    assert_eq!(report.interrupted_runs, [system_id.as_str()]);
    let mut planner = fixture.planner();
    assert_eq!(started(&planner.tick().await.settled, second), system_id);
    assert_eq!(fixture.server.count("server_runs").await, 1);
    assert_eq!(fixture.open_runs().await, 0);

    // The next deadline starts normally. Its run then occupies the deployment.
    let third = second + HOUR;
    fixture.set_clock(third);
    let active = started(&planner.tick().await.settled, third);
    wait_for_requests(&provider, 2).await;
    fixture.set_clock(third + HOUR);
    let report = planner.tick().await;
    let system_id = Some(active);
    let busy = Refusal::DeploymentBusy { system_id };
    assert_eq!(report.refused[0].refusal, busy);
    assert!(report.settled.is_empty());

    // Two deadlines pass during a stop. The last one is only 30 seconds late.
    drop(planner);
    let last = third + 3 * HOUR;
    fixture.set_clock(last + 30_000);
    fixture.open(&provider).await;
    let mut planner = fixture.planner();
    let report = planner.tick().await;
    let missed = &report.refused[0];
    assert_eq!(missed.refusal, Refusal::Missed);
    assert_eq!(
        (missed.first_due_at_ms, missed.last_due_at_ms),
        (third + 2 * HOUR, last)
    );
    assert!(planner.tick().await.refused.is_empty());
    assert_eq!(fixture.server.count("server_runs").await, 2);
    assert_eq!(provider.requests().len(), 2);
}

#[tokio::test]
async fn a_schedule_is_created_once_per_operation_and_starts_nothing() {
    if !is_child("a_schedule_is_created_once_per_operation_and_starts_nothing") {
        return;
    }
    let provider = Provider::working();
    let mut fixture = Fixture::new(&provider).await;
    let deployment = fixture.publish(new(), 3).await;
    let first = START + HOUR;
    let request = schedule_request("operation-schedule-1", &deployment, first, Repeat::Daily);
    let (left, right) = tokio::join!(
        fixture.create_schedule(request.clone()),
        fixture.create_schedule(request.clone()),
    );
    let (left, right) = (left.unwrap(), right.unwrap());
    assert_eq!(left.schedule_id, right.schedule_id);
    assert_ne!(left.replayed, right.replayed);
    let schedule_id = left.schedule_id;

    let row: (String, i64, String, String, i64, i64, Option<i64>) = sqlx::query_as(
        "SELECT b.deployment_id, s.number, s.settings_json,
                json_extract(s.timing_json, '$.time_zone'), s.next_at_ms, s.suspended,
                b.handled_through_ms
         FROM architect_launch_schedules s JOIN server_schedules b ON b.schedule_id = s.id
         JOIN server_deployment_revisions r
             ON r.deployment_id = b.deployment_id AND r.blueprint_id = s.blueprint_id
         WHERE s.id = ?",
    )
    .bind(&schedule_id)
    .fetch_one(fixture.server.store.pool())
    .await
    .unwrap();
    let deployment_id = id(&deployment["deployment_id"]);
    let zone = "Europe/Paris".to_owned();
    assert_eq!(row, (deployment_id, 3, "{}".into(), zone, first, 0, None));
    let receipt = json!({ "schedule_id": schedule_id, "code": null });
    assert_eq!(
        fixture.operation("operation-schedule-1").await,
        ("succeeded".into(), receipt)
    );
    fixture.assert_nothing_started().await;

    // The identifier belongs to this author, this request and this kind.
    let conflict = || Err("operation_conflict".to_owned());
    type Change = fn(&mut ScheduleRequest);
    let changes: [Change; 7] = [
        |request| request.actor_id = "bob".into(),
        |request| request.deployment_id = "deployment-other".into(),
        |request| request.revision += 1,
        |request| request.timing.first_at_ms += 1,
        |request| request.timing.time_zone = "UTC".into(),
        |request| request.timing.repeat = Repeat::Once,
        |request| request.operation_id = "operation-confirm-3".into(),
    ];
    for change in changes {
        let mut other = request.clone();
        change(&mut other);
        assert_eq!(fixture.create_schedule(other).await, conflict());
    }
    let launched = fixture.launch("operation-schedule-1", &deployment).await;
    assert_eq!(launched.unwrap_err(), "operation_conflict");

    // A repetition finds its schedule after a restart, once the first departure
    // has passed and the space no longer admits anything.
    let report = fixture.open(&provider).await;
    assert_eq!(report, StartupReport::default());
    fixture.set_clock(first + 2 * DAY);
    fixture
        .installation
        .write_policy(A, &closed_policy(A, "associationRequired"));
    let again = fixture.create_schedule(request.clone()).await.unwrap();
    let replayed = Scheduled {
        schedule_id: schedule_id.clone(),
        replayed: true,
    };
    assert_eq!(again, replayed);
    fixture.installation.write_policy(A, &open_policy());
    fixture.set_clock(START);

    // Another operation is another schedule, and a launch keeps its identifier.
    let other = fixture
        .schedule("operation-schedule-2", &deployment, first, Repeat::Once)
        .await;
    assert_ne!(other, schedule_id);
    assert_eq!(fixture.server.count("architect_launch_schedules").await, 2);
    let launched = fixture.launch("operation-run-1", &deployment).await;
    assert!(!launched.unwrap().replayed);
    fixture.finish().await;
    let taken = schedule_request("operation-run-1", &deployment, first, Repeat::Daily);
    assert_eq!(fixture.create_schedule(taken).await, conflict());

    // A deleted schedule is not created again by its operation.
    fixture
        .server
        .execute("DELETE FROM architect_launch_schedules")
        .await;
    assert_eq!(fixture.create_schedule(request).await.unwrap(), replayed);
    assert_eq!(fixture.server.count("server_schedules").await, 0);
}

#[tokio::test]
async fn a_refused_schedule_leaves_nothing() {
    if !is_child("a_refused_schedule_leaves_nothing") {
        return;
    }
    let provider = Provider::working();
    let fixture = Fixture::new(&provider).await;
    let deployment = fixture.publish(new(), 3).await;
    let database = Database(fixture.server.root.join("data/macro.db"));
    let first = START + HOUR;
    let request = schedule_request("operation-schedule-1", &deployment, first, Repeat::Daily);
    for (change, undo, code) in [
        (
            "UPDATE server_deployments SET state = 'suspended'",
            "UPDATE server_deployments SET state = 'enabled'",
            "deployment_suspended",
        ),
        (
            "UPDATE server_deployments SET state = 'removed', mandate = 'none'",
            "UPDATE server_deployments SET state = 'enabled', mandate = 'active'",
            "not_found",
        ),
        (
            "UPDATE server_deployments SET mandate = 'none'",
            "UPDATE server_deployments SET mandate = 'active'",
            "mandate_missing",
        ),
        (
            "UPDATE server_deployments SET mandate = 'revoked'",
            "UPDATE server_deployments SET mandate = 'active'",
            "mandate_revoked",
        ),
        (
            "UPDATE server_space SET instance_id = 'instance-other'",
            "UPDATE server_space SET instance_id =
                 (SELECT instance_id FROM server_mandates LIMIT 1)",
            "mandate_scope",
        ),
        (
            "UPDATE server_space SET account_id = 'account-bob'",
            "UPDATE server_space SET account_id = 'account-alice'",
            "SPACE_IDENTITY_MISMATCH",
        ),
        (
            "UPDATE server_space SET hold = 'restore'",
            "UPDATE server_space SET hold = 'none'",
            "SPACE_ADMISSION_CLOSED",
        ),
        (
            "UPDATE server_space SET rights_validated_at_ms = 1",
            "UPDATE server_space SET rights_validated_at_ms = 1768028400000",
            "rights_expired",
        ),
        // The last write fails: the rows of the schedule go with it.
        (
            "CREATE TRIGGER synthetic_failure BEFORE INSERT ON server_operations
             BEGIN SELECT RAISE(ABORT, 'synthetic'); END",
            "DROP TRIGGER synthetic_failure",
            "STORAGE",
        ),
    ] {
        database.change(change);
        let refused = fixture.create_schedule(request.clone()).await;
        assert_eq!(refused.unwrap_err(), code);
        fixture.assert_nothing_scheduled().await;
        database.change(undo);
    }

    let guest = open_policy().replace("\"owner\"", "\"guest\"");
    for (policy, code) in [
        (
            closed_policy(A, "associationRequired"),
            "SPACE_ADMISSION_CLOSED",
        ),
        (guest, "capability_unavailable"),
    ] {
        fixture.installation.write_policy(A, &policy);
        let refused = fixture.create_schedule(request.clone()).await;
        assert_eq!(refused.unwrap_err(), code);
        fixture.assert_nothing_scheduled().await;
    }
    fixture.installation.write_policy(A, &open_policy());

    type Change = fn(&mut ScheduleRequest);
    let changes: [(Change, &str); 8] = [
        (|r| r.deployment_id = "other".into(), "not_found"),
        (|r| r.revision = 2, "stale_revision"),
        (|r| r.revision = -1, "stale_revision"),
        (
            |r| r.timing.time_zone = "+01:00".into(),
            "INVALID_SCHEDULE_TIME_ZONE",
        ),
        (
            |r| r.timing.time_zone = "Europe/Nowhere".into(),
            "INVALID_SCHEDULE_TIME_ZONE",
        ),
        (|r| r.timing.first_at_ms = START, "INVALID_SCHEDULE_DATE"),
        (
            |r| r.timing.repeat = Repeat::Hourly { hours: 0 },
            "INVALID_SCHEDULE_INTERVAL",
        ),
        (
            |r| r.timing.repeat = Repeat::Weekly { weekdays: vec![] },
            "INVALID_SCHEDULE_WEEKDAYS",
        ),
    ];
    for (change, code) in changes {
        let mut invalid = request.clone();
        change(&mut invalid);
        let refused = fixture.create_schedule(invalid).await;
        assert_eq!(refused.unwrap_err(), code);
        fixture.assert_nothing_scheduled().await;
    }

    // A selected revision must match the configuration approved in its plan.
    database.change(
        "BEGIN IMMEDIATE;
         INSERT INTO server_deployment_revisions
             SELECT deployment_id, 2, blueprint_id, number, plan_sha256,
                    json_set(configuration_json, '$.plan.configuration_sha256', printf('%064d', 0))
             FROM server_deployment_revisions WHERE revision = 1;
         UPDATE server_deployments SET active_revision = 2;
         COMMIT;",
    );
    let mut changed = request.clone();
    changed.revision = 2;
    let refused = fixture.create_schedule(changed).await;
    assert_eq!(refused.unwrap_err(), "integrity_failed");
    fixture.assert_nothing_scheduled().await;
    database.change(
        "BEGIN IMMEDIATE;
         UPDATE server_deployments SET active_revision = 1;
         DELETE FROM server_deployment_revisions WHERE revision = 2;
         COMMIT;",
    );

    // Expiry is exclusive, and setting the clock back afterwards gains nothing.
    let mut late = request.clone();
    late.timing.first_at_ms += 2 * DAY;
    fixture.server.advance(DAY);
    let refused = fixture.create_schedule(late).await;
    assert_eq!(refused.unwrap_err(), "mandate_expired");
    fixture.server.advance(-DAY);
    let refused = fixture.create_schedule(request.clone()).await;
    assert_eq!(refused.unwrap_err(), "clock_untrusted");
    fixture.assert_nothing_scheduled().await;
    database.change("UPDATE server_space SET clock_floor_ms = 0");

    // No refusal used the operation. An update then replaces the revision.
    assert!(!fixture.create_schedule(request).await.unwrap().replayed);
    let updated = fixture.publish(update(&deployment), 4).await;
    assert_eq!(updated["schedule"], "preserved");
    let stale = schedule_request("operation-schedule-2", &deployment, first, Repeat::Daily);
    let refused = fixture.create_schedule(stale).await;
    assert_eq!(refused.unwrap_err(), "stale_revision");
    fixture
        .schedule("operation-schedule-2", &updated, first, Repeat::Daily)
        .await;
    let numbers = "architect_launch_schedules WHERE number = 4";
    assert_eq!(fixture.server.count(numbers).await, 2);
    fixture.assert_nothing_started().await;
}

#[tokio::test]
async fn the_resident_planner_runs_with_connect_offline_and_stops_after_the_pass() {
    if !is_child("the_resident_planner_runs_with_connect_offline_and_stops_after_the_pass") {
        return;
    }
    run_resident(false).await;
}

#[tokio::test]
async fn the_resident_planner_never_starts_after_a_session_refusal() {
    if is_child("the_resident_planner_never_starts_after_a_session_refusal") {
        run_resident(true).await;
    }
}

async fn run_resident(refused: bool) {
    use macro_server::connect::{
        producer::{Instance, Producer},
        sealed::SealedSuite,
        session::{RelayOrigin, SigningKey},
        store::SpaceInstanceStore,
        transport::{RelayReply, RelayRequest, RelayTransport, Route, TransportError},
    };

    struct Relay {
        refused: bool,
    }
    impl RelayTransport for Relay {
        async fn send(&self, request: RelayRequest<'_>) -> Result<RelayReply, TransportError> {
            if !self.refused {
                return Err(TransportError::Offline);
            }
            match request.route {
                Route::Support => Ok(RelayReply {
                    status: 200,
                    body: br#"{"contracts":["macro-server-1"]}"#.to_vec(),
                }),
                Route::SessionChallenge { .. } => Ok(RelayReply {
                    status: 403,
                    body: Vec::new(),
                }),
                _ => panic!("a refused session must not receive requests"),
            }
        }
    }
    struct Offline;
    impl SealedSuite for Offline {
        fn public_key(&self) -> &str {
            "encryption"
        }
        fn seal(&self, _: &str, _: &[u8], _: &[u8]) -> Check<(String, Vec<u8>)> {
            unreachable!()
        }
        fn open(&self, _: &str, _: &str, _: &[u8], _: &[u8]) -> Check<Vec<u8>> {
            unreachable!()
        }
    }

    let provider = Provider::working();
    let fixture = Fixture::new(&provider).await;
    let deployment = fixture.publish(new(), 3).await;
    let due = START + 5 * MINUTE;
    fixture
        .schedule("operation-offline", &deployment, due, Repeat::Daily)
        .await;
    let origin = RelayOrigin::parse(RELAY).unwrap();
    let (signing_key, _) = SigningKey::generate().unwrap();
    let mut binding = fixture.server.binding.clone();
    binding.instance_signing_public_key = signing_key.public_key();
    let store = SpaceInstanceStore::open(&fixture.server.store, &origin, &binding)
        .await
        .unwrap();
    let mut producer = Producer::new(
        Relay { refused },
        store,
        fixture.server.clock.clone(),
        Instance {
            origin,
            binding,
            signing_key,
            suite: Offline,
            producer_generation: "generation-test".into(),
            enabled: [Capability::Mandates].into(),
        },
    )
    .unwrap();
    let (stop, receiver) = tokio::sync::watch::channel(false);
    if refused {
        let refusal = producer
            .run_with_launches(
                fixture.launches.as_ref().unwrap(),
                receiver,
                |_| panic!("unexpected resident step after refusal"),
                |_| panic!("unexpected scheduler tick after refusal"),
            )
            .await;
        assert_eq!(refusal, Err(Code("forbidden")));
        fixture.assert_nothing_started().await;
        return;
    }

    let mut passes = 0;
    let mut failures = 0;
    let clock = fixture.server.clock.clone();
    let run = producer.run_with_launches(
        fixture.launches.as_ref().unwrap(),
        receiver,
        |event| {
            assert_eq!(event, Err(Code("unavailable")));
            failures += 1;
        },
        |tick| {
            assert!(tick.failures.is_empty(), "{tick:?}");
            passes += 1;
            if passes == 1 {
                assert!(tick.settled.is_empty());
                clock.0.store(due, Relaxed);
            } else {
                started(&tick.settled, due);
                stop.send(true).unwrap();
            }
        },
    );
    tokio::time::timeout(Duration::from_secs(30), run)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(passes, 2);
    assert!(failures >= 2);
    assert_eq!(fixture.verdict().await, "succeeded");
    assert_eq!(fixture.server.count("engine_flow030_runs").await, 1);
}

#[tokio::test]
async fn service_shutdown_joins_the_live_call_and_never_restarts_it() {
    if !is_child("service_shutdown_joins_the_live_call_and_never_restarts_it") {
        return;
    }
    let provider = Provider::start(|_| None);
    let mut fixture = Fixture::new(&provider).await;
    let deployment = fixture.publish(new(), 3).await;
    let first = fixture
        .launch("operation-run-1", &deployment)
        .await
        .unwrap();
    wait_for_requests(&provider, 1).await;
    let launches = fixture.launches.as_ref().unwrap();
    tokio::time::timeout(Duration::from_secs(15), launches.shutdown())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(fixture.verdict().await, "cancelled");
    assert_eq!(launches.settle_runs().await.unwrap(), 0);
    assert_eq!(
        fixture
            .launch("operation-run-2", &deployment)
            .await
            .unwrap_err(),
        "unavailable"
    );
    let replay = fixture
        .launch("operation-run-1", &deployment)
        .await
        .unwrap();
    assert!(replay.replayed);
    assert_eq!(replay.system_id, first.system_id);
    fixture.launches = None;
    fixture.server.restart().await;
    assert_eq!(fixture.open(&provider).await, StartupReport::default());
    let replay = fixture
        .launch("operation-run-1", &deployment)
        .await
        .unwrap();
    assert!(replay.replayed);
    assert_eq!(replay.system_id, first.system_id);
    assert_eq!(provider.requests().len(), 1);
    assert_eq!(fixture.server.count("engine_flow030_runs").await, 1);
}
