//! Publication and activation on synthetic spaces, with the real SQLite and
//! files. The relay is a double, and so is the archive reader except for
//! `a_real_personal_archive_*`: nothing here proves a network or a real right.
//! `launch` starts the published versions.
#![cfg(target_os = "linux")]
#[allow(dead_code, reason = "shared by every test target")]
#[path = "support/installation.rs"]
mod installation;
#[path = "deployment/launch.rs"]
mod launch;
#[allow(dead_code, reason = "shared by every test target")]
mod support;

use macro_server::{
    connect::{
        canonical::{encode_base64, sha256_hex},
        identity::{Binding, Usage},
        message::Message,
        operation::{Capability, Permission},
        producer::Clock,
        rights::{Actor, Device, Rights, RightsState, Scope},
        Check, Code,
    },
    connections::{ConnectionClass, ConnectionRef, Operation, WriteReason},
    deployment::*,
    host::Account,
    identity::{effective_uid, ContextError, ServerSpaceId, SpaceContext},
    lock::LockedSpace,
    store::SpaceStore,
    vault::SpaceKey,
};
use serde_json::{json, Value};
use sqlx::SqliteConnection;
use std::{
    any::Any,
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicI64, AtomicU32, Ordering::Relaxed},
        Arc, Mutex,
    },
    time::Duration,
};
use support::*;

const START: i64 = 1_768_028_400_000;
const MINUTE: i64 = 60_000;
const ARCHIVE: &[u8] = b"synthetic archive, version three";
const SETTINGS: &[u8] = b"{\"schemaVersion\":1}";

#[derive(Clone)]
struct TestClock(Arc<AtomicI64>);

impl Clock for TestClock {
    fn now(&self) -> i64 {
        self.0.load(Relaxed)
    }
}

#[derive(Clone)]
struct Inspector(Arc<Mutex<Inspection>>, Option<HostInspector>);

impl VersionInspector for Inspector {
    fn matches_default(&self, name: &str) -> Check<bool> {
        if let Some(real) = &self.1 {
            return real.matches_default(name);
        }
        Ok(
            matches!(&*self.0.lock().unwrap(), Inspection::Ready(needs) if needs.default_model.as_deref() == Some(name)),
        )
    }

    async fn inspect(&self, version: ReceivedVersion<'_>) -> Check<Inspection> {
        if let Some(real) = &self.1 {
            return real.inspect(version).await;
        }
        let archive = fs::read(version.archive).unwrap();
        if !archive.starts_with(b"synthetic") {
            return Err(Code("validation_failed"));
        }
        assert!(!fs::read(version.settings).unwrap().is_empty());
        Ok(self.0.lock().unwrap().clone())
    }
}

/// Rights and relay as the producer would supply them.
struct TestGate {
    clock: TestClock,
    generation: i64,
    sequence: i64,
    refusal: Option<Code>,
    validity: i64,
}

impl Gate for TestGate {
    async fn authorize(&self) -> Check<i64> {
        match self.refusal {
            Some(code) => Err(code),
            None => Ok(self.clock.now() + self.validity),
        }
    }
    async fn recheck(&self, _: &mut SqliteConnection, _: &Device, generation: i64) -> Check<i64> {
        if generation == self.generation {
            Ok(self.sequence)
        } else {
            Err(Code("stale_rights"))
        }
    }
}

struct Server {
    root: PathBuf,
    store: Arc<SpaceStore>,
    service: Option<Publications<Inspector, TestClock>>,
    clock: TestClock,
    inspector: Inspector,
    gate: TestGate,
    binding: Binding,
    rights: Rights,
    capabilities: BTreeSet<Capability>,
    qualified: Qualified,
    next: AtomicU32,
    _spaces: Box<dyn Any + Send + Sync>,
}

async fn lock_space(root: &Path) -> LockedSpace {
    // After a restart the old engine holds the lock until its next pass
    // observes the closed database. Keep the lock we acquire for the new store.
    let id = ServerSpaceId::parse(A).unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let context = SpaceContext::open(id.clone(), root.to_owned(), effective_uid()).unwrap();
            match context.lock() {
                Err(ContextError::Locked) => tokio::time::sleep(Duration::from_millis(10)).await,
                other => break other.unwrap(),
            }
        }
    })
    .await
    .expect("the space is still locked")
}

async fn open_store(root: &Path) -> Arc<SpaceStore> {
    let space = lock_space(root).await;
    let credentials = root.parent().unwrap();
    create_key(credentials);
    let key = SpaceKey::from_credentials(credentials).unwrap();
    Arc::new(SpaceStore::open(space, key).await.unwrap())
}

fn requirements() -> Requirements {
    let permission = |component: &str, capability, access, destination: Option<&str>| {
        let script = capability == AgentCapability::CustomScripts;
        PermissionUse {
            component: component.into(),
            capability,
            access,
            destination: destination.map(str::to_owned),
            subject_sha256: script.then(|| sha256_hex(b"script")),
        }
    };
    let (model, mcp) = ("https://models.example.test/v1", "https://mcp.example.test");
    Requirements {
        compilation_source_sha256: sha256_hex(b"compiled"),
        models: vec![ModelUse {
            component: "agents/main".into(),
            provider: Provider::OwnerProvider,
            provider_id: "provider-demo".into(),
            model_id: "model-demo".into(),
            destination: model.into(),
        }],
        default_model: None,
        connections: vec![ConnectionUse {
            component: "agents/main".into(),
            connection_id: "connection-demo".into(),
            destination: mcp.into(),
            secret_names: vec!["DEMO_TOKEN".into()],
        }],
        permissions: vec![
            permission("agents/main", AgentCapability::Models, "call", Some(model)),
            permission("agents/main", AgentCapability::RemoteMcp, "call", Some(mcp)),
            permission(
                "tools/report",
                AgentCapability::CustomScripts,
                "execute",
                None,
            ),
        ],
        mcp: Vec::new(),
    }
}

fn device(name: &str) -> Device {
    Device {
        account_id: "account-alice".into(),
        session_id: format!("session-{name}"),
        device_id: format!("device-{name}"),
    }
}

fn configuration() -> Value {
    json!({
        "start_message": null,
        "inputs": [{ "key": "shop", "type": "text", "value": "Demo" }],
        "connections": [{ "component": "agents/main", "connection_id": "connection-demo" }],
    })
}

fn source(version: i64) -> Value {
    json!({ "library_id": "library-alice", "system_id": "report", "version": version })
}

impl Server {
    async fn new() -> Self {
        let spaces = Spaces::new();
        let root = spaces.create(A);
        Self::at(root, spaces).await
    }

    /// Use an empty root, whose directory lives as long as `spaces`.
    async fn at(root: PathBuf, spaces: impl Any + Send + Sync) -> Self {
        let store = open_store(&root).await;
        sqlx::query(
            "UPDATE server_space SET hold = 'none', relay_origin = 'https://relay.example.test',
             account_id = 'account-alice', instance_id = 'instance-alice', rights_validated_at_ms = 1",
        )
        .execute(store.pool())
        .await
        .unwrap();
        let clock = TestClock(Arc::new(AtomicI64::new(START)));
        let device = device("one");
        let mut server = Self {
            root,
            store,
            service: None,
            inspector: Inspector(
                Arc::new(Mutex::new(Inspection::Ready(requirements()))),
                None,
            ),
            gate: TestGate {
                clock: clock.clone(),
                generation: 1,
                sequence: 0,
                refusal: None,
                validity: MINUTE,
            },
            clock,
            binding: Binding {
                association_id: "association-demo".into(),
                offer_sha256: sha256_hex(b"offer"),
                account_id: "account-alice".into(),
                machine_id: "machine-demo".into(),
                space_id: A.into(),
                instance_id: "instance-alice".into(),
                usage: Usage::Personal,
                machine_signing_public_key: "machine".into(),
                instance_signing_public_key: "signing".into(),
                instance_encryption_public_key: "encryption".into(),
            },
            rights: Rights {
                account_id: device.account_id,
                session_id: device.session_id,
                device_id: device.device_id,
                instance_id: "instance-alice".into(),
                generation: 1,
                state: RightsState::Granted,
                permissions: vec![
                    Permission::DeploymentsPublish,
                    Permission::DeploymentsActivate,
                ],
            },
            capabilities: [Capability::Publication, Capability::Receipts].into(),
            qualified: [
                AgentCapability::Models,
                AgentCapability::RemoteMcp,
                AgentCapability::CustomScripts,
            ]
            .into(),
            next: AtomicU32::new(0),
            _spaces: Box::new(spaces),
        };
        server.connect("connection-demo", 0).await;
        server.start().await;
        server
    }

