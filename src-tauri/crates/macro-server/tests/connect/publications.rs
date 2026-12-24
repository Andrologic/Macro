//! Publications under the producer: sealed deliveries, the relay double, the
//! real files and the real SQLite of a synthetic space. The archive reader is a
//! double, and nothing here proves HPKE, a network or a real relay.
use super::*;
use macro_server::{connect::publications::SpacePublications, deployment::*};

const ARCHIVE: &[u8] = b"synthetic archive";
const SETTINGS: &[u8] = b"{\"schemaVersion\":1}";
const MODEL: &str = "https://models.example.test/v1";

struct Inspector;

impl VersionInspector for Inspector {
    async fn inspect(&self, version: ReceivedVersion<'_>) -> Check<Inspection> {
        assert_eq!(std::fs::read(version.archive).unwrap(), ARCHIVE);
        Ok(Inspection::Ready(Requirements {
            compilation_source_sha256: sha256_hex(b"compiled"),
            models: vec![ModelUse {
                component: "agents/main".into(),
                provider: Provider::OwnerProvider,
                provider_id: "provider-demo".into(),
                model_id: "model-demo".into(),
                destination: MODEL.into(),
            }],
            default_model: None,
            connections: vec![],
            permissions: vec![PermissionUse {
                component: "agents/main".into(),
                capability: AgentCapability::Models,
                access: "call",
                destination: Some(MODEL.into()),
                subject_sha256: None,
            }],
            mcp: Vec::new(),
        }))
    }
}

type Service = SpacePublications<Inspector, TestClock>;

async fn service(it: &Associated, clock: &TestClock) -> Service {
    let qualified = [AgentCapability::Models].into();
    let publications = Publications::open(it.space.clone(), Inspector, clock.clone(), qualified);
    SpacePublications::new(Arc::new(publications.await.unwrap()), it.store.clone())
}

struct Site {
    it: Associated,
    bench: Bench<SpaceInstanceStore, Service>,
    generation: i64,
    sent: usize,
}

impl Site {
    async fn new() -> Self {
        let (it, key) = Associated::new().await;
        sql(
            &it.space,
            "UPDATE server_space SET hold = 'none', rights_validated_at_ms = 1",
        )
        .await
        .unwrap();
        Self::start(it, key, &ALL).await
    }

    async fn start(it: Associated, key: SigningKey, enabled: &[Capability]) -> Self {
        let (store, binding) = (it.store.clone(), it.binding.clone());
        let bench = bench_on(store, enabled, binding, key, it.owner.clone());
        let service = service(&it, &bench.clock).await;
        let bench = Bench {
            producer: bench.producer.with_publications(service).unwrap(),
            relay: bench.relay,
            store: bench.store,
            clock: bench.clock,
            binding: bench.binding,
            owner: bench.owner,
        };
        Self {
            it,
            bench,
            generation: 1,
            sent: 0,
        }
    }

    /// Stop everything, then start another producer over the same files.
    async fn restart(self) -> Self {
        let Self { it, bench, .. } = self;
        drop(bench);
        let mut it = it.restart().await;
        let (key, _) = SigningKey::generate().unwrap();
        it.binding.instance_signing_public_key = key.public_key();
        Self::start(it, key, &ALL).await
    }

    /// Queue a request in its own delivery. Return the identifier of the latter.
    fn queue(&mut self, operation: &str, body: Value) -> String {
        self.sent += 1;
        let delivery = format!("delivery-{:04}", self.sent);
        let message = json!({
            "contract": "macro-server-1", "type": "request",
            "request_id": format!("request-{:04}", self.sent),
            "account_id": self.it.binding.account_id,
            "instance_id": self.it.binding.instance_id,
            "operation": operation, "rights_generation": self.generation, "body": body,
        });
        self.bench.deliver(&message, |value| {
            value["delivery_id"] = delivery.clone().into();
        });
        delivery
    }

