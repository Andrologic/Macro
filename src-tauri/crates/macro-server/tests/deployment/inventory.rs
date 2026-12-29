//! `inventory.read` over the real deployments, schedules, launches, journal of the
//! engine, rights and SQLite of a synthetic space. Only the model provider is a
//! double, and nothing here proves a network. Synthetic requests exercise the range
//! of payloads separately from the published approval in the control tests.
use super::*;
use macro_server::connect::{
    canonical::{canonical_json, encode_key, timestamp},
    inventory::SpaceInventory,
    producer::InventoryService,
    session::RelayOrigin,
    MESSAGE_BYTES,
};
use Permission::{DeploymentsRead, RunsRead, ServerRead};

const FIRST: i64 = START + HOUR;
const LABEL: &str = "Serveur de l’atelier";
const C: &str = "c7c2d3e4f5g6h7j2k3m4n5p6q7";
const EVERY: [Permission; 3] = [ServerRead, DeploymentsRead, RunsRead];
const PUBLISHER: [Permission; 5] = [
    ServerRead,
    DeploymentsRead,
    RunsRead,
    Permission::DeploymentsPublish,
    Permission::DeploymentsActivate,
];

impl Fixture {
    /// Space with a deployment and a device that may read everything.
    async fn readable(provider: &Provider) -> (Self, Value) {
        let (mut fixture, deployment) =
            Self::remote_for(provider, Capability::Inventory, ServerRead).await;
        fixture.grant(&EVERY).await;
        (fixture, deployment)
    }

    /// Replace the rights of the device, as `rights.set` would.
    pub(super) async fn grant(&mut self, permissions: &[Permission]) {
        let rights = &mut self.server.rights;
        rights.permissions = permissions.to_vec();
        rights.generation += 1;
        sqlx::query(
            "UPDATE server_devices SET generation = ?, permissions_json = ?, encryption_key = ?",
        )
        .bind(rights.generation)
        .bind(json!(permissions).to_string())
        .bind((!permissions.is_empty()).then(|| encode_key(&[4; 32])))
        .execute(self.server.store.pool())
        .await
        .unwrap();
    }

    async fn answer(&self) -> Message {
        self.answer_with(json!({})).await
    }

    pub(super) async fn answer_with(&self, body: Value) -> Message {
        let request = self.server.request("inventory.read", body);
        let store = self.server.store.clone();
        let clock = self.server.clock.clone();
        let service = SpaceInventory::new(store, self.instance().await, clock, LABEL).unwrap();
        assert!(service.serves(&RelayOrigin::parse(RELAY).unwrap(), &self.server.binding));
        let rights = &self.server.rights;
        let actor = Actor::Session {
            device: Device {
                account_id: rights.account_id.clone(),
                session_id: rights.session_id.clone(),
                device_id: rights.device_id.clone(),
            },
            active: true,
        };
        let scope = Scope {
            actor: &actor,
            binding: &self.server.binding,
            rights: Some(rights),
            capabilities: &self.server.capabilities,
        };
        let answer = match service.handle(&request, scope).await {
            Ok(answer) => answer,
            Err(code) => Message::refusal(&request, code).unwrap(),
        };
        request.validate_exchange(&answer).unwrap();
        answer
    }

    pub(super) async fn inventory(&self) -> Value {
        let answer = self.answer().await;
        assert!(answer.is_response(), "{}", answer.value());
        answer.value()["result"].clone()
    }

    async fn refusal(&self) -> String {
        id(&self.answer().await.value()["code"])
    }

    async fn floor(&self) -> i64 {
        sqlx::query_scalar("SELECT clock_floor_ms FROM server_space")
            .fetch_one(self.server.store.pool())
            .await
            .unwrap()
    }

    fn database(&self) -> Database {
        Database(self.server.root.join("data/macro.db"))
    }

    /// Back up the current association and restore it here or in a fresh space.
    async fn restore_as(&mut self, space: &str, instance: &str) {
        use macro_server::recovery::{
            back_up, release_hold, restore, FormerStop, Reassociation, StopProof,
        };
        let source = self.server.store.space().context().clone();
        let backup = self.installation.path(&format!("backup-{instance}"));
        self.server.service = None;
        self.server.store.pool().close().await;
        let other = Spaces::new();
        let unused = open_store(&other.create(A)).await;
        drop(std::mem::replace(&mut self.server.store, unused));
        back_up(source.lock().unwrap(), &backup).await.unwrap();

        if space != self.server.binding.space_id {
            self.server.root = self.installation.create(space);
            self.server.binding.space_id = space.into();
        }
        let target = SpaceContext::open(
            ServerSpaceId::parse(space).unwrap(),
            self.server.root.clone(),
            effective_uid(),
        )
        .unwrap();
        restore(target.clone().lock().unwrap(), &backup)
            .await
            .unwrap();
        let key = SpaceKey::from_credentials(self.installation.spaces()).unwrap();
        self.server.store = Arc::new(SpaceStore::open(target.lock().unwrap(), key).await.unwrap());
        let association = Reassociation {
            relay_origin: RELAY.into(),
            account_id: self.server.binding.account_id.clone(),
            instance_id: instance.into(),
            rights_generation: 1,
            rights_validated_at_ms: self.floor().await,
        };
        let stop = FormerStop {
            relay_origin: RELAY.into(),
            instance_id: self.server.binding.instance_id.clone(),
            proof: StopProof::Acknowledged,
        };
        release_hold(&self.server.store, &association, &[stop])
            .await
            .unwrap();
        self.set_clock(self.floor().await);
        self.server.binding.instance_id = instance.into();
        self.server.rights.instance_id = instance.into();
        self.server.start().await;
    }
}

