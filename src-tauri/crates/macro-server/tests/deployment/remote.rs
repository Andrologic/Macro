//! `schedule.create` over the real launches, policy, rights and SQLite of a
//! synthetic space. Only the relay is a double: nothing here proves a network.
use super::*;
use macro_server::connect::{
    canonical::encode_key,
    producer::{DeliveryAuthority, InstanceStore, ScheduleService},
    schedules::SpaceSchedules,
    session::RelayOrigin,
    store::SpaceInstanceStore,
};

pub(super) const NOTHING: &str = "SELECT 1";
const FIRST: i64 = START + HOUR;

/// Relay asked once more before each effect.
pub(super) struct Relay {
    answer: Check<i64>,
    pub asked: AtomicU32,
    /// What happens in the space while the relay answers.
    pub meanwhile: Hook,
}

impl Relay {
    pub fn new(answer: Check<i64>) -> Self {
        Self {
            answer,
            asked: AtomicU32::new(0),
            meanwhile: Hook::default(),
        }
    }

    pub fn open() -> Self {
        Self::new(Ok(i64::MAX))
    }
}

impl DeliveryAuthority for Relay {
    async fn authorize(&self) -> Check<i64> {
        self.asked.fetch_add(1, Relaxed);
        call(&self.meanwhile);
        self.answer
    }
}

/// Relay that answers only after another attempt of the same operation.
struct Overtaken<'a>(&'a Fixture, &'a Message, Mutex<Option<Value>>);

impl DeliveryAuthority for Overtaken<'_> {
    async fn authorize(&self) -> Check<i64> {
        let first = self.0.send(self.1, &Relay::open()).await.unwrap();
        *self.2.lock().unwrap() = Some(first);
        Ok(i64::MAX)
    }
}

impl Fixture {
    /// Space with a deployment and a device that may only manage schedules.
    async fn remote(provider: &Provider) -> (Self, Value) {
        Self::remote_for(provider, Capability::Schedules, Permission::SchedulesManage).await
    }

    /// Space with a deployment and a device that has a single right.
    pub(super) async fn remote_for(
        provider: &Provider,
        capability: Capability,
        permission: Permission,
    ) -> (Self, Value) {
        let mut fixture = Self::new(provider).await;
        let deployment = fixture.publish(new(), 3).await;
        fixture.register_device(capability, permission).await;
        (fixture, deployment)
    }

    pub(super) async fn register_device(&mut self, capability: Capability, permission: Permission) {
        let server = &mut self.server;
        server.capabilities.insert(capability);
        server.rights.permissions = vec![permission];
        sqlx::query(
            "INSERT INTO server_devices (instance_id, session_id, device_id, generation,
                 published_generation, permissions_json, encryption_key)
             VALUES (?, ?, ?, 1, 1, ?, ?)",
        )
        .bind(&server.binding.instance_id)
        .bind(&server.rights.session_id)
        .bind(&server.rights.device_id)
        .bind(json!(server.rights.permissions).to_string())
        .bind(encode_key(&[4; 32]))
        .execute(server.store.pool())
        .await
        .unwrap();
    }

    pub(super) async fn instance(&self) -> SpaceInstanceStore {
        let origin = RelayOrigin::parse(RELAY).unwrap();
        SpaceInstanceStore::open(&self.server.store, &origin, &self.server.binding)
            .await
            .unwrap()
    }

    pub(super) async fn send(
        &self,
        request: &Message,
        relay: &impl DeliveryAuthority,
    ) -> Result<Value, &'static str> {
        let service = SpaceSchedules::new(self.launches.clone().unwrap(), self.instance().await);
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
        match service.handle(request, scope, relay).await {
            Ok(answer) => {
                request.validate_exchange(&answer).unwrap();
                Ok(answer.value()["result"].clone())
            }
            Err(code) => {
                Message::refusal(request, code).unwrap();
                Err(code.wire())
            }
        }
    }

    fn create(&self, operation: &str, deployment: &Value, timing: Value) -> Message {
        let body = json!({
            "operation_id": operation, "deployment_id": deployment["deployment_id"],
            "expected_revision": deployment["revision"], "timing": timing,
        });
        self.server.request("schedule.create", body)
    }

    async fn schedules(&self) -> i64 {
        self.server.count("server_schedules").await
    }
}