    /// Result of an answered request, or the code of its sealed refusal.
    async fn call(&mut self, operation: &str, body: Value) -> Result<Value, String> {
        self.queue(operation, body);
        assert_eq!(self.bench.producer.step().await.unwrap(), Step::Answered);
        let answer = self.bench.opened();
        match answer["code"].as_str() {
            Some(code) => Err(code.to_owned()),
            None => Ok(answer["result"].clone()),
        }
    }

    async fn begin(&mut self, operation: &str) -> Result<String, String> {
        let part = |bytes: &[u8]| json!({ "bytes": bytes.len(), "sha256": sha256_hex(bytes) });
        let body = json!({
            "operation_id": operation, "target": { "kind": "new" },
            "source": { "library_id": "library-alice", "system_id": "report", "version": 3 },
            "archive": part(ARCHIVE), "settings": part(SETTINGS),
        });
        let result = self.call("publication.begin", body).await?;
        Ok(from(&result["receipt"]["result"]["publication_id"]))
    }

    async fn chunk(&mut self, id: &str, part: &str, bytes: &[u8]) -> Result<Value, String> {
        let body = json!({
            "publication_id": id, "part": part, "offset": 0, "bytes": bytes.len(),
            "sha256": sha256_hex(bytes), "data": encode_base64(bytes),
        });
        self.call("publication.chunk", body).await
    }

    async fn status(&mut self, id: &str) -> Value {
        let body = json!({ "publication_id": id });
        self.call("publication.status", body).await.unwrap()
    }

    async fn prepare(&mut self, id: &str) -> Result<Value, String> {
        let configuration = json!({ "start_message": null, "inputs": [], "connections": [] });
        let body = json!({ "publication_id": id, "configuration": configuration });
        self.call("publication.prepare", body).await
    }

    /// Receive and prepare a version. Return the body that confirms it.
    async fn ready(&mut self) -> Value {
        let id = self.begin("operation-begin").await.unwrap();
        self.chunk(&id, "archive", ARCHIVE).await.unwrap();
        self.chunk(&id, "settings", SETTINGS).await.unwrap();
        let prepared = self.prepare(&id).await.unwrap();
        assert_eq!(prepared["outcome"], "ready", "{prepared}");
        let plan = &prepared["plan"];
        json!({
            "operation_id": "operation-confirm", "publication_id": id,
            "plan_id": plan["plan_id"], "plan_sha256": prepared["plan_sha256"],
            "deployment_id": plan["deployment"]["deployment_id"],
            "expected_revision": null, "approvals": [], "confirmation": "activate_deployment",
        })
    }

    async fn confirm(&mut self, body: &Value) -> Result<Value, String> {
        self.call("publication.confirm", body.clone()).await
    }

    /// Change the space while the relay answers the next authorization.
    fn meanwhile(&self, statement: &'static str) {
        let space = self.it.space.clone();
        self.bench.relay.0.lock().unwrap().meanwhile = Some(Box::pin(async move {
            sql(&space, statement).await.unwrap();
        }));
    }

    fn relay(&self, change: impl FnOnce(&mut RelayState)) {
        change(&mut self.bench.relay.0.lock().unwrap());
    }

    fn authorized(&self) -> Vec<String> {
        self.bench.relay.0.lock().unwrap().authorized.clone()
    }

    async fn rows(&self) -> [i64; 5] {
        let mut counts = [0; 5];
        for (count, table) in counts.iter_mut().zip([
            "server_operations",
            "architect_versions",
            "server_deployments",
            "server_deployment_revisions",
            "server_mandates",
        ]) {
            let query = format!("SELECT count(*) FROM {table}");
            *count = sqlx::query_scalar(sqlx::AssertSqlSafe(query))
                .fetch_one(self.it.space.pool())
                .await
                .unwrap();
        }
        counts
    }
}

#[tokio::test]
async fn a_service_alone_neither_announces_nor_serves_a_publication() {
    let (it, key) = Associated::new().await;
    let mut site = Site::start(it, key, &[Capability::Receipts]).await;
    let expected: BTreeSet<_> = [Capability::Receipts].into();
    assert_eq!(site.bench.producer.capabilities(), &expected);
    let refused = site.begin("operation-begin").await;
    assert_eq!(refused.unwrap_err(), "capability_unavailable");
    assert!(site.authorized().is_empty());
    assert_eq!(site.rows().await, [0; 5]);
}