    async fn start(&mut self) {
        self.service = None;
        let service = Publications::open(
            self.store.clone(),
            self.inspector.clone(),
            self.clock.clone(),
            self.qualified.clone(),
        );
        self.service = Some(service.await.unwrap());
    }

    /// Close everything, then read the space again from its files.
    async fn restart(&mut self) {
        self.offline(async |_| {}).await;
    }

    /// Restart, with one offline command between the two processes.
    async fn offline(&mut self, command: impl AsyncFnOnce(LockedSpace)) {
        self.service = None;
        self.store.pool().close().await;
        let other = Spaces::new();
        let unused = open_store(&other.create(A)).await;
        drop(std::mem::replace(&mut self.store, unused));
        command(lock_space(&self.root).await).await;
        self.store = open_store(&self.root).await;
        self.start().await;
    }

    async fn connect(&self, id: &str, generation: i64) {
        let operation = Operation {
            id: format!("operation-connect-{generation}"),
            actor: "synthetic".into(),
            params_sha256: sha256_hex(&[generation as u8]),
        };
        let connection = ConnectionRef {
            id: id.into(),
            class: ConnectionClass::Mcp,
            binding_sha256: sha256_hex(b"binding"),
            generation,
        };
        self.store
            .write_secret(
                &operation,
                &connection,
                WriteReason::Reconnection,
                b"synthetic",
            )
            .await
            .unwrap();
    }

    fn request(&self, operation: &str, body: Value) -> Message {
        Message::new(json!({
            "contract": "macro-server-1",
            "type": "request",
            "request_id": format!("request-{:04}", self.next.fetch_add(1, Relaxed)),
            "account_id": "account-alice",
            "instance_id": self.binding.instance_id,
            "operation": operation,
            "rights_generation": self.rights.generation,
            "body": body,
        }))
        .unwrap_or_else(|code| panic!("{operation}: {code}"))
    }

    async fn send(&self, request: &Message) -> Result<Value, &'static str> {
        let actor = Actor::Session {
            device: Device {
                account_id: self.rights.account_id.clone(),
                session_id: self.rights.session_id.clone(),
                device_id: self.rights.device_id.clone(),
            },
            active: true,
        };
        let scope = Scope {
            actor: &actor,
            binding: &self.binding,
            rights: Some(&self.rights),
            capabilities: &self.capabilities,
        };
        let service = self.service.as_ref().unwrap();
        match service.handle(request, scope, &self.gate).await {
            Ok(answer) => {
                request.validate_exchange(&answer).unwrap();
                Ok(answer.value()["result"].clone())
            }
            Err(code) => {
                // Every refusal can be sent to the client.
                Message::refusal(request, code).unwrap();
                Err(code.as_str())
            }
        }
    }

    async fn call(&self, operation: &str, body: Value) -> Result<Value, &'static str> {
        self.send(&self.request(operation, body)).await
    }

    fn begin_body(&self, operation: &str, target: Value, version: i64, archive: &[u8]) -> Value {
        json!({
            "operation_id": operation,
            "target": target,
            "source": source(version),
            "archive": { "bytes": archive.len(), "sha256": sha256_hex(archive) },
            "settings": { "bytes": SETTINGS.len(), "sha256": sha256_hex(SETTINGS) },
        })
    }

    async fn begin(&self, operation: &str, target: Value, version: i64, archive: &[u8]) -> String {
        let body = self.begin_body(operation, target, version, archive);
        let result = self.call("publication.begin", body).await.unwrap();
        assert_eq!(result["replayed"], false);
        id(&result["receipt"]["result"]["publication_id"])
    }

    async fn chunk(
        &self,
        publication: &str,
        part: &str,
        offset: usize,
        bytes: &[u8],
    ) -> Result<Value, &'static str> {
        let body = json!({
            "publication_id": publication,
            "part": part,
            "offset": offset,
            "bytes": bytes.len(),
            "sha256": sha256_hex(bytes),
            "data": encode_base64(bytes),
        });
        self.call("publication.chunk", body).await
    }

    /// Receive a whole version.
    async fn receive(
        &self,
        operation: &str,
        target: Value,
        version: i64,
        archive: &[u8],
    ) -> String {
        let publication = self.begin(operation, target, version, archive).await;
        self.chunk(&publication, "archive", 0, archive)
            .await
            .unwrap();
        let last = self.chunk(&publication, "settings", 0, SETTINGS).await;
        assert_eq!(last.unwrap()["state"], "complete");
        publication
    }

    async fn prepare(&self, publication: &str) -> Result<Value, &'static str> {
        let body = json!({ "publication_id": publication, "configuration": configuration() });
        self.call("publication.prepare", body).await
    }

    fn confirm_body(&self, operation: &str, prepared: &Value) -> Value {
        let plan = &prepared["plan"];
        let approvals: Vec<_> = plan["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|permission| &permission["approval_id"])
            .filter(|approval| !approval.is_null())
            .collect();
        json!({
            "operation_id": operation,
            "publication_id": plan["publication_id"],
            "plan_id": plan["plan_id"],
            "plan_sha256": prepared["plan_sha256"],
            "deployment_id": plan["deployment"]["deployment_id"],
            "expected_revision": plan["deployment"]["base_revision"],
            "approvals": approvals,
            "confirmation": "activate_deployment",
        })
    }

    async fn confirm(&self, operation: &str, prepared: &Value) -> Result<Value, &'static str> {
        let body = self.confirm_body(operation, prepared);
        self.call("publication.confirm", body).await
    }

    async fn recover_confirmation(&self, body: &Value, receipt: &Value) {
        let read = json!({
            "operation_id": body["operation_id"],
            "operation": "publication.confirm",
        });
        let found = self.call("operation.read", read).await.unwrap();
        assert_eq!(found["receipt"], *receipt);
        let retry = self
            .call("publication.confirm", body.clone())
            .await
            .unwrap();
        assert_eq!(retry["replayed"], true);
        assert_eq!(retry["receipt"], *receipt);
    }

    /// Publish and activate version 3. Return the applied result.
    async fn deploy(&self) -> Value {
        let new = json!({ "kind": "new" });
        let publication = self.receive("operation-begin-1", new, 3, ARCHIVE).await;
        let prepared = self.prepare(&publication).await.unwrap();
        applied(self.confirm("operation-confirm-1", &prepared).await)
    }

    async fn status(&self, publication: &str) -> Result<Value, &'static str> {
        let body = json!({ "publication_id": publication });
        self.call("publication.status", body).await
    }

    async fn count(&self, table: &str) -> i64 {
        let sql = format!("SELECT count(*) FROM {table}");
        sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
            .fetch_one(self.store.pool())
            .await
            .unwrap()
    }

    async fn execute(&self, sql: &'static str) {
        sqlx::raw_sql(sql).execute(self.store.pool()).await.unwrap();
    }

    async fn purge(&self) -> usize {
        self.service.as_ref().unwrap().purge().await.unwrap()
    }

    fn advance(&self, delay: i64) {
        self.clock.0.fetch_add(delay, Relaxed);
    }

    fn stage(&self, publication: &str) -> PathBuf {
        self.root.join("staging/publications").join(publication)
    }

    /// Unfinished files and copies of a reception.
    fn temporary(&self, publication: &str) -> Vec<PathBuf> {
        let mut found = children(&self.stage(publication));
        found.retain(|path| {
            let name = path.file_name().unwrap().to_str().unwrap();
            name.starts_with(".tmp-")
        });
        found
    }

    /// Version directories kept by the library.
    fn copies(&self) -> Vec<PathBuf> {
        let library = self.root.join("data/architect-library/blueprints");
        let mut found = Vec::new();
        for blueprint in children(&library) {
            found.extend(children(&blueprint.join("versions")));
        }
        found
    }
}

fn children(path: &Path) -> Vec<PathBuf> {
    fs::read_dir(path).map_or_else(
        |_| Vec::new(),
        |entries| entries.map(|entry| entry.unwrap().path()).collect(),
    )
}