impl Database {
    /// The engine shares the runtime of the test. It must go on, to release SQLite.
    async fn alter(&self, sql: &'static str) {
        let database = self.clone();
        let change = tokio::task::spawn_blocking(move || database.change(sql));
        change.await.unwrap();
    }
}

#[tokio::test]
async fn a_restored_source_can_be_reapproved_without_listing_its_former_mandate() {
    if !is_child(
        "inventory::a_restored_source_can_be_reapproved_without_listing_its_former_mandate",
    ) {
        return;
    }
    let mut fixture = Fixture::unconfigured().await;
    let first = fixture.server.deploy().await;
    fixture.restore_as(A, "instance-replacement").await;
    reapprove(&mut fixture, &first).await;
}

#[tokio::test]
async fn publication_follows_consecutive_restores_without_an_intermediate_approval() {
    if !is_child(
        "inventory::publication_follows_consecutive_restores_without_an_intermediate_approval",
    ) {
        return;
    }
    let mut fixture = Fixture::unconfigured().await;
    let first = fixture.server.deploy().await;
    fixture.restore_as(B, "instance-middle").await;
    fixture.restore_as(C, "instance-final").await;
    reapprove(&mut fixture, &first).await;
}

async fn reapprove(fixture: &mut Fixture, first: &Value) {
    fixture
        .register_device(Capability::Inventory, ServerRead)
        .await;
    let lookup = json!({"publication_source": source(3)});
    fixture.grant(&EVERY).await;
    assert_eq!(
        fixture.answer_with(lookup.clone()).await.value()["code"],
        "forbidden"
    );
    fixture.grant(&PUBLISHER).await;
    fixture.server.gate.generation = fixture.server.rights.generation;

    // With no visible deployment, a blind creation still conflicts.
    let ordinary = fixture.inventory().await;
    assert_eq!(ordinary["deployments"], json!([]));
    assert_eq!(ordinary["runs"], json!([]));
    let begin = fixture
        .server
        .begin_body("operation-blind", new(), 3, ARCHIVE);
    assert_eq!(
        fixture.server.call("publication.begin", begin).await,
        Err("stale_revision")
    );
    let mut other = lookup.clone();
    other["publication_source"]["library_id"] = "library-other".into();
    let mut expected = ordinary;
    expected["publication_target"] = new();
    assert_eq!(fixture.answer_with(other).await.value()["result"], expected);
    expected["publication_target"] = update(&first["deployment"]);
    let answer = fixture.answer_with(lookup).await;
    assert_eq!(answer.value()["result"], expected);

    // The target alone grants nothing. Reconnect and explicitly approve a new mandate.
    let server = &fixture.server;
    assert_eq!(
        server
            .count("server_mandates WHERE revoked_at IS NULL")
            .await,
        0
    );
    server.connect("connection-demo", 1).await;
    let target = answer.value()["result"]["publication_target"].clone();
    let publication = server
        .receive("operation-republish", target, 3, ARCHIVE)
        .await;
    let prepared = server.prepare(&publication).await.unwrap();
    let next = applied(server.confirm("operation-reapprove", &prepared).await);
    assert_eq!(
        next["deployment"]["deployment_id"],
        first["deployment"]["deployment_id"]
    );
    assert_eq!(next["deployment"]["revision"], 2);
    assert_ne!(
        next["mandate"]["mandate_id"],
        first["mandate"]["mandate_id"]
    );
    assert_eq!(next["mandate"]["instance_id"], server.binding.instance_id);
    assert_eq!(next["mandate"]["space_id"], server.binding.space_id);
    assert_eq!(server.count("server_deployments").await, 1);
    assert_eq!(fixture.inventory().await["deployments"][0]["revision"], 2);
}