fn daily(first: i64) -> Value {
    json!({ "first_at_ms": first, "time_zone": "Europe/Paris", "repeat": { "kind": "daily" } })
}

#[tokio::test]
async fn a_remote_schedule_is_recovered_with_its_receipt() {
    if !is_child("remote::a_remote_schedule_is_recovered_with_its_receipt") {
        return;
    }
    let provider = Provider::working();
    let (mut fixture, deployment) = Fixture::remote(&provider).await;
    let request = fixture.create("operation-remote-1", &deployment, daily(FIRST));

    // Another attempt finishes while the relay answers: a single schedule.
    let overtaken = Overtaken(&fixture, &request, Mutex::default());
    let second = fixture.send(&request, &overtaken).await.unwrap();
    let first = overtaken.2.into_inner().unwrap().unwrap();
    assert_eq!(
        (&first["replayed"], &second["replayed"]),
        (&json!(false), &json!(true))
    );
    let receipt = first["receipt"].clone();
    assert_eq!(second["receipt"], receipt);
    assert_eq!(fixture.schedules().await, 1);
    let result = &receipt["result"];
    let schedule_id = id(&result["schedule_id"]);
    assert_eq!(
        *result,
        json!({
            "schedule_id": schedule_id, "deployment_id": deployment["deployment_id"],
            "deployment_revision": 1, "first_at_ms": FIRST, "run_started": false,
        })
    );
    let stored: String = sqlx::query_scalar("SELECT id FROM architect_launch_schedules")
        .fetch_one(fixture.server.store.pool())
        .await
        .unwrap();
    assert_eq!(stored, schedule_id);
    fixture.assert_nothing_started().await;

    // The answer was lost. After a restart, the first departure has passed and
    // the schedule was deleted: the receipt is still found, without the relay.
    fixture.launches = None;
    fixture.server.restart().await;
    fixture.open(&provider).await;
    fixture.set_clock(FIRST + 2 * DAY);
    fixture
        .server
        .execute("DELETE FROM architect_launch_schedules")
        .await;
    let read = fixture.instance().await.receipt("operation-remote-1").await;
    assert_eq!(json!(read.unwrap()), receipt);
    let read = json!({ "operation_id": "operation-remote-1", "operation": "schedule.create" });
    let read = fixture.server.request("operation.read", read);
    Message::response(&read, json!({ "receipt": receipt })).unwrap();
    let offline = Relay::new(Err(Code("unavailable")));
    let retry = fixture.create("operation-remote-1", &deployment, daily(FIRST));
    assert_ne!(retry.value()["request_id"], request.value()["request_id"]);
    let replayed = fixture.send(&retry, &offline).await.unwrap();
    assert_eq!(replayed, json!({ "receipt": receipt, "replayed": true }));
    assert_eq!(offline.asked.load(Relaxed), 0);
    assert_eq!(fixture.schedules().await, 0);
    fixture.set_clock(START);
    fixture
        .server
        .execute("UPDATE server_space SET clock_floor_ms = 0")
        .await;

    // The identifier belongs to this content, this device and this kind.
    let relay = Relay::open();
    let conflict = Err("operation_conflict");
    let other = fixture.create("operation-remote-1", &deployment, daily(FIRST + 1));
    assert_eq!(fixture.send(&other, &relay).await, conflict);
    let owner = fixture.server.rights.session_id.clone();
    fixture.server.rights.session_id = "session-two".into();
    assert_eq!(fixture.send(&retry, &relay).await, conflict);
    fixture.server.rights.session_id = owner;
    let local = |operation| schedule_request(operation, &deployment, FIRST, Repeat::Daily);
    let refused = fixture.create_schedule(local("operation-remote-1")).await;
    assert_eq!(refused.unwrap_err(), "operation_conflict");
    fixture
        .create_schedule(local("operation-local-1"))
        .await
        .unwrap();
    for taken in ["operation-local-1", "operation-confirm-3"] {
        let request = fixture.create(taken, &deployment, daily(FIRST));
        assert_eq!(fixture.send(&request, &relay).await, conflict, "{taken}");
    }
    // The receipt of a local command is not one of the contract.
    let read = fixture.instance().await.receipt("operation-local-1").await;
    assert_eq!(read.unwrap(), None);
    assert_eq!(relay.asked.load(Relaxed), 0);
    assert_eq!(fixture.schedules().await, 1);

    // The example of the repeated hour: the first occurrence is the one agreed.
    let example = |name: &str| -> Value {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../contracts/macro-pilot/v2/macro-server/fixtures/schedule")
            .join(name);
        serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
    };
    let asked = example("valid/request-schedule-create-repeated-hour.json");
    let answered = example("valid/response-schedule-create-repeated-hour.json");
    let timing = asked["body"]["timing"].clone();
    let request = fixture.create("operation-remote-2", &deployment, timing);
    let created = fixture.send(&request, &relay).await.unwrap();
    assert_eq!(
        created["receipt"]["result"]["first_at_ms"],
        answered["result"]["receipt"]["result"]["first_at_ms"]
    );
    assert_eq!(relay.asked.load(Relaxed), 1);
}