#[tokio::test]
async fn only_the_service_of_the_same_association_is_accepted() {
    let (it, _) = Associated::new().await;
    let changes: [fn(&mut Binding); 3] = [
        |binding| binding.account_id = "account-bruno".into(),
        |binding| binding.instance_id = "instance-other-01".into(),
        |binding| binding.space_id = B.into(),
    ];
    for change in changes {
        let (_, key, _) = association();
        let mut binding = it.binding.clone();
        binding.instance_signing_public_key = key.public_key();
        change(&mut binding);
        let bench = bench_on(it.store.clone(), &ALL, binding, key, it.owner.clone());
        let service = service(&it, &bench.clock).await;
        let refused = bench.producer.with_publications(service);
        assert_eq!(code(refused), Some("identity_mismatch"));
    }
    let elsewhere = RelayOrigin::parse("https://other.example").unwrap();
    let service = service(&it, &TestClock(Arc::new(AtomicI64::new(now())))).await;
    assert!(service.serves(&relay(), &it.binding));
    assert!(!service.serves(&elsewhere, &it.binding));
    assert!(!NoPublications.serves(&relay(), &it.binding));
}

#[tokio::test]
async fn each_effect_is_authorized_once_for_its_own_delivery() {
    let mut site = Site::new().await;
    assert!(site
        .bench
        .producer
        .capabilities()
        .contains(&Capability::Publication));
    let confirmation = site.ready().await;
    let id: String = from(&confirmation["publication_id"]);
    // begin, two chunks and prepare.
    let effects = ["0001", "0002", "0003", "0004"].map(|id| format!("delivery-{id}"));
    assert_eq!(site.authorized(), effects);
    assert_eq!(site.status(&id).await["state"], "prepared");
    assert_eq!(site.authorized().len(), 4);

    let confirmed = site.confirm(&confirmation).await.unwrap();
    let receipt = &confirmed["receipt"];
    assert_eq!(receipt["state"], "applied");
    assert_eq!(receipt["actor"], json!(site.it.owner));
    assert_eq!(receipt["result"]["deployment"]["run_started"], false);
    assert_eq!(site.authorized().last().unwrap(), "delivery-0006");
    assert_eq!(site.rows().await, [2, 1, 1, 1, 1]);

    // A publication is activated once. The refusal of another attempt is kept.
    let mut body = confirmation.clone();
    body["operation_id"] = "operation-late".into();
    assert_eq!(
        site.confirm(&body).await.unwrap()["receipt"]["state"],
        "rejected"
    );
    assert_eq!(site.rows().await, [3, 1, 1, 1, 1]);
}

#[tokio::test]
async fn a_refused_or_expired_authorization_has_no_effect() {
    let mut site = Site::new().await;
    let refuse = |site: &Site, status| site.relay(|relay| relay.authorize_status = status);
    refuse(&site, 403);
    assert_eq!(site.begin("operation-0").await.unwrap_err(), "forbidden");
    assert_eq!(site.rows().await, [0; 5]);
    refuse(&site, 200);
    let id = site.begin("operation-begin").await.unwrap();

    refuse(&site, 403);
    let refused = site.chunk(&id, "archive", ARCHIVE).await;
    assert_eq!(refused.unwrap_err(), "forbidden");
    assert_eq!(site.status(&id).await["archive"]["next_offset"], 0);
    refuse(&site, 200);
    site.chunk(&id, "archive", ARCHIVE).await.unwrap();
    site.chunk(&id, "settings", SETTINGS).await.unwrap();

    refuse(&site, 403);
    assert_eq!(site.prepare(&id).await.unwrap_err(), "forbidden");
    assert_eq!(site.status(&id).await["state"], "complete");
    let abort = json!({ "operation_id": "operation-abort", "publication_id": id });
    let refused = site.call("publication.abort", abort.clone()).await;
    assert_eq!(refused.unwrap_err(), "forbidden");
    assert_eq!(site.status(&id).await["state"], "complete");
    assert_eq!(site.rows().await, [1, 0, 0, 0, 0]);

    refuse(&site, 200);
    let aborted = site.call("publication.abort", abort).await.unwrap();
    assert_eq!(aborted["receipt"]["result"]["state"], "aborted");
    assert_eq!(site.status(&id).await["state"], "aborted");
}