#[tokio::test]
async fn publication_never_skips_an_unproven_restore() {
    if !is_child("inventory::publication_never_skips_an_unproven_restore") {
        return;
    }
    let mut fixture = Fixture::unconfigured().await;
    let first = fixture.server.deploy().await;
    fixture.restore_as(B, "instance-middle").await;
    fixture
        .register_device(Capability::Inventory, ServerRead)
        .await;
    fixture.grant(&PUBLISHER).await;
    let lookup = json!({"publication_source": source(3)});
    let mut expected = fixture.inventory().await;

    // Two in-place restores after A -> B. The first and last receipts agree
    // even when the middle one breaks the chain.
    let former = |id: &str| {
        json!({
            "instanceId": id, "accountId": "account-alice", "relayOrigin": RELAY, "mayStillRun": true,
        })
    };
    let last = json!({"sourceSpaceId": B, "formerInstances": [former("instance-next")]});
    let middle = json!({"sourceSpaceId": B, "formerInstances": [former("instance-previous")]});
    let mut wrong_account = middle.clone();
    wrong_account["formerInstances"][0]["accountId"] = "account-other".into();
    let mut wrong_relay = middle.clone();
    wrong_relay["formerInstances"][0]["relayOrigin"] = "https://other.example.test".into();
    let mut disconnected = middle.clone();
    disconnected["sourceSpaceId"] = C.into();
    for (state, receipt, target) in [
        ("succeeded", &middle, update(&first["deployment"])),
        ("unknown", &middle, new()),
        ("succeeded", &disconnected, new()),
        ("succeeded", &wrong_account, new()),
        ("succeeded", &wrong_relay, new()),
        (
            "succeeded",
            &json!({"sourceSpaceId": B, "formerInstances": []}),
            new(),
        ),
    ] {
        sqlx::query(
            "INSERT INTO server_operations
                 (operation_id, actor_id, kind, target_id, params_sha256, state, receipt_json, created_at_ms)
             VALUES ('restore-middle', 'local', 'space.restore', ?1, printf('%064d', 0), ?2, ?3, 1),
                    ('restore-last', 'local', 'space.restore', ?1, printf('%064d', 0), 'succeeded', ?4, 1)",
        )
        .bind(B)
        .bind(state)
        .bind(receipt.to_string())
        .bind(last.to_string())
        .execute(fixture.server.store.pool())
        .await
        .unwrap();
        expected["publication_target"] = target;
        assert_eq!(
            fixture.answer_with(lookup.clone()).await.value()["result"],
            expected,
            "{state} {receipt}"
        );
        fixture
            .server
            .execute("DELETE FROM server_operations WHERE operation_id IN ('restore-middle', 'restore-last')")
            .await;
    }
}

#[tokio::test]
async fn an_inventory_follows_the_real_space_and_its_rights() {
    if !is_child("inventory::an_inventory_follows_the_real_space_and_its_rights") {
        return;
    }
    let provider = Provider::working();
    let (mut fixture, deployment) = Fixture::readable(&provider).await;
    let (plan, mandate): (String, String) =
        sqlx::query_as("SELECT plan_sha256, mandate_id FROM server_mandates")
            .fetch_one(fixture.server.store.pool())
            .await
            .unwrap();
    let mut expected = json!({
        "deployment_id": deployment["deployment_id"], "revision": 1, "version": 3,
        "state": "active", "label": "report", "plan_sha256": plan, "mandate_id": mandate,
        "schedule": null, "last_result": null, "active_run_id": null,
    });
    let read = fixture.inventory().await;
    assert_eq!(
        read,
        json!({
            "space_id": A, "server_label": LABEL, "observed_at": timestamp(START).unwrap(),
            "rights": fixture.server.rights, "deployments": [expected], "runs": [],
            "runs_truncated": false,
        })
    );

    // The schedule and the runs are those of the planner and of the engine.
    let mut planner = fixture.planner();
    fixture
        .schedule("operation-schedule", &deployment, FIRST, Repeat::Daily)
        .await;
    expected["schedule"] = json!({ "next_at_ms": FIRST, "time_zone": "Europe/Paris" });
    assert_eq!(fixture.inventory().await["deployments"], json!([expected]));
    let manual = fixture.launch("operation-run", &deployment).await.unwrap();
    fixture.verdict().await;
    // The engine finished. The server has not recorded it yet.
    let run = |system_id: &str| {
        json!({ "run_id": system_id, "label": "report", "status": "succeeded",
            "report_summary": "three orders", "requests": [] })
    };
    expected["last_result"] = "succeeded".into();
    let read = fixture.inventory().await;
    assert_eq!(read["deployments"], json!([expected]));
    assert_eq!(read["runs"], json!([run(&manual.system_id)]));
    fixture.finish().await;
    fixture.set_clock(FIRST);
    let report = planner.tick().await;
    let scheduled = started(&report.settled, FIRST);
    fixture.finish().await;
    expected["schedule"]["next_at_ms"] = (FIRST + DAY).into();
    fixture
        .server
        .execute("UPDATE server_deployments SET state = 'suspended'")
        .await;
    expected["state"] = "suspended".into();
    let runs = json!([run(&scheduled), run(&manual.system_id)]);
    let full = fixture.inventory().await;
    assert_eq!(full["deployments"], json!([expected]));
    assert_eq!(full["runs"], runs);
    assert_eq!(full["observed_at"], timestamp(FIRST).unwrap());

    // Neither a clock set back nor a restart moves the time of a read back.
    drop(planner);
    fixture.launches = None;
    fixture.server.restart().await;
    fixture.set_clock(START);
    assert_eq!(fixture.inventory().await, full);

    // Each section needs its right, and no other field reveals it.
    let mut alone = expected.clone();
    alone["last_result"] = Value::Null;
    for (permissions, deployments, listed) in [
        (vec![ServerRead], Value::Null, Value::Null),
        (
            vec![ServerRead, DeploymentsRead],
            json!([alone]),
            Value::Null,
        ),
        (vec![ServerRead, RunsRead], Value::Null, runs.clone()),
        (EVERY.to_vec(), json!([expected]), runs),
    ] {
        fixture.grant(&permissions).await;
        let read = fixture.inventory().await;
        assert_eq!(read["deployments"], deployments, "{permissions:?}");
        assert_eq!(read["runs"], listed, "{permissions:?}");
        assert_eq!(read["rights"], json!(fixture.server.rights));
        assert_eq!(read["runs_truncated"], false);
    }
    // Reading the context is opt-in. A run uses the version of its own revision.
    let context = json!({"include_context": true, "include_departures": true});
    for permissions in [
        vec![ServerRead, RunsRead],
        EVERY.to_vec(),
        vec![ServerRead, DeploymentsRead, Permission::SchedulesManage],
        vec![
            ServerRead,
            DeploymentsRead,
            RunsRead,
            Permission::RunsLaunch,
        ],
    ] {
        fixture.grant(&permissions).await;
        let answer = fixture.answer_with(context.clone()).await;
        assert!(answer.is_response(), "{}", answer.value());
        let read = &answer.value()["result"];
        let summary = &read["deployments"][0]["launch_context"];
        if permissions.contains(&Permission::RunsLaunch)
            || permissions.contains(&Permission::SchedulesManage)
        {
            assert_eq!(
                summary,
                &json!({"models": ["provider-demo · model-demo"], "capabilities": ["models", "private_files"]})
            );
        } else {
            assert!(summary.is_null());
        }
        if permissions.contains(&RunsRead) {
            for (index, time) in [FIRST, START].into_iter().enumerate() {
                let run = &read["runs"][index];
                assert_eq!(run["started_at_ms"], time);
                assert_eq!(run["version"], 3);
                assert_eq!(
                    run.get("deployment_id"),
                    permissions
                        .contains(&DeploymentsRead)
                        .then_some(&deployment["deployment_id"])
                );
            }
        }
        assert!(fixture.inventory().await["deployments"][0]
            .get("launch_context")
            .is_none());
    }
    // Reading left no trace but the time.
    let kinds = "server_operations WHERE kind NOT GLOB 'publication.*' AND kind NOT IN
        ('schedule.create', 'run.launch')";
    let provider_key = 2;
    assert_eq!(fixture.server.count(kinds).await, provider_key);
}