#[tokio::test]
async fn a_late_change_cancels_the_remote_schedule() {
    if !is_child("remote::a_late_change_cancels_the_remote_schedule") {
        return;
    }
    let provider = Provider::working();
    let (mut fixture, deployment) = Fixture::remote(&provider).await;
    let database = Database(fixture.server.root.join("data/macro.db"));
    let request = fixture.create("operation-remote-1", &deployment, daily(FIRST));

    for (answer, code) in [
        (Err(Code("forbidden")), "forbidden"),
        (Err(Code("unavailable")), "unavailable"),
        (Ok(START), "unavailable"),
    ] {
        let refused = fixture.send(&request, &Relay::new(answer)).await;
        assert_eq!(refused, Err(code));
        fixture.assert_nothing_scheduled().await;
    }

    // Even with the same permissions, another generation needs another request.
    for change in [
        "UPDATE server_devices SET generation = generation + 1",
        "UPDATE server_devices SET generation = generation + 1,
             permissions_json = '[\"runs.read\"]'",
        "UPDATE server_devices SET generation = generation + 1, permissions_json = '[]',
             encryption_key = NULL",
    ] {
        let request = fixture.create("operation-remote-1", &deployment, daily(FIRST));
        let relay = Relay::open();
        let changed = database.clone();
        *relay.meanwhile.lock().unwrap() = Some(Box::new(move || changed.change(change)));
        let refused = fixture.send(&request, &relay).await;
        assert_eq!(refused, Err("stale_rights"), "{change}");
        assert_eq!(relay.asked.load(Relaxed), 1);
        fixture.assert_nothing_scheduled().await;
        // The rights are granted again, under a generation of their own.
        sqlx::query(
            "UPDATE server_devices SET generation = generation + 1, permissions_json = ?,
                 encryption_key = ?",
        )
        .bind(json!(fixture.server.rights.permissions).to_string())
        .bind(encode_key(&[4; 32]))
        .execute(fixture.server.store.pool())
        .await
        .unwrap();
        fixture.server.rights.generation += 2;
    }
    let request = fixture.create("operation-remote-1", &deployment, daily(FIRST));

    for (change, undo, code) in [
        (
            "UPDATE server_space SET instance_id = 'instance-other'",
            "UPDATE server_space SET instance_id = 'instance-alice'",
            "not_found",
        ),
        (
            "UPDATE server_space SET hold = 'restore'",
            "UPDATE server_space SET hold = 'none'",
            "unavailable",
        ),
        (
            "UPDATE server_deployments SET mandate = 'revoked'",
            "UPDATE server_deployments SET mandate = 'active'",
            "mandate_revoked",
        ),
        // The receipt cannot be written: the schedule goes with it.
        (
            "CREATE TRIGGER synthetic_failure BEFORE INSERT ON server_operations
             BEGIN SELECT RAISE(ABORT, 'synthetic'); END",
            "DROP TRIGGER synthetic_failure",
            "unavailable",
        ),
    ] {
        let relay = Relay::open();
        let changed = database.clone();
        *relay.meanwhile.lock().unwrap() = Some(Box::new(move || changed.change(change)));
        assert_eq!(fixture.send(&request, &relay).await, Err(code), "{change}");
        assert_eq!(relay.asked.load(Relaxed), 1);
        fixture.assert_nothing_scheduled().await;
        database.change(undo);
    }

    // The host closes the space, or makes it a guest, during the authorization.
    let guest = open_policy().replace("\"owner\"", "\"guest\"");
    for (policy, code) in [
        (closed_policy(A, "associationRequired"), "unavailable"),
        (guest, "capability_unavailable"),
    ] {
        let (relay, installation) = (Relay::open(), fixture.installation.clone());
        *relay.meanwhile.lock().unwrap() =
            Some(Box::new(move || installation.write_policy(A, &policy)));
        assert_eq!(fixture.send(&request, &relay).await, Err(code));
        fixture.assert_nothing_scheduled().await;
        fixture.installation.write_policy(A, &open_policy());
    }

    // Refused before the relay: a guest, a missing right, a missing function.
    let relay = Relay::open();
    fixture.server.binding.usage = Usage::Invited;
    let refused = fixture.send(&request, &relay).await;
    assert_eq!(refused, Err("capability_unavailable"));
    fixture.server.binding.usage = Usage::Personal;
    let held = std::mem::replace(
        &mut fixture.server.rights.permissions,
        vec![Permission::DeploymentsActivate],
    );
    assert_eq!(fixture.send(&request, &relay).await, Err("forbidden"));
    fixture.server.rights.permissions = held;
    fixture.server.capabilities.remove(&Capability::Schedules);
    let refused = fixture.send(&request, &relay).await;
    assert_eq!(refused, Err("capability_unavailable"));
    fixture.server.capabilities.insert(Capability::Schedules);
    assert_eq!(relay.asked.load(Relaxed), 0);
    fixture.assert_nothing_scheduled().await;

    // No refusal used the operation.
    let created = fixture.send(&request, &relay).await.unwrap();
    assert_eq!(created["replayed"], false);
    assert_eq!(fixture.schedules().await, 1);
    fixture.assert_nothing_started().await;
}