fn id(value: &Value) -> String {
    value.as_str().unwrap().to_owned()
}

fn applied(result: Result<Value, &'static str>) -> Value {
    let receipt = &result.unwrap()["receipt"];
    assert_eq!(receipt["state"], "applied", "{receipt}");
    receipt["result"].clone()
}

fn update(deployment: &Value) -> Value {
    json!({
        "kind": "update",
        "deployment_id": deployment["deployment_id"],
        "expected_revision": deployment["revision"],
    })
}

#[tokio::test]
async fn a_confirmed_version_is_active_without_any_run_or_schedule() {
    let server = Server::new().await;
    server.advance(MINUTE);
    let result = server.deploy().await;
    let (deployment, mandate) = (&result["deployment"], &result["mandate"]);
    assert_eq!(deployment["revision"], 1);
    assert_eq!(deployment["version"], 3);
    assert_eq!(deployment["state"], "active");
    assert_eq!(deployment["schedule"], "none");
    assert_eq!(deployment["run_started"], false);
    assert_eq!(mandate["validated_at"], "2026-01-10T07:01:00.000Z");
    assert_eq!(mandate["expires_at"], "2026-01-11T07:01:00.000Z");
    for table in [
        "engine_start030_requests",
        "architect_launch_runs",
        "architect_launch_schedules",
        "server_runs",
    ] {
        assert_eq!(server.count(table).await, 0, "{table}");
    }
    let (state, plan): (String, String) = sqlx::query_as(
        "SELECT d.state || ':' || d.mandate || ':' || c.connection_id, r.plan_sha256
         FROM server_deployments d JOIN server_deployment_revisions r USING (deployment_id)
         JOIN server_revision_connections c USING (deployment_id)",
    )
    .fetch_one(server.store.pool())
    .await
    .unwrap();
    assert_eq!(state, "enabled:active:connection-demo");
    assert_eq!(plan, result["plan_sha256"]);

    // The space keeps its own private copy, and the received bytes are gone.
    let copies = server.copies();
    assert_eq!(copies.len(), 1);
    assert_eq!(fs::read(copies[0].join("version.agsdl")).unwrap(), ARCHIVE);
    let settings = copies[0].join("macro-settings.json");
    assert_eq!(fs::read(&settings).unwrap(), SETTINGS);
    use std::os::unix::fs::PermissionsExt;
    let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o7777;
    assert_eq!((mode(&copies[0]), mode(&settings)), (0o700, 0o600));
    let publication = id(&result["publication_id"]);
    assert_eq!(children(&server.stage(&publication)).len(), 1);
    let status = server.status(&publication).await.unwrap();
    assert_eq!(status["state"], "confirmed");
}

#[tokio::test]
async fn a_lost_receipt_is_found_again_without_a_second_effect() {
    let mut server = Server::new().await;
    let new = json!({ "kind": "new" });
    let begin = server.begin_body("operation-begin-1", new.clone(), 3, ARCHIVE);
    let first = server.call("publication.begin", begin.clone()).await;
    let again = server.call("publication.begin", begin).await.unwrap();
    assert_eq!(again["replayed"], true);
    assert_eq!(again["receipt"], first.unwrap()["receipt"]);
    let publication = id(&again["receipt"]["result"]["publication_id"]);
    server
        .chunk(&publication, "archive", 0, ARCHIVE)
        .await
        .unwrap();
    server
        .chunk(&publication, "settings", 0, SETTINGS)
        .await
        .unwrap();
    let prepared = server.prepare(&publication).await.unwrap();
    let confirm = server.confirm_body("operation-confirm-1", &prepared);
    let first = server.call("publication.confirm", confirm.clone()).await;
    let first = first.unwrap()["receipt"].clone();

    // After a restart and the end of the plan, the receipt is still the answer.
    server.restart().await;
    server.advance(2 * 24 * 60 * MINUTE);
    server.purge().await;
    server.gate.refusal = Some(Code("unavailable"));
    let again = server.call("publication.confirm", confirm.clone()).await;
    let again = again.unwrap();
    assert_eq!(
        (&again["receipt"], &again["replayed"]),
        (&first, &true.into())
    );
    assert_eq!(server.count("server_deployment_revisions").await, 1);

    let mut other = confirm.clone();
    other["approvals"] = json!([]);
    let conflict = Err("operation_conflict");
    assert_eq!(server.call("publication.confirm", other).await, conflict);
    let reused = server.begin_body("operation-confirm-1", new.clone(), 3, ARCHIVE);
    assert_eq!(server.call("publication.begin", reused).await, conflict);
    // Same identifiers as a connection operation of the space.
    let reused = server.begin_body("operation-connect-0", new, 3, ARCHIVE);
    assert_eq!(server.call("publication.begin", reused).await, conflict);

    // Another device reads the receipt, but does not repeat the command.
    let other = device("two");
    server.rights.session_id = other.session_id;
    server.rights.device_id = other.device_id;
    let repeated = server.call("publication.confirm", confirm).await;
    assert_eq!(repeated, conflict);
    let read = |id: &str, operation: &str| {
        server.request(
            "operation.read",
            json!({ "operation_id": id, "operation": operation }),
        )
    };
    let request = read("operation-confirm-1", "publication.confirm");
    let found = server.send(&request).await.unwrap();
    assert_eq!(found["receipt"], first);
    for request in [
        read("operation-confirm-1", "publication.begin"),
        read("operation-connect-0", "publication.begin"),
        read("operation-unknown-1", "publication.begin"),
    ] {
        assert_eq!(server.send(&request).await, Err("not_found"));
    }
    // Reading follows the permission of the original operation.
    server.rights.permissions = vec![Permission::DeploymentsPublish];
    assert_eq!(server.send(&request).await, Err("forbidden"));
}

#[tokio::test]
async fn reassociation_keeps_former_publication_receipts_out_of_the_new_instance() {
    let mut server = Server::new().await;
    let id = "operation-former";
    let body = server.begin_body(id, json!({"kind": "new"}), 3, ARCHIVE);
    server
        .call("publication.begin", body.clone())
        .await
        .unwrap();
    let service = server.service.as_ref().unwrap();
    assert!(service.receipt(id).await.unwrap().is_some());

    // A restore retains server_operations, but changes the bound instance.
    let replacement = "instance-alice-new";
    sqlx::query("UPDATE server_space SET instance_id = ?")
        .bind(replacement)
        .execute(server.store.pool())
        .await
        .unwrap();
    server.binding.instance_id = replacement.into();
    server.rights.instance_id = replacement.into();
    assert!(service.receipt(id).await.unwrap().is_none());
    let read = json!({"operation_id": id, "operation": "publication.begin"});
    assert_eq!(server.call("operation.read", read).await, Err("not_found"));
    assert_eq!(
        server.call("publication.begin", body).await,
        Err("operation_conflict")
    );
}

#[tokio::test]
async fn a_failed_activation_writes_nothing_and_can_be_repeated() {
    let mut server = Server::new().await;
    let new = json!({ "kind": "new" });
    let publication = server.receive("operation-begin-1", new, 3, ARCHIVE).await;
    let prepared = server.prepare(&publication).await.unwrap();
    for (table, trigger) in [
        (
            "server_deployment_revisions",
            "CREATE TRIGGER stop BEFORE INSERT ON server_deployment_revisions
             BEGIN SELECT RAISE(ABORT, 'synthetic'); END",
        ),
        (
            "server_operations",
            "CREATE TRIGGER stop BEFORE INSERT ON server_operations
             BEGIN SELECT RAISE(ABORT, 'synthetic'); END",
        ),
    ] {
        server.execute(trigger).await;
        let failed = server.confirm("operation-confirm-1", &prepared).await;
        assert_eq!(failed, Err("unavailable"), "{table}");
        server.execute("DROP TRIGGER stop").await;
        for table in [
            "architect_projects",
            "architect_versions",
            "server_deployments",
            "server_deployment_revisions",
        ] {
            assert_eq!(server.count(table).await, 0, "{table}");
        }
        // Copied before the transaction, but nothing refers to it.
        assert_eq!(server.copies().len(), 1);
    }
    server.restart().await;
    applied(server.confirm("operation-confirm-1", &prepared).await);
    assert_eq!(server.copies().len(), 1);
}

