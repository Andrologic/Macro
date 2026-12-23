//! Launches of real published versions: real archive, library, SQLite, host
//! policy, engine and Argentic adapter. Only the model provider is simulated, by
//! an HTTP server of this process.
//!
//! The policy must belong to `root`. Each test therefore runs again in a child
//! process that loads `support/owners.c`, like the tests of the binary.
use super::{installation::*, *};
use argentic_runtime::{content_io::file_helper, harness::ArgenticAdapter030};
use macro_server::{
    connections::providers::{ModelDeclaration, ProviderCatalog, ProviderDeclaration},
    host::Kind,
    recovery::StartupReport,
};
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    process::Command,
    time::Duration,
};

const CHILD: &str = "MACRO_SERVER_TEST_LAUNCH";
const DESTINATION: &str = "https://models.example.test/v1";
const RELAY: &str = "https://relay.example.test";
const DAY: i64 = 24 * 60 * MINUTE;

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
        .args(["--exact", &format!("launch::{test}"), "--nocapture"])
        .env(CHILD, "1")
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

/// Chat Completions server. `None` keeps the request without an answer.
struct Provider {
    base_url: String,
    requests: Arc<Mutex<Vec<Value>>>,
}

impl Provider {
    fn start(answer: impl Fn(usize) -> Option<(&'static str, Value)> + Send + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let seen = requests.clone();
        std::thread::spawn(move || {
            let mut held = Vec::new();
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let body = read_request(&stream);
                let index = {
                    let mut seen = seen.lock().unwrap();
                    seen.push(body);
                    seen.len() - 1
                };
                let Some((tool, arguments)) = answer(index) else {
                    held.push(stream);
                    continue;
                };
                let chunk = json!({ "choices": [{ "index": 0, "finish_reason": "tool_calls",
                    "delta": { "tool_calls": [{ "index": 0, "id": format!("call-{index}"),
                        "function": { "name": tool, "arguments": arguments.to_string() } }] } }] });
                let body = format!("data: {chunk}\n\ndata: [DONE]\n\n");
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\
                     content-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        Self { base_url, requests }
    }

    /// Lists the folder of the run, then submits the report.
    fn working() -> Self {
        Self::start(|index| {
            Some(if index % 2 == 0 {
                ("list", json!({ "path": "." }))
            } else {
                (
                    "agsdl_submit_result",
                    json!({ "results": { "report": "three orders" } }),
                )
            })
        })
    }

    fn requests(&self) -> Vec<Value> {
        self.requests.lock().unwrap().clone()
    }
}

fn read_request(stream: &TcpStream) -> Value {
    let mut reader = BufReader::new(stream);
    let mut length = 0;
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        if line == "\r\n" {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                length = value.trim().parse().unwrap();
            }
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).unwrap();
    serde_json::from_slice(&body).unwrap()
}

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
    base_url: String,
    prepared: Hook,
}

impl ModelAccess for Models {
    fn declarations(&self) -> argentic_runtime::persistence::Result<Vec<ProviderDeclaration>> {
        Ok(vec![self.declared.clone()])
    }

    fn adapter(
        &self,
        approved: &[ApprovedModel],
    ) -> argentic_runtime::persistence::Result<Arc<ArgenticAdapter030>> {
        assert_eq!(
            approved,
            [ApprovedModel {
                name: "demo/model".into(),
                effort: None,
                approved: ModelUse {
                    component: "agents/analyst".into(),
                    provider: macro_server::deployment::Provider::OwnerProvider,
                    provider_id: "provider-demo".into(),
                    model_id: "model-demo".into(),
                    destination: DESTINATION.into(),
                },
            }]
        );
        // The version is read. Its admission has not begun.
        call(&self.prepared);
        let config = json!({ "providers": { "demo": {
            "protocol": "chat-completions", "baseUrl": self.base_url, "models": ["model"],
        }}});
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

fn archive() -> Vec<u8> {
    let folder = tempfile::tempdir().unwrap();
    let project = json!({
        "projectFormat": "agsdl-project-2",
        "contract": "agsdl-0.5.0",
        "id": "daily-summary",
        "agents": { "analyst": {
            "harness": "argentic",
            "model": { "name": "demo/model" },
            "instructions": [{ "uri": "guide.md" }],
            "permissions": "read-only",
            "results": { "report": { "required": true, "schema": { "type": "string" } } }
        }},
        "flow": {
            "input": {
                "type": "object",
                "properties": { "orders": { "type": "integer" } },
                "required": ["orders"],
                "additionalProperties": false
            },
            "entry": "summarize",
            "steps": { "summarize": {
                "type": "agent", "agent": "analyst", "prompt": "Report the orders."
            }}
        }
    });
    fs::write(folder.path().join("agsdl.json"), project.to_string()).unwrap();
    fs::write(folder.path().join("guide.md"), "Count every order once.").unwrap();
    let mut bytes = Vec::new();
    argentic_runtime::source::OpenedSource::open_path(folder.path())
        .unwrap()
        .write_archive(&mut bytes)
        .unwrap();
    bytes
}

impl Fixture {
    async fn new(provider: &Provider) -> Self {
        let installation = Arc::new(Installation::new());
        std::env::set_var("MACRO_SERVER_TEST_OWNERS", installation.path("owners"));
        assert_eq!(file_helper::initialize().unwrap(), None);
        let root = installation.create(A);
        let mut server = Server::at(root, installation.clone()).await;
        server
            .execute("UPDATE server_space SET rights_validated_at_ms = 1768028400000")
            .await;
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
                .inspector(),
        );
        server.qualified = [AgentCapability::Models, AgentCapability::PrivateFiles].into();
        server.start().await;
        installation.write_policy(A, &open_policy());
        let mut fixture = Self {
            server,
            installation,
            launches: None,
            prepared: Hook::default(),
            admitted: Hook::default(),
        };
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
            base_url: provider.base_url.clone(),
            prepared: self.prepared.clone(),
        };
        let (launches, report) = Launches::open(
            self.server.store.clone(),
            models,
            HookedClock(self.server.clock.clone(), self.admitted.clone()),
            self.server.qualified.clone(),
        )
        .await
        .unwrap();
        self.launches = Some(launches);
        report
    }

    /// Publish and activate a version. Return its deployment.
    async fn publish(&self, target: Value, version: i64) -> Value {
        const SETTINGS: &[u8] =
            br#"{"schemaVersion":1,"hiddenAgentIds":[],"workingFolderMode":"perExecution"}"#;
        let (server, archive) = (&self.server, archive());
        let begin = format!("operation-begin-{version}");
        let mut body = server.begin_body(&begin, target, version, &archive);
        body["settings"] = json!({ "bytes": SETTINGS.len(), "sha256": sha256_hex(SETTINGS) });
        let begun = server.call("publication.begin", body).await.unwrap();
        let publication = id(&begun["receipt"]["result"]["publication_id"]);
        for (part, bytes) in [("archive", &archive[..]), ("settings", SETTINGS)] {
            server.chunk(&publication, part, 0, bytes).await.unwrap();
        }
        let configuration = json!({ "start_message": null, "connections": [],
            "inputs": [{ "key": "orders", "type": "number", "value": "3" }] });
        let prepared = server
            .call(
                "publication.prepare",
                json!({ "publication_id": publication, "configuration": configuration }),
            )
            .await
            .unwrap();
        assert_eq!(prepared["outcome"], "ready", "{prepared}");
        let confirm = format!("operation-confirm-{version}");
        applied(server.confirm(&confirm, &prepared).await)["deployment"].clone()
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
    for _ in 0..1000 {
        if !provider.requests().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(provider.requests().len(), 1);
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