/// The state of each scenario is written in the database, then the real checks
/// decide. The client only sees the code of the contract.
#[tokio::test]
async fn the_schedule_scenarios_give_the_expected_decision() {
    if !is_child("remote::the_schedule_scenarios_give_the_expected_decision") {
        return;
    }
    const EXAMPLES: &str = include_str!(
        "../../../../../contracts/macro-pilot/v2/macro-server/fixtures/schedule/scenarios.json"
    );
    let provider = Provider::working();
    let (fixture, deployment) = Fixture::remote(&provider).await;
    let database = Database(fixture.server.root.join("data/macro.db"));
    let scenarios: Vec<Value> = serde_json::from_str(EXAMPLES).unwrap();
    let mut replayed = 0;
    for scenario in scenarios {
        if scenario["check"] != "inspectSchedule" {
            continue;
        }
        let name = scenario["name"].as_str().unwrap();
        let enable = "UPDATE server_deployments SET state = 'enabled', mandate = 'active'";
        let (mut target, mut first, mut now) = (deployment.clone(), FIRST, START);
        let (change, undo) = match name {
            "horaire sur le déploiement confirmé" => (NOTHING, NOTHING),
            "horaire sans déploiement confirmé" => (
                "UPDATE server_deployments SET state = 'removed', mandate = 'none'",
                enable,
            ),
            "horaire sur un déploiement suspendu" => {
                ("UPDATE server_deployments SET state = 'suspended'", enable)
            }
            "horaire sur une ancienne révision" => {
                target["revision"] = 2.into();
                (NOTHING, NOTHING)
            }
            "horaire sans mandat" => ("UPDATE server_deployments SET mandate = 'none'", enable),
            "horaire avec un mandat révoqué" => {
                ("UPDATE server_deployments SET mandate = 'revoked'", enable)
            }
            "horaire avec un mandat expiré" => {
                now += DAY;
                first += DAY;
                (NOTHING, "UPDATE server_space SET clock_floor_ms = 0")
            }
            "horaire avec le mandat d’un autre plan" => (
                "UPDATE server_mandates SET plan_sha256 = printf('%064d', 0)",
                "UPDATE server_mandates SET plan_sha256 =
                     (SELECT plan_sha256 FROM server_deployment_revisions)",
            ),
            "premier départ déjà passé" => {
                first = START;
                (NOTHING, NOTHING)
            }
            other => panic!("unknown scenario: {other}"),
        };
        let expected = scenario["expected"]["code"]
            .as_str()
            .map(|code| match code {
                "not_found" | "stale_revision" | "mandate_revoked" => code,
                "deployment_suspended"
                | "mandate_missing"
                | "mandate_expired"
                | "mandate_scope"
                | "schedule_date" => "validation_failed",
                other => panic!("unknown code: {other}"),
            });
        database.change(change);
        fixture.set_clock(now);
        let request = fixture.create("operation-remote-1", &target, daily(first));
        let answer = fixture.send(&request, &Relay::open()).await;
        assert_eq!(answer.err(), expected, "{name}");
        fixture.set_clock(START);
        database.change(undo);
        if expected.is_none() {
            assert_eq!(fixture.schedules().await, 1);
            database.change(
                "DELETE FROM architect_launch_schedules;
                 DELETE FROM server_operations WHERE kind = 'schedule.create'",
            );
        }
        fixture.assert_nothing_scheduled().await;
        replayed += 1;
    }
    assert_eq!(replayed, 9);
}