#[tokio::test]
async fn files_follow_an_activation_interrupted_after_its_commit() {
    let mut server = Server::new().await;
    let new = json!({ "kind": "new" });
    let publication = server.receive("operation-begin-1", new, 3, ARCHIVE).await;
    let prepared = server.prepare(&publication).await.unwrap();
    let stage = server.stage(&publication);
    let before = fs::read(stage.join("transfer.json")).unwrap();
    applied(server.confirm("operation-confirm-1", &prepared).await);

    // Put back what a stop just after the commit would have left.
    let rewind = || {
        fs::write(stage.join("transfer.json"), &before).unwrap();
        for (name, bytes) in [("archive", ARCHIVE), ("settings", SETTINGS)] {
            fs::write(stage.join(name), bytes).unwrap();
            set_mode(&stage.join(name), 0o600);
        }
    };
    rewind();
    let state = server.status(&publication).await.unwrap();
    assert_eq!(state["state"], "confirmed");
    let body = json!({ "operation_id": "operation-abort-1", "publication_id": publication });
    let abort = server.call("publication.abort", body).await;
    assert_eq!(abort, Err("stale_revision"));
    assert_eq!(server.prepare(&publication).await, Err("stale_revision"));
    let second = server.confirm("operation-confirm-2", &prepared).await;
    assert_eq!(second.unwrap()["receipt"]["failure"], "stale_revision");

    server.restart().await;
    assert!(!stage.join("archive").exists());
    let state = server.status(&publication).await.unwrap();
    assert_eq!(state["state"], "confirmed");
    assert_eq!(server.copies().len(), 1);
}

#[tokio::test]
async fn a_reception_resumes_at_its_cursor_and_refuses_wrong_bytes() {
    let mut server = Server::new().await;
    let new = json!({ "kind": "new" });
    let publication = server
        .begin("operation-begin-1", new.clone(), 3, ARCHIVE)
        .await;
    let (head, tail) = ARCHIVE.split_at(10);
    server
        .chunk(&publication, "archive", 0, head)
        .await
        .unwrap();
    let again = server
        .chunk(&publication, "archive", 0, head)
        .await
        .unwrap();
    assert_eq!(again["archive"]["next_offset"], 10);
    for (offset, bytes) in [(0, &ARCHIVE[..4]), (4, tail), (12, tail)] {
        let refused = server.chunk(&publication, "archive", offset, bytes).await;
        assert_eq!(refused, Err("stale_revision"), "{offset}");
    }
    let refused = server.chunk(&publication, "archive", 10, ARCHIVE).await;
    assert_eq!(refused, Err("resource_limit"));
    assert_eq!(server.prepare(&publication).await, Err("validation_failed"));

    // Bytes written without their cursor are replaced.
    let file = server.stage(&publication).join("archive");
    fs::write(
        &file,
        [head, b"interrupted chunk, longer than the archive"].concat(),
    )
    .unwrap();
    server.restart().await;
    let state = server.status(&publication).await.unwrap();
    assert_eq!(state["archive"]["next_offset"], 10);
    server
        .chunk(&publication, "archive", 10, tail)
        .await
        .unwrap();
    assert_eq!(fs::read(&file).unwrap(), ARCHIVE);

    // Each chunk is intact, but the file is not the announced one.
    let other = server.begin("operation-begin-2", new, 3, ARCHIVE).await;
    let wrong = [b'x'; ARCHIVE.len()];
    let refused = server.chunk(&other, "archive", 0, &wrong).await;
    assert_eq!(refused, Err("integrity_failed"));
    let refused = server.chunk(&other, "archive", 0, ARCHIVE).await;
    assert_eq!(refused, Err("transfer_expired"));
    assert_eq!(server.prepare(&other).await, Err("transfer_expired"));
    assert!(!server.stage(&other).join("archive").exists());
}

#[tokio::test]
async fn an_unusable_version_or_a_changed_file_is_never_activated() {
    let server = Server::new().await;
    let new = json!({ "kind": "new" });
    let publication = server
        .receive("operation-begin-1", new.clone(), 3, b"not an archive")
        .await;
    assert_eq!(server.prepare(&publication).await, Err("validation_failed"));

    let publication = server.receive("operation-begin-2", new, 3, ARCHIVE).await;
    let prepared = server.prepare(&publication).await.unwrap();
    let mut changed = ARCHIVE.to_vec();
    changed[12] ^= 1;
    fs::write(server.stage(&publication).join("archive"), changed).unwrap();
    let result = server.confirm("operation-confirm-1", &prepared).await;
    assert_eq!(result.unwrap()["receipt"]["failure"], "integrity_failed");
    assert_eq!(server.count("server_deployments").await, 0);
    assert!(server.copies().is_empty());
    assert!(server.temporary(&publication).is_empty());
}

#[tokio::test]
async fn a_record_that_differs_from_the_confirmed_plan_is_refused() {
    let server = Server::new().await;
    let new = json!({ "kind": "new" });
    let publication = server.receive("operation-begin-1", new, 3, ARCHIVE).await;
    let prepared = server.prepare(&publication).await.unwrap();
    let path = server.stage(&publication).join("transfer.json");
    let original = fs::read(&path).unwrap();
    let changes = [
        ("/prepared/configuration/inputs/0/value", json!("Other")),
        ("/source/system_id", json!("other-system")),
        ("/deployment_id", json!("deployment-other")),
        ("/transfer/archive/sha256", json!(sha256_hex(b"other"))),
        ("/transfer/settings/sha256", json!(sha256_hex(b"other"))),
    ];
    for (number, (field, value)) in changes.into_iter().enumerate() {
        let mut record: Value = serde_json::from_slice(&original).unwrap();
        *record.pointer_mut(field).unwrap() = value;
        fs::write(&path, record.to_string()).unwrap();
        let operation = format!("operation-refused-{number}");
        let result = server.confirm(&operation, &prepared).await.unwrap();
        assert_eq!(result["receipt"]["failure"], "integrity_failed", "{field}");
        assert_eq!(server.count("server_deployments").await, 0);
    }
    fs::write(&path, &original).unwrap();
    applied(server.confirm("operation-confirm-1", &prepared).await);
}

#[tokio::test]
async fn a_kept_version_is_checked_on_disk_before_it_is_used_again() {
    let server = Server::new().await;
    let first = server.deploy().await;
    let publication = server
        .receive(
            "operation-begin-2",
            update(&first["deployment"]),
            3,
            ARCHIVE,
        )
        .await;
    let prepared = server.prepare(&publication).await.unwrap();
    let copy = server.copies().remove(0);
    let moved = server.root.join("moved");
    let refuse = async |operation: &str| {
        let result = server.confirm(operation, &prepared).await.unwrap();
        assert_eq!(result["receipt"]["failure"], "integrity_failed");
        assert_eq!(server.count("server_deployment_revisions").await, 1);
    };
    for (name, bytes) in [
        ("version.agsdl", ARCHIVE),
        ("macro-settings.json", SETTINGS),
    ] {
        let path = copy.join(name);
        let mut altered = bytes.to_vec();
        altered[3] ^= 1;
        fs::write(&path, altered).unwrap();
        refuse(&format!("operation-altered-{name}")).await;
        fs::remove_file(&path).unwrap();
        refuse(&format!("operation-missing-{name}")).await;
        fs::write(&path, bytes).unwrap();
        set_mode(&path, 0o600);
    }
    fs::rename(&copy, &moved).unwrap();
    refuse("operation-missing-copy").await;
    fs::rename(&moved, &copy).unwrap();
    let second = applied(server.confirm("operation-confirm-2", &prepared).await);
    assert_eq!(second["deployment"]["revision"], 2);
    assert_eq!(server.copies(), [copy]);
}