#[tokio::test]
async fn a_report_keeps_the_version_that_ran_after_an_update() {
    if !is_child("inventory::a_report_keeps_the_version_that_ran_after_an_update") {
        return;
    }
    let provider = Provider::working();
    let mut fixture = Fixture::new(&provider).await;
    let deployment = fixture.publish(new(), 3).await;
    fixture.launch("operation-run", &deployment).await.unwrap();
    fixture.finish().await;
    fixture.publish(update(&deployment), 4).await;
    fixture
        .register_device(Capability::Inventory, ServerRead)
        .await;
    fixture.grant(&EVERY).await;
    let answer = fixture.answer_with(json!({"include_context": true})).await;
    assert!(answer.is_response(), "{}", answer.value());
    let read = &answer.value()["result"];
    assert_eq!(read["deployments"][0]["version"], 4);
    assert_eq!(read["runs"][0]["version"], 3);
    assert_eq!(
        read["runs"][0]["deployment_id"],
        deployment["deployment_id"]
    );
}

#[tokio::test]
async fn a_refused_inventory_gives_nothing() {
    if !is_child("inventory::a_refused_inventory_gives_nothing") {
        return;
    }
    let provider = Provider::working();
    let (mut fixture, deployment) = Fixture::readable(&provider).await;
    let database = fixture.database();
    fixture
        .schedule("operation-schedule", &deployment, FIRST, Repeat::Daily)
        .await;
    fixture.launch("operation-run", &deployment).await.unwrap();
    fixture.finish().await;

    // Refused by the verified state, before the space is touched.
    let floor = fixture.floor().await;
    fixture.set_clock(START + MINUTE);
    fixture.server.binding.usage = Usage::Invited;
    assert_eq!(fixture.refusal().await, "capability_unavailable");
    fixture.server.binding.usage = Usage::Personal;
    fixture.server.capabilities.remove(&Capability::Inventory);
    assert_eq!(fixture.refusal().await, "capability_unavailable");
    fixture.server.capabilities.insert(Capability::Inventory);
    fixture.grant(&[DeploymentsRead, RunsRead]).await;
    assert_eq!(fixture.refusal().await, "forbidden");
    fixture.grant(&EVERY).await;
    assert_eq!(fixture.floor().await, floor);

    // The rights changed after the producer read them.
    let known = fixture.server.rights.clone();
    fixture.grant(&[ServerRead]).await;
    let current = std::mem::replace(&mut fixture.server.rights, known.clone());
    assert_eq!(fixture.refusal().await, "stale_rights");
    fixture.server.rights = current;
    fixture.grant(&[]).await;
    let current = std::mem::replace(&mut fixture.server.rights, known);
    assert_eq!(fixture.refusal().await, "forbidden");
    fixture.server.rights = current;
    fixture.grant(&EVERY).await;
    // The time of the read is recorded even then, as for a departure.
    assert_eq!(fixture.floor().await, START + MINUTE);

    // A read is complete and coherent, or it is refused.
    for (change, undo) in [
        (
            "UPDATE architect_launch_schedules SET timing_json = '{}'",
            "UPDATE architect_launch_schedules SET timing_json =
                 (SELECT timing_json FROM kept_schedule)",
        ),
        (
            "UPDATE server_mandates SET plan_sha256 = printf('%064d', 0)",
            "UPDATE server_mandates SET plan_sha256 =
                 (SELECT plan_sha256 FROM server_deployment_revisions)",
        ),
        (
            "UPDATE engine_flow030_runs SET state_json =
                 json_set(state_json, '$.verdict', 'unheard')",
            "UPDATE engine_flow030_runs SET state_json =
                 json_set(state_json, '$.verdict', 'succeeded')",
        ),
    ] {
        database
            .alter(
                "CREATE TABLE IF NOT EXISTS kept_schedule AS
             SELECT timing_json FROM architect_launch_schedules",
            )
            .await;
        database.alter(change).await;
        assert_eq!(fixture.refusal().await, "unavailable", "{change}");
        database.alter(undo).await;
        fixture.inventory().await;
    }

    // Without a mandate, or with the one of an earlier association, nothing is listed.
    database
        .alter("UPDATE server_deployments SET mandate = 'none'")
        .await;
    assert_eq!(fixture.inventory().await["deployments"], json!([]));
    database
        .alter("UPDATE server_deployments SET mandate = 'revoked'")
        .await;
    let read = fixture.inventory().await;
    assert_eq!(read["deployments"].as_array().unwrap().len(), 1);
    fixture
        .server
        .execute(
            "INSERT INTO server_devices SELECT 'instance-other', session_id, device_id, generation,
             published_generation, permissions_json, encryption_key FROM server_devices",
        )
        .await;
    // Another instance is not found by the old producer, and inherits nothing.
    let service = SpaceInventory::new(
        fixture.server.store.clone(),
        fixture.instance().await,
        fixture.server.clock.clone(),
        LABEL,
    )
    .unwrap();
    let mut other = fixture.server.binding.clone();
    other.instance_id = "instance-other".into();
    assert!(!service.serves(&RelayOrigin::parse(RELAY).unwrap(), &other));
    let request = fixture.server.request("inventory.read", json!({}));
    let actor = Actor::Session {
        device: super::super::device("one"),
        active: true,
    };
    let scope = Scope {
        actor: &actor,
        binding: &fixture.server.binding,
        rights: Some(&fixture.server.rights),
        capabilities: &fixture.server.capabilities,
    };
    for (change, code) in [
        ("UPDATE server_space SET hold = 'restore'", "unavailable"),
        (
            "UPDATE server_space SET hold = 'none', instance_id = 'instance-other'",
            "not_found",
        ),
    ] {
        fixture.server.execute(change).await;
        let refused = service.handle(&request, scope).await;
        assert_eq!(refused.err().unwrap().wire(), code);
    }
    fixture.server.binding = other;
    fixture.server.rights.instance_id = "instance-other".into();
    let read = fixture.inventory().await;
    assert_eq!(
        (&read["deployments"], &read["runs"]),
        (&json!([]), &json!([]))
    );
    // Merely changing the binding is not evidence that the space was restored.
    fixture
        .grant(&[
            ServerRead,
            DeploymentsRead,
            Permission::DeploymentsPublish,
            Permission::DeploymentsActivate,
        ])
        .await;
    let answer = fixture
        .answer_with(json!({"publication_source": source(3)}))
        .await;
    assert_eq!(answer.value()["result"]["publication_target"], new());

    // The host gives a name that the contract can carry.
    for label in ["", "/home/alice/server", &"a".repeat(121)] {
        let store = fixture.server.store.clone();
        let clock = fixture.server.clock.clone();
        let refused = SpaceInventory::new(store, fixture.instance().await, clock, label);
        assert_eq!(refused.err().unwrap().as_str(), "validation_failed");
    }
}