#[tokio::test]
async fn an_activation_needs_an_authorization_that_is_still_valid() {
    let mut site = Site::new().await;
    let confirmation = site.ready().await;
    for (status, expected) in [
        (403, "forbidden"),
        // The service session was refused, not the device.
        (401, "unavailable"),
        (503, "unavailable"),
    ] {
        site.relay(|relay| relay.authorize_status = status);
        assert_eq!(site.confirm(&confirmation).await.unwrap_err(), expected);
    }
    site.relay(|relay| {
        relay.authorize_status = 200;
        relay.execute_before = now();
    });
    let late = site.confirm(&confirmation).await;
    assert_eq!(late.unwrap_err(), "unavailable");
    assert_eq!(site.rows().await, [1, 0, 0, 0, 0]);

    // None of these refusals is final.
    site.relay(|relay| relay.execute_before = now() + 5_000);
    let confirmed = site.confirm(&confirmation).await.unwrap();
    assert_eq!(confirmed["receipt"]["state"], "applied");
}

#[tokio::test]
async fn a_change_during_the_authorization_cancels_the_activation() {
    let mut site = Site::new().await;
    let confirmation = site.ready().await;
    for (change, undo, expected) in [
        (
            "UPDATE server_space SET instance_id = 'instance-other-01'",
            "UPDATE server_space SET instance_id = 'instance-alice-01'",
            "not_found",
        ),
        (
            "UPDATE server_space SET hold = 'restore'",
            "UPDATE server_space SET hold = 'none'",
            "unavailable",
        ),
        // Only the gate compares the relay.
        (
            "UPDATE server_space SET relay_origin = 'https://other.example'",
            "",
            "unavailable",
        ),
    ] {
        site.meanwhile(change);
        // The answer needs no other read of the space.
        assert_eq!(site.confirm(&confirmation).await.unwrap_err(), expected);
        assert_eq!(site.rows().await, [1, 0, 0, 0, 0], "{change}");
        if undo.is_empty() {
            sqlx::query("UPDATE server_space SET relay_origin = ?")
                .bind(relay().as_str())
                .execute(site.it.space.pool())
                .await
                .unwrap();
        } else {
            sql(&site.it.space, undo).await.unwrap();
        }
    }

    // Even with the same permissions, another generation needs another request.
    site.meanwhile("UPDATE server_devices SET generation = generation + 1");
    let stale = site.confirm(&confirmation).await;
    assert_eq!(stale.unwrap_err(), "stale_rights");
    assert_eq!(site.rows().await, [1, 0, 0, 0, 0]);
    site.generation = 2;

    // The device is revoked last. It gets this answer, then nothing.
    site.meanwhile(
        "UPDATE server_devices SET generation = generation + 1, permissions_json = '[]',
             encryption_key = NULL",
    );
    let revoked = site.confirm(&confirmation).await;
    assert_eq!(revoked.unwrap_err(), "stale_rights");
    assert_eq!(site.rows().await, [1, 0, 0, 0, 0]);
    site.queue("publication.confirm", confirmation);
    let step = site.bench.producer.step().await.unwrap();
    assert_eq!(step, Step::Refused(Code("forbidden")));
}