#[tokio::test]
async fn an_expired_plan_stays_expired_when_the_clock_goes_back() {
    // Refused with a receipt, then with the whole reception expired.
    for delay in [PLAN_MS, TRANSFER_MS] {
        let mut server = Server::new().await;
        let new = json!({ "kind": "new" });
        let publication = server.receive("operation-begin-1", new, 3, ARCHIVE).await;
        let prepared = server.prepare(&publication).await.unwrap();
        server.advance(delay);
        let refused = server.confirm("operation-refused-1", &prepared).await;
        if delay == PLAN_MS {
            assert_eq!(refused.unwrap()["receipt"]["failure"], "plan_expired");
        } else {
            assert_eq!(refused, Err("transfer_expired"));
        }
        let floor: i64 = sqlx::query_scalar("SELECT clock_floor_ms FROM server_space")
            .fetch_one(server.store.pool())
            .await
            .unwrap();
        assert_eq!(floor, START + delay);
        server.advance(-delay);
        server.start().await;
        let again = server.confirm("operation-refused-2", &prepared).await;
        assert!(again.is_err(), "{again:?}");
        assert_eq!(server.count("server_deployments").await, 0);
    }
}

#[tokio::test]
async fn interrupted_copies_do_not_accumulate() {
    let mut server = Server::new().await;
    let new = json!({ "kind": "new" });
    let publication = server.receive("operation-begin-1", new, 3, ARCHIVE).await;
    let prepared = server.prepare(&publication).await.unwrap();
    let stage = server.stage(&publication);
    let interrupt = || {
        let copy = stage.join(".tmp-interrupted");
        fs::create_dir(&copy).unwrap();
        fs::write(copy.join("version.agsdl"), ARCHIVE).unwrap();
        fs::write(stage.join(".tmp-record"), "{").unwrap();
    };
    // A restart removes them and keeps the open reception.
    interrupt();
    server.restart().await;
    assert!(server.temporary(&publication).is_empty());
    let state = server.status(&publication).await.unwrap();
    assert_eq!(state["state"], "prepared");

    // So does another attempt, even one that fails after its copy.
    interrupt();
    let library = server.root.join("data/architect-library");
    fs::write(&library, "").unwrap();
    for _ in 0..2 {
        let failed = server.confirm("operation-confirm-1", &prepared).await;
        assert_eq!(failed, Err("unavailable"));
        assert!(server.temporary(&publication).is_empty());
    }
    fs::remove_file(&library).unwrap();
    applied(server.confirm("operation-confirm-1", &prepared).await);
}

#[tokio::test]
async fn rights_capabilities_and_the_space_are_checked_at_each_effect() {
    let mut server = Server::new().await;
    let new = json!({ "kind": "new" });
    let publication = server
        .receive("operation-begin-1", new.clone(), 3, ARCHIVE)
        .await;
    let prepared = server.prepare(&publication).await.unwrap();

    let full = server.rights.permissions.clone();
    server.rights.permissions = vec![Permission::DeploymentsPublish];
    let refused = server.confirm("operation-confirm-1", &prepared).await;
    assert_eq!(refused, Err("forbidden"));
    server.rights.permissions = vec![Permission::DeploymentsActivate];
    assert_eq!(server.status(&publication).await, Err("forbidden"));
    server.rights.permissions = full;

    server.capabilities.remove(&Capability::Publication);
    let refused = server.confirm("operation-confirm-1", &prepared).await;
    assert_eq!(refused, Err("capability_unavailable"));
    server.capabilities.insert(Capability::Publication);

    // The rights change between the authorization and the transaction.
    server.gate.generation = 2;
    let refused = server.confirm("operation-confirm-1", &prepared).await;
    assert_eq!(refused, Err("stale_rights"));
    let body = server.begin_body("operation-begin-2", new, 3, ARCHIVE);
    let refused = server.call("publication.begin", body).await;
    assert_eq!(refused, Err("stale_rights"));
    server.gate.generation = 1;

    for (refusal, validity, expected) in [
        (Some(Code("session_revoked")), MINUTE, "session_revoked"),
        (None, 0, "unavailable"),
    ] {
        server.gate.refusal = refusal;
        server.gate.validity = validity;
        let refused = server.confirm("operation-confirm-1", &prepared).await;
        assert_eq!(refused, Err(expected));
    }
    server.gate.validity = MINUTE;

    for (sql, undo, expected) in [
        (
            "UPDATE server_space SET hold = 'restore'",
            "UPDATE server_space SET hold = 'none'",
            "unavailable",
        ),
        (
            "UPDATE server_space SET instance_id = 'instance-other'",
            "UPDATE server_space SET instance_id = 'instance-alice'",
            "not_found",
        ),
        // A clock set back would extend the mandate.
        (
            "UPDATE server_space SET clock_floor_ms = 1768028400001",
            "UPDATE server_space SET clock_floor_ms = 0",
            "unavailable",
        ),
    ] {
        server.execute(sql).await;
        let refused = server.confirm("operation-confirm-1", &prepared).await;
        assert_eq!(refused, Err(expected), "{sql}");
        server.execute(undo).await;
    }
    // None of these refusals consumed the operation.
    assert_eq!(server.count("server_deployments").await, 0);
    applied(server.confirm("operation-confirm-1", &prepared).await);
}

#[tokio::test]
async fn a_definitive_refusal_is_a_receipt_that_does_not_change() {
    let mut server = Server::new().await;
    let new = json!({ "kind": "new" });
    let publication = server.receive("operation-begin-1", new, 3, ARCHIVE).await;
    let old = server.prepare(&publication).await.unwrap();
    let prepared = server.prepare(&publication).await.unwrap();
    let failure = |result: Result<Value, &'static str>| {
        let result = result.unwrap();
        assert_eq!(result["receipt"]["state"], "rejected");
        id(&result["receipt"]["failure"])
    };
    let result = server.confirm("operation-refused-1", &old).await;
    assert_eq!(failure(result), "plan_changed");
    let mut body = server.confirm_body("operation-refused-2", &prepared);
    body["approvals"] = json!([]);
    let result = server.call("publication.confirm", body).await;
    assert_eq!(failure(result), "forbidden");

    // The space no longer qualifies a capability of the plan.
    let qualified = server.qualified.clone();
    server.qualified.remove(&AgentCapability::CustomScripts);
    server.start().await;
    let refused = server.confirm_body("operation-refused-3", &prepared);
    let result = server.call("publication.confirm", refused.clone()).await;
    assert_eq!(failure(result), "capability_unavailable");
    server.qualified = qualified;
    server.start().await;
    let again = server.call("publication.confirm", refused).await;
    assert_eq!(again.as_ref().unwrap()["replayed"], true);
    assert_eq!(failure(again), "capability_unavailable");

    server.connect("connection-demo", 1).await;
    let result = server.confirm("operation-refused-4", &prepared).await;
    assert_eq!(failure(result), "plan_changed");
    let prepared = server.prepare(&publication).await.unwrap();
    assert_eq!(prepared["plan"]["connections"][0]["generation"], 2);
    server.advance(PLAN_MS);
    let result = server.confirm("operation-refused-5", &prepared).await;
    assert_eq!(failure(result), "plan_expired");
    assert_eq!(server.count("server_deployments").await, 0);
    assert!(server.copies().is_empty());

    let prepared = server.prepare(&publication).await.unwrap();
    applied(server.confirm("operation-confirm-1", &prepared).await);
}

#[tokio::test]
async fn missing_capabilities_and_connections_block_the_plan() {
    let mut server = Server::new().await;
    let new = json!({ "kind": "new" });
    let publication = server.receive("operation-begin-1", new, 3, ARCHIVE).await;
    let blockers = |result: Result<Value, &'static str>| -> Vec<String> {
        let result = result.unwrap();
        assert_eq!(result["outcome"], "blocked", "{result}");
        let list = result["blockers"].as_array().unwrap();
        let mut found: Vec<_> = list
            .iter()
            .map(|item| format!("{}:{}", id(&item["code"]), item["capability"]))
            .collect();
        found.dedup();
        found
    };
    let set = |change: &dyn Fn(&mut Requirements)| {
        let mut needs = requirements();
        change(&mut needs);
        *server.inspector.0.lock().unwrap() = Inspection::Ready(needs);
    };
    set(&|needs| needs.connections[0].connection_id = "connection-other".into());
    let refused = server.prepare(&publication).await;
    assert_eq!(refused, Err("validation_failed"));
    set(&|needs| {
        let mut other = needs.connections[0].clone();
        other.connection_id = "connection-other".into();
        needs.connections.push(other);
    });
    let result = server.prepare(&publication).await;
    assert_eq!(blockers(result), ["connection_missing:null"]);
    set(&|_| {});
    server
        .execute("UPDATE server_connections SET state = 'reauth_required'")
        .await;
    let result = server.prepare(&publication).await;
    assert_eq!(blockers(result), ["connection_expired:null"]);
    server
        .execute("UPDATE server_connections SET state = 'active'")
        .await;

    server.binding.usage = Usage::Invited;
    let result = server.prepare(&publication).await;
    assert_eq!(
        blockers(result),
        [
            "capability_forbidden:\"custom_scripts\"",
            "provider_forbidden:\"models\""
        ]
    );
    server.binding.usage = Usage::Personal;

    // By default, the host qualifies nothing.
    server.qualified = Qualified::default();
    server.start().await;
    let result = server.prepare(&publication).await;
    let expected = ["models", "remote_mcp", "custom_scripts"]
        .map(|name| format!("capability_unavailable:\"{name}\""));
    let found: BTreeSet<_> = blockers(result).into_iter().collect();
    assert_eq!(found, expected.into());
    assert_eq!(
        server.status(&publication).await.unwrap()["state"],
        "complete"
    );
}