#[tokio::test]
async fn open_requests_are_those_the_engine_attested() {
    if !is_child("inventory::open_requests_are_those_the_engine_attested") {
        return;
    }
    // The model never answers: the run stays active.
    let provider = Provider::start(|_| None);
    let (mut fixture, deployment) = Fixture::readable(&provider).await;
    let database = fixture.database();
    let launched = fixture.launch("operation-run", &deployment).await.unwrap();
    wait_for_requests(&provider, 1).await;
    let read = fixture.inventory().await;
    assert_eq!(read["deployments"][0]["active_run_id"], launched.system_id);
    assert_eq!(read["deployments"][0]["last_result"], Value::Null);
    let run = json!({ "run_id": launched.system_id, "label": "report", "status": "active",
        "report_summary": null, "requests": [] });
    assert_eq!(read["runs"], json!([run]));

    // The process is lost, and its journal still says that the run is active. An
    // engine at work would read the states written below, which are not its own, and
    // interrupt the run at any time.
    fixture.launches = None;
    fixture.server.restart().await;
    assert_eq!(fixture.inventory().await["runs"], json!([run]));

    let state = fixture.state().await;
    let activation = id(&state["activations"][0]["id"]);
    let thread = sha256_hex(id(&state["activations"][0]["instanceId"]).as_bytes());
    let long = format!("Quel  jour\n{}", "é".repeat(400));
    let root = fixture.server.root.display().to_string();
    for (request, kind, payload) in [
        (
            "question-1",
            "question",
            json!({ "question": "Quel jour\n faut-il ?" }),
        ),
        ("question-2", "question", json!({ "question": long })),
        (
            "ask-00001",
            "ask",
            json!({ "title": "Envoyer le rapport ?", "command": "secret" }),
        ),
        (
            "ask-00002",
            "ask",
            json!({ "title": "Lire /home/alice/notes.md" }),
        ),
        (
            "ask-00003",
            "ask",
            json!({ "title": format!("Lire {root}/data") }),
        ),
        (
            "choice-01",
            "approval",
            json!({ "step": ["flow", "relecture"], "choices": ["ok"] }),
        ),
        (
            "plan-0001",
            "plan",
            json!({ "planId": "plan", "text": "Tout le plan" }),
        ),
        (
            "answered-1",
            "question",
            json!({ "question": "Déjà répondu" }),
        ),
        (
            "resolved-1",
            "question",
            json!({ "question": "Déjà résolu" }),
        ),
    ] {
        // Two works of the same thread give a single line.
        sqlx::query(
            "INSERT INTO engine_flow030_human_requests (system_id, invocation_id, request_id, kind,
                 work_ids_json, payload_json, opened_ms, deadline_json, resolution_json)
             SELECT system_id, invocation_id, ?1, ?2, ?3, ?4, '1', '{}',
                    CASE WHEN ?1 = 'resolved-1' THEN '{}' END FROM engine_flow030_clock",
        )
        .bind(request)
        .bind(kind)
        .bind(json!([activation, activation]).to_string())
        .bind(payload.to_string())
        .execute(fixture.server.store.pool())
        .await
        .unwrap();
    }
    database
        .alter(
            "INSERT INTO engine_flow030_human_submissions (system_id, invocation_id, receipt_id,
             request_id, received_ms, origin, answer_json)
         SELECT system_id, invocation_id, 'receipt-1', request_id, '2', 'person', '{}'
         FROM engine_flow030_human_requests WHERE request_id = 'answered-1'",
        )
        .await;
    let shown = |request: &str, kind: &str, title: Option<&str>| {
        json!({ "request_id": request, "thread_id": format!("thread-{thread}"), "kind": kind,
            "title": title })
    };
    let cut = format!("Quel jour {}", "é".repeat(190));
    let expected = json!([
        shown("question-1", "question", Some("Quel jour faut-il ?")),
        shown("question-2", "question", Some(&cut)),
        shown("ask-00001", "approval", Some("Envoyer le rapport ?")),
        shown("ask-00002", "approval", None),
        shown("ask-00003", "approval", None),
        shown("choice-01", "approval", Some("relecture")),
        shown("plan-0001", "approval", None),
    ]);
    let read = fixture.answer().await.value().clone();
    assert_eq!(read["result"]["runs"][0]["requests"], expected);
    // Neither the content of a request nor a path of the server leaves the space.
    for private in ["secret", "Tout le plan", "/home/", &root, "Déjà"] {
        assert!(!read.to_string().contains(private), "{private}");
    }
    // Requests follow the right to read the runs, not the one to answer.
    fixture.grant(&[ServerRead, DeploymentsRead]).await;
    let read = fixture.inventory().await;
    assert_eq!(read["runs"], Value::Null);
    assert_eq!(read["deployments"][0]["active_run_id"], Value::Null);
    fixture.grant(&EVERY).await;

    // A step without an agent has no thread but its own activation.
    database
        .alter(
            "UPDATE engine_flow030_runs SET state_json = json_set(state_json,
             '$.activations[#]', json('{\"id\":\"approval-step\",\"physical\":false}'));
         UPDATE engine_flow030_human_requests SET work_ids_json = '[\"approval-step\"]'
         WHERE request_id = 'choice-01'",
        )
        .await;
    let read = fixture.inventory().await;
    let step = format!("thread-{}", sha256_hex(b"approval-step"));
    assert_eq!(read["runs"][0]["requests"][5]["thread_id"], step);
    // A request that belongs to no work cannot be shown, nor left out.
    database
        .alter(
            "UPDATE engine_flow030_human_requests SET work_ids_json = '[]'
         WHERE request_id = 'choice-01'",
        )
        .await;
    assert_eq!(fixture.refusal().await, "unavailable");
    database
        .alter(
            "UPDATE engine_flow030_human_requests SET work_ids_json = '[\"approval-step\"]'
         WHERE request_id = 'choice-01'",
        )
        .await;

    // Thirty-two requests, then one too many.
    let add = "INSERT INTO engine_flow030_human_requests (system_id, invocation_id, request_id,
             kind, work_ids_json, payload_json, opened_ms, deadline_json)
         SELECT r.system_id, r.invocation_id, 'question-more-' || value, r.kind, r.work_ids_json,
                r.payload_json, r.opened_ms, r.deadline_json
         FROM engine_flow030_human_requests r, json_each(?) WHERE r.request_id = 'question-1'";
    for (added, fits) in [((0..25).collect::<Vec<_>>(), true), (vec![25], false)] {
        sqlx::query(add)
            .bind(json!(added).to_string())
            .execute(fixture.server.store.pool())
            .await
            .unwrap();
        if fits {
            let read = fixture.inventory().await;
            assert_eq!(read["runs"][0]["requests"].as_array().unwrap().len(), 32);
        } else {
            assert_eq!(fixture.refusal().await, "resource_limit");
        }
    }

    // A pause keeps the requests. A stop closes them.
    let paused = "UPDATE engine_flow030_human_requests SET resolution_json = '{}'
         WHERE request_id GLOB 'question-more-*';
         UPDATE engine_flow030_runs SET state_json = json_set(state_json, '$.paused', json('true'))";
    database.alter(paused).await;
    let read = fixture.inventory().await;
    assert_eq!(read["runs"][0]["status"], "paused");
    assert_eq!(read["runs"][0]["requests"].as_array().unwrap().len(), 7);
    database.alter(
        "UPDATE engine_flow030_runs SET state_json = json_set(state_json, '$.stopping', json('true'))",
    ).await;
    let read = fixture.inventory().await;
    assert_eq!(read["runs"][0]["status"], "stopping");
    assert_eq!(read["runs"][0]["requests"], json!([]));
    assert_eq!(read["deployments"][0]["active_run_id"], launched.system_id);

    // The next process interrupts the run. Its requests are gone.
    fixture.open(&provider).await;
    let read = fixture.inventory().await;
    assert_eq!(read["runs"][0]["status"], "interrupted");
    assert_eq!(read["runs"][0]["requests"], json!([]));
    assert_eq!(read["deployments"][0]["active_run_id"], Value::Null);
    assert_eq!(read["deployments"][0]["last_result"], "interrupted");
}