#[tokio::test]
async fn a_move_requires_the_observed_schedule_and_rolls_back_on_refusal() {
    if !is_child("remote::a_move_requires_the_observed_schedule_and_rolls_back_on_refusal") {
        return;
    }
    let provider = Provider::working();
    let (mut fixture, deployment) = Fixture::remote(&provider).await;
    fixture
        .server
        .capabilities
        .extend([Capability::Inventory, Capability::Lifecycle]);
    fixture
        .grant(&[
            Permission::ServerRead,
            Permission::DeploymentsRead,
            Permission::SchedulesManage,
            Permission::DeploymentsActivate,
        ])
        .await;
    let relay = Relay::open();
    let request = |operation: &str, op: &str, revision: i64, expected: Value, timing: Value| {
        let mut body = json!({"deployment_id": deployment["deployment_id"], "operation_id": op,
            "expected_revision": revision, "expected_schedule_id": expected});
        if !timing.is_null() {
            body["timing"] = timing;
        }
        fixture.server.request(operation, body)
    };
    let create = "schedule.create";
    let clear = "schedule.clear";
    let first = request(create, "operation-first", 1, Value::Null, daily(FIRST));
    let created = fixture.send(&first, &relay).await.unwrap();
    let old = &created["receipt"]["result"]["schedule_id"];
    let show = async || {
        let answer = fixture
            .answer_with(json!({"include_schedule_details":true}))
            .await;
        answer.value()["result"]["deployments"][0]["schedule"].clone()
    };
    let before = show().await;
    assert_eq!(before["details"]["schedule_id"], *old);
    assert_eq!(before["details"]["repeat"]["kind"], "daily");
    assert!(fixture.inventory().await["deployments"][0]["schedule"]
        .get("details")
        .is_none());
    let mut weekly = daily(FIRST + HOUR);
    weekly["repeat"] = json!({"kind":"weekly","weekdays":[0,1,2,3,4,5]});
    let mut invalid = weekly.clone();
    invalid["repeat"]["weekdays"] = json!([6]); // The first departure is a Saturday.
    for refused in [
        request(
            create,
            "operation-duplicate",
            1,
            Value::Null,
            weekly.clone(),
        ),
        request(create, "operation-revision", 2, old.clone(), weekly.clone()),
        request(create, "operation-invalid", 1, old.clone(), invalid),
    ] {
        assert!(fixture.send(&refused, &relay).await.is_err());
        assert_eq!(show().await, before);
    }
    // Keep both actual runs within the initial mandate. The planner uses
    // the test clock, without waiting a day or renewing rights artificially.
    let mut planner = fixture.planner();
    fixture.set_clock(FIRST);
    let morning = started(&planner.tick().await.settled, FIRST);
    assert_eq!(fixture.verdict().await, "succeeded");
    fixture.finish().await;
    assert_eq!(show().await["next_at_ms"], FIRST + DAY);
    let change = request(create, "operation-move", 1, old.clone(), weekly.clone());
    let applied = fixture.send(&change, &relay).await.unwrap();
    let new = &applied["receipt"]["result"]["schedule_id"];
    assert_ne!(new, old);
    let next = show().await;
    assert_eq!(next["details"]["schedule_id"], *new);
    assert_eq!(next["details"]["repeat"], weekly["repeat"]);
    assert_eq!(next["next_at_ms"], FIRST + HOUR);
    assert_eq!(
        fixture.send(&change, &relay).await.unwrap()["replayed"],
        true
    );
    for stale in [
        request(create, "operation-late", 1, old.clone(), daily(FIRST)),
        request(clear, "operation-late-clear", 1, old.clone(), Value::Null),
    ] {
        assert_eq!(fixture.send(&stale, &relay).await, Err("stale_revision"));
    }
    assert_eq!(fixture.schedules().await, 1);
    for (operation, id) in [
        ("deployment.suspend", "operation-hold"),
        ("deployment.resume", "operation-resume"),
    ] {
        let control = fixture.server.request(operation, json!({
            "operation_id": id, "deployment_id": deployment["deployment_id"], "expected_revision": 1,
        }));
        let response = fixture.send(&control, &relay).await.unwrap();
        assert_eq!(response["receipt"]["state"], "applied");
        assert_eq!(show().await, next);
    }
    fixture.set_clock(FIRST + HOUR);
    let moved = started(&planner.tick().await.settled, FIRST + HOUR);
    assert_ne!(morning, moved);
    assert_eq!(fixture.verdict().await, "succeeded");
    fixture.finish().await;
    assert!(planner.tick().await.settled.is_empty());
    let monday = FIRST + HOUR + 2 * DAY;
    assert_eq!(show().await["next_at_ms"], monday);
    let remove = request(clear, "operation-clear", 1, new.clone(), Value::Null);
    fixture.send(&remove, &relay).await.unwrap();
    assert!(show().await.is_null());
    assert_eq!(fixture.schedules().await, 0);
    for due in [FIRST + DAY, monday] {
        fixture.set_clock(due);
        let pass = planner.tick().await;
        assert!(pass.settled.is_empty() && pass.refused.is_empty() && pass.failures.is_empty());
    }
    assert_eq!(fixture.server.count("engine_flow030_runs").await, 2);
    assert_eq!(provider.requests().len(), 4);
}