#[tokio::test]
async fn an_update_keeps_the_identity_the_suspension_and_the_schedule() {
    let mut server = Server::new().await;
    let first = server.deploy().await;
    let deployment = &first["deployment"];
    let new = json!({ "kind": "new" });
    let body = server.begin_body("operation-begin-2", new, 4, ARCHIVE);
    let refused = server.call("publication.begin", body).await;
    assert_eq!(refused, Err("stale_revision"));
    server
        .execute(
            "UPDATE server_deployments SET state = 'suspended';
             INSERT INTO architect_launch_schedules
                 (id, blueprint_id, number, settings_json, timing_json, next_at_ms)
             SELECT 'schedule', blueprint_id, number, '{}', '{}', 5 FROM architect_versions;
             INSERT INTO server_schedules SELECT 'schedule', deployment_id, NULL FROM server_deployments",
        )
        .await;

    let archive = b"synthetic archive, version four";
    let publication = server
        .receive("operation-begin-3", update(deployment), 4, archive)
        .await;
    let concurrent = server
        .receive("operation-begin-4", update(deployment), 4, archive)
        .await;
    let late = server.prepare(&concurrent).await.unwrap();
    let prepared = server.prepare(&publication).await.unwrap();
    assert_eq!(prepared["plan"]["changes"], json!(["version"]));
    let second = applied(server.confirm("operation-confirm-2", &prepared).await);
    let updated = &second["deployment"];
    assert_eq!(updated["deployment_id"], deployment["deployment_id"]);
    assert_eq!(updated["revision"], 2);
    assert_eq!(updated["state"], "suspended");
    assert_eq!(updated["schedule"], "preserved");
    assert_eq!(
        second["mandate"]["mandate_id"],
        first["mandate"]["mandate_id"]
    );
    assert_eq!(second["mandate"]["revision"], 2);
    let schedule: (i64, i64) = sqlx::query_as(
        "SELECT number, next_at_ms FROM architect_launch_schedules WHERE id = 'schedule'",
    )
    .fetch_one(server.store.pool())
    .await
    .unwrap();
    assert_eq!(schedule, (4, 5));
    let stale = server.confirm_body("operation-confirm-3", &late);
    let refused = server
        .call("publication.confirm", stale.clone())
        .await
        .unwrap();
    assert_eq!(refused["receipt"]["state"], "rejected");
    assert_eq!(refused["receipt"]["failure"], "stale_revision");
    assert_eq!(server.prepare(&concurrent).await, Err("stale_revision"));

    // Back to version 3, whose copy is reused. A revoked mandate is replaced.
    server
        .execute("UPDATE server_deployments SET mandate = 'revoked'")
        .await;
    let publication = server
        .receive("operation-begin-5", update(updated), 3, ARCHIVE)
        .await;
    let prepared = server.prepare(&publication).await.unwrap();
    let confirmation = server.confirm_body("operation-confirm-4", &prepared);
    let accepted = server
        .call("publication.confirm", confirmation.clone())
        .await
        .unwrap();
    assert_eq!(accepted["receipt"]["state"], "applied");
    let third = &accepted["receipt"]["result"];
    assert_eq!(third["deployment"]["version"], 3);
    assert_eq!(
        server
            .count("architect_launch_schedules WHERE number = 3 AND next_at_ms = 5")
            .await,
        1
    );
    assert_ne!(
        third["mandate"]["mandate_id"],
        first["mandate"]["mandate_id"]
    );
    assert_eq!(third["mandate"]["revision"], 1);
    assert_eq!(server.copies().len(), 2);

    // A version number never changes its content.
    let publication = server
        .receive(
            "operation-begin-6",
            update(&third["deployment"]),
            3,
            archive,
        )
        .await;
    assert_eq!(server.prepare(&publication).await, Err("integrity_failed"));

    // A local revocation followed by a new agreement must not leave the old
    // mandate able to mask a Connect revocation of its replacement.
    use macro_server::connect::{
        producer::{InstanceStore, Revocation},
        session::RelayOrigin,
        store::SpaceInstanceStore,
    };
    assert_eq!(
        server
            .count("server_mandates WHERE revoked_at IS NULL")
            .await,
        1
    );
    let origin = RelayOrigin::parse("https://relay.example.test").unwrap();
    let connect = SpaceInstanceStore::open(&server.store, &origin, &server.binding)
        .await
        .unwrap();
    connect
        .apply_revocations(
            0,
            vec![Revocation {
                sequence: 1,
                operation_id: "operation-revoke-1".into(),
                mandate_id: id(&third["mandate"]["mandate_id"]),
                mandate_revision: 1,
                deployment_id: id(&deployment["deployment_id"]),
                revoked_at: "2026-01-10T07:01:00Z".into(),
            }],
        )
        .await
        .unwrap();
    assert_eq!(
        server
            .count("server_deployments WHERE mandate = 'revoked'")
            .await,
        1
    );
    drop(connect);
    // A lost reply describes the original agreement. Recovering it must
    // never undo a revocation that arrived before the client reconnected.
    server.restart().await;
    server
        .recover_confirmation(&confirmation, &accepted["receipt"])
        .await;
    assert_eq!(
        server
            .count("server_deployments WHERE active_revision = 3 AND mandate = 'revoked'")
            .await,
        1
    );
    assert_eq!(
        server
            .count("server_mandates WHERE revoked_at IS NULL")
            .await,
        0
    );

    server.advance(2 * MINUTE);
    server.gate.sequence = 1;
    let publication = server
        .receive(
            "operation-begin-7",
            update(&third["deployment"]),
            4,
            archive,
        )
        .await;
    let prepared = server.prepare(&publication).await.unwrap();
    let fourth = applied(server.confirm("operation-confirm-5", &prepared).await);
    assert_eq!(fourth["deployment"]["revision"], 4);
    assert_ne!(
        fourth["mandate"]["mandate_id"],
        third["mandate"]["mandate_id"]
    );
    assert_eq!(
        server
            .count("server_mandates WHERE revoked_at IS NULL")
            .await,
        1
    );

    // Both replies stay historical even after a new revision and mandate.
    server.advance(PLAN_MS);
    server.restart().await;
    server
        .recover_confirmation(&confirmation, &accepted["receipt"])
        .await;
    server
        .recover_confirmation(&stale, &refused["receipt"])
        .await;
    let current: (String, String, String) = sqlx::query_as(
        "SELECT m.mandate_id, m.plan_sha256, m.expires_at
         FROM server_deployments d JOIN server_mandates m USING (deployment_id)
         WHERE d.active_revision = 4 AND d.mandate = 'active' AND d.state = 'suspended'
           AND m.deployment_revision = d.active_revision AND m.revoked_at IS NULL",
    )
    .fetch_one(server.store.pool())
    .await
    .unwrap();
    assert_eq!(
        current,
        (
            id(&fourth["mandate"]["mandate_id"]),
            id(&fourth["plan_sha256"]),
            id(&fourth["mandate"]["expires_at"])
        )
    );
    assert_eq!(server.count("server_deployment_revisions").await, 4);
    assert_eq!(
        server
            .count("server_mandates WHERE revoked_at IS NULL")
            .await,
        1
    );
    assert_eq!(
        server
            .count("architect_launch_schedules WHERE number = 4 AND next_at_ms = 5")
            .await,
        1
    );
    assert_eq!(server.copies().len(), 2);
    assert_eq!(server.count("server_runs").await, 0);
}