/// 140 copies of a real finished run, each older than the one before.
const COPY_RUNS: &str = "
    BEGIN;
    CREATE TEMP TABLE n AS WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c
        WHERE i < 140) SELECT i, 'copied-run-' || printf('%04d', i) AS id FROM c;
    INSERT INTO engine_flow030_runs SELECT n.id, invocation_id, snapshot_id, epoch, source_json,
        plan_json, state_json FROM engine_flow030_runs, n;
    INSERT INTO engine_start030_requests SELECT n.id,
        json_set(request_json, '$.entry.deliveryId', n.id), n.id, invocation_id, snapshot_id,
        capture_epoch, capture_json, receipt_json FROM engine_start030_requests, n;
    INSERT INTO architect_launch_runs (system_id, blueprint_id, number, retained_snapshot_id,
        working_folder, owns_working_folder, configuration_json)
        SELECT n.id, blueprint_id, number, retained_snapshot_id, working_folder, 0,
            configuration_json FROM architect_launch_runs, n;
    INSERT INTO server_runs SELECT n.id, deployment_id, revision, NULL, started_at_ms - n.i,
        ended_at_ms FROM server_runs, n;
    COMMIT;";

/// 127 copies of the deployment, with long identifiers.
const COPY_DEPLOYMENTS: &str = "
    BEGIN;
    CREATE TEMP TABLE n AS WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c
        WHERE i < 127) SELECT printf('%0105d', i) AS id FROM c;
    INSERT INTO server_deployments SELECT 'copied-deployment-' || n.id, 'key-' || n.id, state,
        mandate, active_revision FROM server_deployments, n;
    INSERT INTO server_deployment_revisions SELECT 'copied-deployment-' || n.id, revision,
        blueprint_id, number, plan_sha256, json_set(configuration_json,
            '$.mandate.mandate_id', 'copied-mandate-' || n.id,
            '$.plan.source.system_id', 'system-' || n.id)
        FROM server_deployment_revisions, n;
    INSERT INTO server_mandates SELECT instance_id, 'copied-mandate-' || n.id, revision,
        'copied-deployment-' || n.id, deployment_revision, plan_sha256, validated_at, expires_at,
        revoked_at, applied_through_sequence FROM server_mandates, n;
    COMMIT;";