#[tokio::test]
async fn a_change_during_the_authorization_also_cancels_the_file_effects() {
    let mut site = Site::new().await;
    let bump = "UPDATE server_devices SET generation = generation + 1";
    site.meanwhile(bump);
    let refused = site.begin("operation-begin").await;
    assert_eq!(refused.unwrap_err(), "stale_rights");
    assert_eq!(site.rows().await, [0; 5]);
    site.generation = 2;
    let id = site.begin("operation-begin").await.unwrap();

    site.meanwhile(bump);
    let refused = site.chunk(&id, "archive", ARCHIVE).await;
    assert_eq!(refused.unwrap_err(), "stale_rights");
    site.generation = 3;
    assert_eq!(site.status(&id).await["archive"]["next_offset"], 0);
    site.chunk(&id, "archive", ARCHIVE).await.unwrap();
    site.chunk(&id, "settings", SETTINGS).await.unwrap();

    site.meanwhile(bump);
    assert_eq!(site.prepare(&id).await.unwrap_err(), "stale_rights");
    site.generation = 4;
    assert_eq!(site.status(&id).await["state"], "complete");
}

#[tokio::test]
async fn the_mandate_carries_the_revocations_applied_during_the_authorization() {
    let mut site = Site::new().await;
    let confirmation = site.ready().await;
    let store = site.it.store.clone();
    site.relay(|relay| {
        relay.meanwhile = Some(Box::pin(async move {
            let page = vec![revocation(1, "mandate-other", "deployment-other")];
            store.apply_revocations(0, page).await.unwrap();
        }));
    });
    let confirmed = site.confirm(&confirmation).await.unwrap();
    let mandate = &confirmed["receipt"]["result"]["mandate"];
    assert_eq!(mandate["applied_through_sequence"], 1);
    let stored = "SELECT mandate_id || applied_through_sequence FROM server_mandates";
    let expected = format!("{}1", mandate["mandate_id"].as_str().unwrap());
    assert_eq!(text(&site.it.space, stored).await, expected);
}

#[tokio::test]
async fn a_device_without_the_permission_never_reaches_the_relay() {
    let mut site = Site::new().await;
    let confirmation = site.ready().await;
    let limited = "UPDATE server_devices SET generation = 2,
                       permissions_json = '[\"deployments.publish\"]'";
    sql(&site.it.space, limited).await.unwrap();
    assert_eq!(
        site.confirm(&confirmation).await.unwrap_err(),
        "stale_rights"
    );
    site.generation = 2;
    assert_eq!(site.confirm(&confirmation).await.unwrap_err(), "forbidden");
    assert_eq!(site.authorized().len(), 4);
    assert_eq!(site.rows().await, [1, 0, 0, 0, 0]);
}

#[tokio::test]
async fn a_lost_activation_is_recovered_after_a_restart_without_a_second_effect() {
    let mut site = Site::new().await;
    let confirmation = site.ready().await;
    // The activation is committed, then the relay loses the answer.
    site.relay(|relay| relay.result_status = 404);
    site.queue("publication.confirm", confirmation.clone());
    let lost = site.bench.producer.step().await;
    assert_eq!(code(lost), Some("not_found"));
    let rows = site.rows().await;
    assert_eq!(rows, [2, 1, 1, 1, 1]);

    let mut site = site.restart().await;
    let read = json!({
        "operation_id": "operation-confirm", "operation": "publication.confirm",
    });
    let found = site.call("operation.read", read).await.unwrap();
    assert_eq!(found["receipt"]["state"], "applied");
    let replayed = site.confirm(&confirmation).await.unwrap();
    assert_eq!(replayed["replayed"], true);
    assert_eq!(replayed["receipt"], found["receipt"]);

    // The identifier cannot name another request, nor a change of rights.
    let mut conflict = confirmation.clone();
    conflict["plan_id"] = "plan-other".into();
    let refused = site.confirm(&conflict).await;
    assert_eq!(refused.unwrap_err(), "operation_conflict");
    let mut rights = grant()["body"].clone();
    rights["operation_id"] = "operation-confirm".into();
    let refused = site.call("rights.set", rights).await;
    assert_eq!(refused.unwrap_err(), "operation_conflict");
    assert!(site.authorized().is_empty());
    assert_eq!(site.rows().await, rows);
}