#[tokio::test]
async fn abandoned_receptions_are_purged_without_touching_a_deployment() {
    let mut server = Server::new().await;
    let deployed = server.deploy().await;
    let target = || update(&deployed["deployment"]);
    let archive = b"synthetic archive, version four";
    // A copy was made, then the activation was never committed.
    let copied = server
        .receive("operation-begin-2", target(), 4, archive)
        .await;
    let prepared = server.prepare(&copied).await.unwrap();
    server.gate.generation = 2;
    let refused = server.confirm("operation-confirm-2", &prepared).await;
    assert_eq!(refused, Err("stale_rights"));
    // A reception without its receipt. Its author never got an identifier.
    let body = server.begin_body("operation-begin-3", target(), 4, archive);
    let refused = server.call("publication.begin", body.clone()).await;
    assert_eq!(refused, Err("stale_rights"));
    server.gate.generation = 1;
    let stages = || children(&server.root.join("staging/publications")).len();
    // Two receptions, the confirmed one and the lock.
    assert_eq!((server.copies().len(), stages()), (2, 4));
    fs::create_dir(server.root.join("staging/publications/.tmp-stopped")).unwrap();
    assert_eq!(server.purge().await, 1);
    assert_eq!((server.copies().len(), stages()), (2, 3));

    // Progress keeps a reception open. The others expire.
    let slow = server
        .begin("operation-begin-4", target(), 4, archive)
        .await;
    server.advance(TRANSFER_MS - 1);
    server
        .chunk(&slow, "archive", 0, &archive[..5])
        .await
        .unwrap();
    server.advance(1);
    assert_eq!(server.status(&copied).await, Err("transfer_expired"));
    assert_eq!(server.purge().await, 2);
    assert_eq!(server.copies().len(), 1);
    assert_eq!(server.status(&copied).await, Err("transfer_expired"));
    assert_eq!(server.status(&slow).await.unwrap()["state"], "receiving");
    let unknown = server.status("publication-unknown").await;
    assert_eq!(unknown, Err("not_found"));

    let abort = json!({ "operation_id": "operation-abort-1", "publication_id": slow });
    applied(server.call("publication.abort", abort.clone()).await);
    let again = server.call("publication.abort", abort).await.unwrap();
    assert_eq!(again["replayed"], true);
    assert_eq!(children(&server.stage(&slow)).len(), 1);
    let refused = server.chunk(&slow, "archive", 5, &archive[5..]).await;
    assert_eq!(refused, Err("transfer_expired"));

    // The space accepts a bounded number of receptions.
    for number in 0..MAX_TRANSFERS {
        let operation = format!("operation-open-{number}");
        server.begin(&operation, target(), 4, archive).await;
    }
    let refused = server.call("publication.begin", body.clone()).await;
    assert_eq!(refused, Err("resource_limit"));
    server.advance(TRANSFER_MS);
    applied(server.call("publication.begin", body).await);
    assert_eq!(server.count("server_deployments").await, 1);
    assert_eq!(server.copies().len(), 1);
}

#[tokio::test]
async fn one_service_at_a_time_receives_for_a_space() {
    let server = Server::new().await;
    let second = Publications::open(
        server.store.clone(),
        server.inspector.clone(),
        server.clock.clone(),
        Qualified::default(),
    );
    assert_eq!(second.await.err(), Some(Code("unavailable")));
}

#[tokio::test]
async fn only_new_guest_deployments_need_a_free_slot() {
    let mut server = Server::new().await;
    let first = server.deploy().await;
    // Fill the other four slots from the same synthetic library version.
    server
        .execute(
            "BEGIN IMMEDIATE;
      INSERT INTO server_deployments(deployment_id,system_key,state,active_revision)
        SELECT 'other-' || value, 'system-' || value, 'suspended', 1 FROM json_each('[1,2,3,4]');
      INSERT INTO server_deployment_revisions
        SELECT 'other-' || value, 1, blueprint_id, number, plan_sha256, configuration_json
        FROM server_deployment_revisions, json_each('[1,2,3,4]');
      COMMIT;",
        )
        .await;
    let mut body = server.begin_body("operation-limit-1", json!({"kind":"new"}), 3, ARCHIVE);
    body["source"]["system_id"] = json!("another");
    server.binding.usage = Usage::Invited;
    assert_eq!(
        server.call("publication.begin", body.clone()).await,
        Err("resource_limit")
    );
    server
        .begin(
            "operation-limit-2",
            update(&first["deployment"]),
            4,
            ARCHIVE,
        )
        .await;
    server.binding.usage = Usage::Personal;
    body["operation_id"] = json!("operation-limit-3");
    server
        .call("publication.begin", body.clone())
        .await
        .unwrap();
    server.binding.usage = Usage::Invited;
    server
        .execute("UPDATE server_deployments SET state = 'removed' WHERE deployment_id = 'other-1'")
        .await;
    body["operation_id"] = json!("operation-limit-4");
    server.call("publication.begin", body).await.unwrap();
}

#[tokio::test]
async fn restore_keeps_the_revision_but_retires_access_and_discards_transfers() {
    use macro_server::recovery;
    let mut server = Server::new().await;
    server.deploy().await;
    assert_eq!(
        server
            .count("server_mandates WHERE revoked_at IS NULL")
            .await,
        1
    );
    server.execute("INSERT INTO server_devices VALUES ('old', 'session', 'device', 1, 1, '[1]', printf('%043d', 1))").await;
    let copy = server.copies().pop().unwrap();
    server
        .execute(
            "INSERT INTO architect_launch_schedules
                 (id, blueprint_id, number, settings_json, timing_json, next_at_ms)
             SELECT 'schedule', blueprint_id, number, '{}', '{}', 5 FROM architect_versions",
        )
        .await;
    let root = server.root.clone();
    let backup = server.root.parent().unwrap().join("backup");
    server.service = None;
    Arc::try_unwrap(server.store).ok().unwrap().close().await;
    let lock = || {
        SpaceContext::open(
            ServerSpaceId::parse(A).unwrap(),
            root.clone(),
            effective_uid(),
        )
        .unwrap()
        .lock()
        .unwrap()
    };
    recovery::back_up(lock(), &backup).await.unwrap();
    fs::write(root.join("staging/publications/later"), b"later").unwrap();
    recovery::restore(lock(), &backup).await.unwrap();
    assert!(!root.join("staging/publications").exists());
    assert_eq!(fs::read(copy.join("version.agsdl")).unwrap(), ARCHIVE);
    let store = open_store(&root).await;
    assert!(recovery::reconcile(&store).await.unwrap().on_hold);
    let retired: (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM server_mandates WHERE revoked_at IS NOT NULL),
                (SELECT count(*) FROM server_devices WHERE encryption_key IS NULL AND permissions_json = '[]')"
    ).fetch_one(store.pool()).await.unwrap();
    assert_eq!(retired, (1, 1));
    let state: (String, String, i64, i64) = sqlx::query_as(
        "SELECT mandate, (SELECT state FROM server_connections WHERE connection_id = 'connection-demo'),
         (SELECT next_at_ms FROM architect_launch_schedules WHERE id = 'schedule'),
         (SELECT count(*) FROM server_runs) FROM server_deployments"
    ).fetch_one(store.pool()).await.unwrap();
    assert_eq!(state, ("revoked".into(), "reauth_required".into(), 5, 0));
}

#[tokio::test]
async fn an_update_does_not_adopt_orphaned_or_retired_schedules() {
    let server = Server::new().await;
    let first = server.deploy().await;
    server
        .execute(
            "BEGIN IMMEDIATE;
         INSERT INTO server_deployments VALUES ('removed', 'old', 'removed', 'revoked', 1);
         INSERT INTO server_deployment_revisions
             SELECT 'removed', 1, blueprint_id, number, plan_sha256, configuration_json
             FROM server_deployment_revisions;
         INSERT INTO architect_launch_schedules
             (id, blueprint_id, number, settings_json, timing_json)
             SELECT 'orphan', blueprint_id, number, '{}', '{}' FROM architect_versions
             UNION ALL SELECT 'retired', blueprint_id, number, '{}', '{}' FROM architect_versions;
         INSERT INTO server_schedules VALUES ('retired', 'removed', NULL);
         COMMIT;",
        )
        .await;
    let publication = server
        .receive(
            "operation-begin-2",
            update(&first["deployment"]),
            4,
            b"synthetic archive, version four",
        )
        .await;
    let prepared = server.prepare(&publication).await.unwrap();
    let second = applied(server.confirm("operation-confirm-2", &prepared).await);
    assert_eq!(second["deployment"]["schedule"], "none");
    assert_eq!(
        server
            .count("architect_launch_schedules WHERE number = 3")
            .await,
        2
    );
}