#[tokio::test]
async fn a_long_history_loses_its_oldest_finished_runs() {
    if !is_child("inventory::a_long_history_loses_its_oldest_finished_runs") {
        return;
    }
    let provider = Provider::start(|index| {
        let report = "😀".repeat(300);
        (index == 0).then(|| {
            let result = json!({ "results": { "report": report } });
            ("agsdl_submit_result", result)
        })
    });
    let (fixture, deployment) = Fixture::readable(&provider).await;
    let database = fixture.database();
    let first = fixture.launch("operation-run", &deployment).await.unwrap();
    fixture.finish().await;
    database.alter(COPY_RUNS).await;
    fixture.set_clock(START + MINUTE);
    let active = fixture.launch("operation-next", &deployment).await.unwrap();
    wait_for_requests(&provider, 2).await;

    // The run in progress, then the latest ones: the list is full.
    let mut expected = vec![active.system_id.clone(), first.system_id];
    expected.extend((1..=126).map(|index| format!("copied-run-{index:04}")));
    let listed = |read: &Value| -> Vec<String> {
        let runs = read["runs"].as_array().unwrap().iter();
        runs.map(|run| id(&run["run_id"])).collect()
    };
    let read = fixture.inventory().await;
    assert_eq!(listed(&read), expected);
    assert_eq!(read["runs_truncated"], true);
    assert_eq!(read["runs"][1]["report_summary"], "😀".repeat(200));
    assert_eq!(read["deployments"][0]["active_run_id"], active.system_id);
    assert_eq!(read["deployments"][0]["last_result"], "succeeded");

    // Every deployment stays. Only the oldest finished runs make room for them.
    database.alter(COPY_DEPLOYMENTS).await;
    let answer = fixture.answer().await;
    let size = answer.to_bytes().unwrap().len();
    let read = &answer.value()["result"];
    assert_eq!(read["deployments"].as_array().unwrap().len(), 128);

    let kept = listed(read);
    assert!((2..128).contains(&kept.len()), "{}", kept.len());
    assert_eq!(kept, expected[..kept.len()]);
    assert_eq!(read["runs_truncated"], true);
    // The next run would not fit.
    let next = canonical_json(&read["runs"][1]).unwrap().len();
    assert!(
        size <= MESSAGE_BYTES && size + next + 64 > MESSAGE_BYTES,
        "{size}"
    );

    // One deployment too many is never left out in silence.
    database
        .alter(
            "BEGIN;
         INSERT INTO server_deployments SELECT 'one-too-many', 'key', state, mandate,
             active_revision FROM server_deployments LIMIT 1;
         INSERT INTO server_deployment_revisions SELECT 'one-too-many', revision, blueprint_id,
             number, plan_sha256, configuration_json FROM server_deployment_revisions LIMIT 1;
         COMMIT;",
        )
        .await;
    assert_eq!(fixture.refusal().await, "resource_limit");
}

#[tokio::test]
async fn missed_departures_survive_restart_and_require_both_rights() {
    if !is_child("inventory::missed_departures_survive_restart_and_require_both_rights") {
        return;
    }
    let provider = Provider::working();
    let (mut fixture, deployment) = Fixture::readable(&provider).await;
    fixture
        .schedule("operation-schedule", &deployment, FIRST, Repeat::Daily)
        .await;
    fixture.set_clock(FIRST + DAY + HOUR);
    fixture.planner().tick().await;
    fixture.launches = None;
    fixture.server.restart().await;
    let body = json!({"include_departures": true});
    let read = fixture.answer_with(body.clone()).await;
    let missed =
        json!({"first_due_at_ms": FIRST, "due_at_ms": FIRST + DAY, "reason": "schedule_missed"});
    assert_eq!(
        read.value()["result"]["deployments"][0]["departures"],
        json!([missed]),
        "{}",
        read.value()
    );
    assert_eq!(read.value()["result"]["runs"], json!([]));
    assert!(fixture.inventory().await["deployments"][0]
        .get("departures")
        .is_none());

    fixture
        .server
        .execute(
            "INSERT INTO server_departures
        (schedule_id, first_due_at_ms, due_at_ms, deployment_id, revision, state, code)
        SELECT schedule_id, due_at_ms + n, due_at_ms + n, deployment_id, revision, 'refused', reason
        FROM server_departures CROSS JOIN (SELECT 1 n, 'private-error' reason
            UNION ALL SELECT 2, 'CONNECTION_REAUTH_REQUIRED' UNION ALL SELECT 3, 'mcp_unavailable'
            UNION ALL SELECT 4, 'mandate_expired')",
        )
        .await;
    let read = fixture.answer_with(body.clone()).await;
    let entries = read.value()["result"]["deployments"][0]["departures"]
        .as_array()
        .unwrap();
    assert_eq!(
        entries
            .iter()
            .map(|item| &item["reason"])
            .collect::<Vec<_>>(),
        ["mandate_expired", "mcp_unavailable", "connection_reauth"]
    );
    // A generic failure never becomes an outage, even after the connection recovers.
    fixture
        .server
        .execute(
            "INSERT INTO server_departures
         (schedule_id, first_due_at_ms, due_at_ms, deployment_id, revision,
          account_id, instance_id, space_id, state, code)
         SELECT 'another', n, n, deployment_id, deployment_revision,
                'account-alice', instance_id, 'space-a', 'failed', reason
         FROM server_mandates CROSS JOIN (
            SELECT 1800000000000 n, 'private-error' reason
            UNION ALL SELECT 1800000000001, 'source_unavailable')",
        )
        .await;
    let read = fixture.answer_with(body.clone()).await;
    let entries = &read.value()["result"]["deployments"][0]["departures"];
    assert_eq!(entries[0]["reason"], "source_unavailable");
    assert_eq!(entries[1]["reason"], "failed");
    assert!(!read.value().to_string().contains("private-error"));
    fixture.grant(&[ServerRead, DeploymentsRead]).await;
    let read = fixture.answer_with(body).await;
    assert!(read.is_response());
    assert!(read.value()["result"]["deployments"][0]
        .get("departures")
        .is_none());
}

#[tokio::test]
async fn busy_departure_points_to_the_run_that_prevented_it() {
    if !is_child("inventory::busy_departure_points_to_the_run_that_prevented_it") {
        return;
    }
    let provider = Provider::start(|_| None);
    let (fixture, deployment) = Fixture::readable(&provider).await;
    fixture
        .schedule("operation-schedule", &deployment, FIRST, Repeat::Daily)
        .await;
    let active = fixture.launch("operation-run", &deployment).await.unwrap();
    wait_for_requests(&provider, 1).await;
    let mut planner = fixture.planner();
    fixture.set_clock(FIRST);
    planner.tick().await;
    let read = fixture
        .answer_with(json!({"include_departures": true}))
        .await;
    assert_eq!(
        read.value()["result"]["deployments"][0]["departures"],
        json!([{
            "first_due_at_ms": FIRST, "due_at_ms": FIRST, "reason": "deployment_busy",
            "blocking_run_id": active.system_id,
        }])
    );
}