#[tokio::test]
async fn upgrading_a_published_v56_space_keeps_the_original_mandate_deadline() {
    let mut server = Server::new().await;
    let first = server.deploy().await;
    // Leave only the immutable issued copy, as it was before Connect storage.
    server
        .execute(
            "DROP TABLE server_macro_ai_calls;
         DROP TABLE server_macro_ai_limits;
         DROP TABLE server_macro_ai_withdrawal;
         DROP TABLE server_departures;
         DROP TABLE server_schedules;
         DROP TABLE server_mandates;
         DROP TABLE server_revocations;
         DROP TABLE server_connect_receipts;
         DROP TABLE server_devices;
         DELETE FROM schema_migrations WHERE version > 56;",
        )
        .await;
    server.restart().await;
    let row: (String, String, String) = sqlx::query_as(
        "SELECT mandate_id, validated_at, expires_at FROM server_mandates WHERE revoked_at IS NULL",
    )
    .fetch_one(server.store.pool())
    .await
    .unwrap();
    let issued = &first["mandate"];
    assert_eq!(
        row,
        (
            id(&issued["mandate_id"]),
            id(&issued["validated_at"]),
            id(&issued["expires_at"])
        )
    );
}

#[tokio::test]
async fn an_operation_already_recorded_by_connect_cannot_begin_a_publication() {
    let server = Server::new().await;
    let body = server.begin_body("operation-shared", json!({"kind": "new"}), 3, ARCHIVE);
    sqlx::query(
        "INSERT INTO server_connect_receipts VALUES ('instance-alice', 'operation-shared',
         json_object('instance_id', 'instance-alice', 'operation_id', 'operation-shared',
                     'state', 'applied', 'operation', 'rights.set'))",
    )
    .execute(server.store.pool())
    .await
    .unwrap();
    assert_eq!(
        server.call("publication.begin", body).await,
        Err("operation_conflict")
    );
}

/// Real archive of one read-only Argentic agent, without any double.
fn personal_archive(permissions: &str) -> Vec<u8> {
    let folder = tempfile::tempdir().unwrap();
    let project = json!({
        "projectFormat": "agsdl-project-2",
        "contract": "agsdl-0.5.0",
        "id": "daily-summary",
        "agents": { "analyst": {
            "harness": "argentic",
            "model": { "name": "demo/model" },
            "permissions": permissions
        }},
        "flow": { "entry": "summarize", "steps": { "summarize": {
            "type": "agent", "agent": "analyst", "prompt": "Report the orders."
        }}}
    });
    fs::write(folder.path().join("agsdl.json"), project.to_string()).unwrap();
    let mut bytes = Vec::new();
    argentic_runtime::source::OpenedSource::open_path(folder.path())
        .unwrap()
        .write_archive(&mut bytes)
        .unwrap();
    bytes
}

#[tokio::test]
async fn a_real_personal_archive_is_planned_and_activated_only_with_qualified_capabilities() {
    const SETTINGS: &[u8] = br#"{"schemaVersion":1,"hiddenAgentIds":[],"workingFolderMode":"perExecution","startMessageRequired":false}"#;
    let mut server = Server::new().await;
    server.inspector.1 = Some(
        HostInspector::new(vec![HostModel {
            name: "demo/model".into(),
            provider_id: "provider-demo".into(),
            model_id: "model-demo".into(),
            destination: "https://models.example.test/v1".into(),
            efforts: Vec::new(),
            local_network: false,
        }])
        .unwrap(),
    );
    server.start().await;
    let configuration = json!({ "start_message": null, "inputs": [], "connections": [] });
    let mut publications = Vec::new();
    for (index, permissions) in ["read-only", "workspace"].into_iter().enumerate() {
        let archive = personal_archive(permissions);
        let operation = format!("operation-real-{index}");
        let new = json!({ "kind": "new" });
        let mut body = server.begin_body(&operation, new, 3, &archive);
        body["settings"] = json!({ "bytes": SETTINGS.len(), "sha256": sha256_hex(SETTINGS) });
        let begun = server.call("publication.begin", body).await.unwrap();
        let publication = id(&begun["receipt"]["result"]["publication_id"]);
        for (part, bytes) in [("archive", &archive[..]), ("settings", SETTINGS)] {
            server.chunk(&publication, part, 0, bytes).await.unwrap();
        }
        publications.push(json!({
            "publication_id": publication, "configuration": configuration,
        }));
    }
    let prepare = |index: usize| server.call("publication.prepare", publications[index].clone());

    // The host did not qualify private files: the inspection grants nothing.
    let blocked = prepare(0).await.unwrap();
    assert_eq!(
        blocked["blockers"],
        json!([{ "code": "capability_unavailable", "component": "agents/analyst",
                 "capability": "private_files", "connection_id": null }])
    );

    server.qualified.insert(AgentCapability::PrivateFiles);
    server.start().await;
    let prepare = |index: usize| server.call("publication.prepare", publications[index].clone());
    // Scripts are qualified, but the archive does not say which one would run.
    let blocked = prepare(1).await.unwrap();
    assert_eq!(blocked["blockers"][0]["capability"], "custom_scripts");

    // A connection that the version does not use is a mistake of the client.
    let mut extra = publications[0].clone();
    extra["configuration"]["connections"] =
        json!([{ "component": "agents/analyst", "connection_id": "connection-demo" }]);
    assert_eq!(
        server.call("publication.prepare", extra).await,
        Err("validation_failed")
    );

    let prepared = prepare(0).await.unwrap();
    assert_eq!(prepared["outcome"], "ready");
    let plan = &prepared["plan"];
    assert_eq!(plan["models"][0]["model_id"], "model-demo");
    assert_eq!(plan["permissions"].as_array().unwrap().len(), 2);
    let result = applied(server.confirm("operation-confirm-real", &prepared).await);
    assert_eq!(result["deployment"]["state"], "active");
    assert_eq!(result["deployment"]["run_started"], false);
    assert_eq!(server.count("server_runs").await, 0);
}

#[tokio::test]
async fn changing_the_default_after_preparation_preserves_the_active_revision() {
    let server = Server::new().await;
    let first = server.deploy().await;
    let publication = server
        .receive(
            "operation-begin-2",
            update(&first["deployment"]),
            3,
            ARCHIVE,
        )
        .await;
    let set_default = |name: &str| {
        let mut needs = requirements();
        needs.default_model = Some(name.to_owned());
        *server.inspector.0.lock().unwrap() = Inspection::Ready(needs);
    };
    set_default("demo/first");
    let prepared = server.prepare(&publication).await.unwrap();
    set_default("demo/second");
    let result = server
        .confirm("operation-confirm-2", &prepared)
        .await
        .unwrap();
    assert_eq!(result["receipt"]["failure"], "plan_changed");
    assert_eq!(server.count("server_deployment_revisions").await, 1);
}

#[tokio::test]
async fn changing_the_endpoint_behind_the_same_default_refuses_activation() {
    let server = Server::new().await;
    let first = server.deploy().await;
    let publication = server
        .receive(
            "operation-begin-2",
            update(&first["deployment"]),
            3,
            ARCHIVE,
        )
        .await;
    let mut needs = requirements();
    needs.default_model = Some("demo/default".into());
    *server.inspector.0.lock().unwrap() = Inspection::Ready(needs.clone());
    let prepared = server.prepare(&publication).await.unwrap();
    needs.models[0].destination = "https://replacement.example.test/v1".into();
    *server.inspector.0.lock().unwrap() = Inspection::Ready(needs);
    let result = server
        .confirm("operation-confirm-2", &prepared)
        .await
        .unwrap();
    assert_eq!(result["receipt"]["failure"], "plan_changed");
    assert_eq!(server.count("server_deployment_revisions").await, 1);
}
