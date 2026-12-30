//! `run.launch` over the real launches, engine, policy, rights and SQLite of a
//! synthetic space. The relay and the model provider are doubles: nothing here
//! proves a network.
use super::{remote::*, *};
use macro_server::connect::{
    canonical::encode_key,
    launches::SpaceLaunches,
    producer::{DeliveryAuthority, InstanceStore, LaunchService},
};

const ID: &str = "operation-remote-1";

impl Fixture {
    async fn manual(provider: &Provider) -> (Self, Value) {
        Self::remote_for(provider, Capability::Launch, Permission::RunsLaunch).await
    }

    fn order(&self, operation: &str, deployment: &Value) -> Message {
        let body = json!({
            "operation_id": operation, "deployment_id": deployment["deployment_id"],
            "expected_revision": deployment["revision"],
        });
        self.server.request("run.launch", body)
    }

    /// Answer as the device would read it: a result, or a whole error.
    async fn deliver(
        &self,
        request: &Message,
        relay: &impl DeliveryAuthority,
    ) -> Result<Value, Value> {
        let service = SpaceLaunches::new(self.launches.clone().unwrap(), self.instance().await);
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
        let answer = match service.handle(request, scope, relay).await {
            Ok(answer) => answer,
            Err(code) => Message::refusal(request, code).unwrap(),
        };
        request.validate_exchange(&answer).unwrap();
        if answer.is_response() {
            Ok(answer.value()["result"].clone())
        } else {
            Err(answer.value().clone())
        }
    }

    /// Only the code of a refusal.
    async fn order_code(&self, request: &Message, relay: &impl DeliveryAuthority) -> String {
        id(&self.deliver(request, relay).await.unwrap_err()["code"])
    }

    /// `operation.read`, as the device would ask after a lost answer.
    async fn read(&self, operation: &str) -> Result<Value, String> {
        let body = json!({ "operation_id": operation, "operation": "run.launch" });
        let request = self.server.request("operation.read", body);
        let offline = Relay::new(Err(Code("unavailable")));
        let answer = self.deliver(&request, &offline).await;
        assert_eq!(offline.asked.load(Relaxed), 0);
        answer
            .map(|result| result["receipt"].clone())
            .map_err(|error| id(&error["code"]))
    }

    async fn runs(&self) -> i64 {
        self.server.count("server_runs").await
    }
}

#[tokio::test]
async fn a_remote_launch_starts_once_and_is_recovered_with_its_receipt() {
    if !is_child("manual::a_remote_launch_starts_once_and_is_recovered_with_its_receipt") {
        return;
    }
    let provider = Provider::working();
    let (mut fixture, deployment) = Fixture::manual(&provider).await;
    let request = fixture.order(ID, &deployment);
    assert_eq!(fixture.read(ID).await.unwrap_err(), "not_found");

    // The same request twice at the same time.
    let relay = Relay::open();
    let (left, right) = tokio::join!(
        fixture.deliver(&request, &relay),
        fixture.deliver(&request, &relay)
    );
    let (left, right) = (left.unwrap(), right.unwrap());
    assert_ne!(left["replayed"], right["replayed"]);
    assert_eq!(relay.asked.load(Relaxed), 1);
    assert_eq!(fixture.runs().await, 1);
    let receipt = fixture.read(ID).await.unwrap();
    assert_eq!(left["receipt"], receipt);
    assert_eq!(right["receipt"], receipt);
    let run: String = sqlx::query_scalar("SELECT system_id FROM server_runs")
        .fetch_one(fixture.server.store.pool())
        .await
        .unwrap();
    assert_eq!(receipt["state"], "applied");
    assert_eq!(receipt["completed_at"], receipt["recorded_at"]);
    assert_eq!(
        receipt["actor"]["session_id"],
        fixture.server.rights.session_id
    );
    let result = json!({ "run_id": run, "deployment_id": deployment["deployment_id"],
        "deployment_revision": 1 });
    assert_eq!(receipt["result"], result);
    assert_eq!(
        fixture.operation(ID).await,
        ("succeeded".into(), receipt.clone())
    );
    fixture.finish().await;
    assert_eq!(fixture.state().await["verdict"], "succeeded");
    assert_eq!(provider.requests().len(), 2);

    // The run is deleted: its receipt still answers, and prevents another start.
    fixture.launches.take().unwrap().shutdown().await.unwrap();
    let account = Account {
        relay_origin: "https://relay.example.test".into(),
        account_id: "account-alice".into(),
    };
    let delete = async |space| delete_run(space, &account, &run).await.unwrap();
    fixture.server.offline(delete).await;
    assert_eq!(fixture.runs().await, 0);

    // The answer was lost. The deployment is suspended, the relay is offline and
    // the process is another one: the receipt is still the same.
    fixture.open(&provider).await;
    fixture
        .server
        .execute("UPDATE server_deployments SET state = 'suspended'")
        .await;
    let offline = Relay::new(Err(Code("unavailable")));
    let retry = fixture.order(ID, &deployment);
    let replayed = fixture.deliver(&retry, &offline).await.unwrap();
    assert_eq!(replayed, json!({ "receipt": receipt, "replayed": true }));
    assert_eq!(fixture.read(ID).await.unwrap(), receipt);
    let stored = fixture.instance().await.receipt(ID).await.unwrap();
    assert_eq!(json!(stored), receipt);
    fixture
        .server
        .execute("UPDATE server_deployments SET state = 'enabled'")
        .await;

    // The identifier belongs to this content, this device and this kind.
    let mut other = deployment.clone();
    other["revision"] = 2.into();
    let conflict = "operation_conflict";
    let changed = fixture.order(ID, &other);
    assert_eq!(fixture.order_code(&changed, &offline).await, conflict);
    let owner = fixture.server.rights.session_id.clone();
    fixture.server.rights.session_id = "session-two".into();
    assert_eq!(fixture.order_code(&retry, &offline).await, conflict);
    fixture.server.rights.session_id = owner;
    let local = fixture.launch(ID, &deployment).await;
    assert_eq!(local.unwrap_err(), conflict);
    let hourly = Repeat::Hourly { hours: 1 };
    fixture
        .schedule("operation-schedule", &deployment, START + HOUR, hourly)
        .await;
    fixture
        .launch("operation-local", &deployment)
        .await
        .unwrap();
    fixture.finish().await;
    for taken in [
        "operation-local",
        "operation-schedule",
        "operation-confirm-3",
    ] {
        let request = fixture.order(taken, &deployment);
        assert_eq!(fixture.order_code(&request, &offline).await, conflict);
        assert_eq!(fixture.read(taken).await.unwrap_err(), "not_found");
    }
    assert_eq!(offline.asked.load(Relaxed), 0);
    // Only the local one: the deleted run never came back.
    assert_eq!(fixture.runs().await, 1);

    // Another instance of the same space neither reads nor replays it.
    fixture.server.binding.instance_id = "instance-other".into();
    fixture.server.rights.instance_id = "instance-other".into();
    fixture
        .server
        .execute("UPDATE server_space SET instance_id = 'instance-other'")
        .await;
    assert_eq!(fixture.read(ID).await.unwrap_err(), "not_found");
    let request = fixture.order(ID, &deployment);
    assert_eq!(fixture.order_code(&request, &offline).await, conflict);
}

/// Block the launch at a given reading of the clock, counted from the one that
/// follows the policy in the transaction.
fn block_at(hook: &Hook, readings: usize, reached: mpsc::Sender<()>, release: mpsc::Receiver<()>) {
    let next = hook.clone();
    *hook.lock().unwrap() = Some(Box::new(move || {
        if readings == 0 {
            reached.send(()).unwrap();
            release.recv().unwrap();
        } else {
            block_at(&next, readings - 1, reached, release);
        }
    }));
}

async fn wait(reached: mpsc::Receiver<()>) {
    tokio::task::spawn_blocking(move || reached.recv().unwrap())
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_launch_in_progress_is_never_reported_as_absent() {
    if !is_child("manual::a_launch_in_progress_is_never_reported_as_absent") {
        return;
    }
    let provider = Provider::start(|_| None);
    let (fixture, deployment) = Fixture::manual(&provider).await;
    let fixture = Arc::new(fixture);

    // The version is ready, the relay answers, and nothing is recorded.
    struct Reading(Arc<Fixture>, Hook, bool);
    impl DeliveryAuthority for Reading {
        async fn authorize(&self) -> Check<i64> {
            assert_eq!(self.0.read(ID).await.unwrap_err(), "unavailable");
            self.0.assert_no_rows().await;
            if self.2 {
                std::future::pending::<()>().await;
            }
            call(&self.1);
            Ok(i64::MAX)
        }
    }
    // The caller leaves before the authorization: nothing starts.
    let request = fixture.order(ID, &deployment);
    let reading = Reading(fixture.clone(), Hook::default(), true);
    let left = tokio::time::timeout(Duration::from_secs(3), fixture.deliver(&request, &reading));
    assert!(left.await.is_err());
    for _ in 0..500 {
        if fixture.read(ID).await.unwrap_err() == "not_found" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(fixture.read(ID).await.unwrap_err(), "not_found");
    fixture.assert_nothing_started().await;

    // The run is committed and its start is not over. Readings of the clock: the
    // transaction, its end, then the conclusion.
    let (reached, is_reached) = mpsc::channel();
    let (release, is_released) = mpsc::channel();
    let admitted = fixture.admitted.clone();
    let meanwhile = Hook::default();
    *meanwhile.lock().unwrap() = Some(Box::new(move || {
        block_at(&admitted, 2, reached, is_released)
    }));
    let task = tokio::spawn({
        let (fixture, request) = (fixture.clone(), request.clone());
        async move {
            let reading = Reading(fixture.clone(), meanwhile, false);
            fixture.deliver(&request, &reading).await
        }
    });
    wait(is_reached).await;
    let pending = fixture.read(ID).await.unwrap();
    assert_eq!(pending["state"], "pending");
    assert_eq!(pending["result"], Value::Null);
    let offline = Relay::new(Err(Code("unavailable")));
    let again = fixture.deliver(&request, &offline).await.unwrap();
    assert_eq!(again, json!({ "receipt": pending, "replayed": true }));
    let stored = fixture.instance().await.receipt(ID).await.unwrap();
    assert_eq!(json!(stored), pending);

    // The caller leaves after the authorization: the launch reaches its receipt.
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    release.send(()).unwrap();
    let mut receipt = pending;
    for _ in 0..500 {
        receipt = fixture.read(ID).await.unwrap();
        if receipt["state"] != "pending" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(receipt["state"], "applied");
    assert_eq!(fixture.operation(ID).await.1, receipt);
    wait_for_requests(&provider, 1).await;

    // The active run is named to the author of another launch.
    let request = fixture.order("operation-remote-2", &deployment);
    let relay = Relay::open();
    let busy = fixture.deliver(&request, &relay).await.unwrap_err();
    assert_eq!(busy["code"], "deployment_busy");
    assert_eq!(busy["retryable"], false);
    assert_eq!(busy["active_run_id"], receipt["result"]["run_id"]);
    assert_eq!(
        fixture.read("operation-remote-2").await.unwrap_err(),
        "not_found"
    );
    assert_eq!(fixture.runs().await, 1);
}

impl Fixture {
    async fn assert_no_rows(&self) {
        for table in ["server_runs", "server_operations WHERE kind = 'run.launch'"] {
            assert_eq!(self.server.count(table).await, 0, "{table}");
        }
    }
}

#[tokio::test]
async fn a_start_that_fails_after_the_commit_is_a_final_receipt() {
    if !is_child("manual::a_start_that_fails_after_the_commit_is_a_final_receipt") {
        return;
    }
    let provider = Provider::working();
    let (mut fixture, deployment) = Fixture::manual(&provider).await;
    // The host closes the space once the transaction read its policy.
    let close = |fixture: &Fixture| {
        let relay = Relay::open();
        let (admitted, installation) = (fixture.admitted.clone(), fixture.installation.clone());
        *relay.meanwhile.lock().unwrap() = Some(Box::new(move || {
            *admitted.lock().unwrap() = Some(Box::new(move || {
                installation.write_policy(A, &closed_policy(A, "associationRequired"));
            }));
        }));
        relay
    };
    let request = fixture.order(ID, &deployment);
    let answer = fixture.deliver(&request, &close(&fixture)).await.unwrap();
    assert_eq!(answer["replayed"], false);
    let receipt = answer["receipt"].clone();
    assert_eq!(receipt["state"], "rejected");
    assert_eq!(receipt["failure"], "validation_failed");
    assert_eq!(fixture.runs().await, 1);
    assert_eq!(fixture.open_runs().await, 0);
    assert_eq!(
        fixture.operation(ID).await,
        ("failed".into(), receipt.clone())
    );

    // The cause is gone. The operation still starts nothing, even elsewhere.
    fixture.installation.write_policy(A, &open_policy());
    for _ in 0..2 {
        let offline = Relay::new(Err(Code("unavailable")));
        let again = fixture.deliver(&request, &offline).await.unwrap();
        assert_eq!(again, json!({ "receipt": receipt, "replayed": true }));
        assert_eq!(fixture.read(ID).await.unwrap(), receipt);
        fixture.open(&provider).await;
    }
    assert_eq!(provider.requests().len(), 0);

    // The final receipt cannot be written: only the run is certain, and this
    // answer does not change after a restart.
    fixture
        .server
        .execute(
            "CREATE TRIGGER synthetic_failure BEFORE UPDATE ON server_operations
             BEGIN SELECT RAISE(ABORT, 'synthetic'); END",
        )
        .await;
    let request = fixture.order("operation-remote-2", &deployment);
    let answer = fixture.deliver(&request, &close(&fixture)).await.unwrap();
    let receipt = answer["receipt"].clone();
    assert_eq!(receipt["state"], "applied");
    assert_eq!(fixture.read("operation-remote-2").await.unwrap(), receipt);
    fixture
        .server
        .execute("DROP TRIGGER synthetic_failure")
        .await;
    fixture.installation.write_policy(A, &open_policy());
    let report = fixture.open(&provider).await;
    assert_eq!(report.started_operations.len(), 1);
    assert_eq!(fixture.read("operation-remote-2").await.unwrap(), receipt);
    let settled = ("succeeded".to_owned(), receipt);
    assert_eq!(fixture.operation("operation-remote-2").await, settled);
    assert_eq!(fixture.runs().await, 2);
    assert_eq!(provider.requests().len(), 0);
}

#[tokio::test]
async fn an_uncertain_launch_stays_unknown_and_starts_nothing() {
    if !is_child("manual::an_uncertain_launch_stays_unknown_and_starts_nothing") {
        return;
    }
    let provider = Provider::working();
    let (mut fixture, deployment) = Fixture::manual(&provider).await;
    let request = fixture.order(ID, &deployment);
    let first = fixture.deliver(&request, &Relay::open()).await.unwrap();
    fixture.finish().await;
    // As if this operation had lost both its receipt and its run.
    fixture
        .server
        .execute(
            "INSERT INTO server_operations
             (operation_id, actor_id, kind, target_id, params_sha256, created_at_ms)
             SELECT 'operation-remote-2', actor_id, kind, target_id, params_sha256, created_at_ms
             FROM server_operations WHERE operation_id = 'operation-remote-1'",
        )
        .await;
    assert_eq!(
        fixture.read("operation-remote-2").await.unwrap_err(),
        "unavailable"
    );
    let report = fixture.open(&provider).await;
    assert_eq!(report.uncertain_operations, ["operation-remote-2"]);
    let receipt = fixture.read("operation-remote-2").await.unwrap();
    assert_eq!(receipt["state"], "unknown");
    assert_eq!(
        receipt["parameters_sha256"],
        first["receipt"]["parameters_sha256"]
    );
    let request = fixture.order("operation-remote-2", &deployment);
    let relay = Relay::open();
    let again = fixture.deliver(&request, &relay).await.unwrap();
    assert_eq!(again, json!({ "receipt": receipt, "replayed": true }));
    assert_eq!(relay.asked.load(Relaxed), 0);
    assert_eq!(fixture.runs().await, 1);
}

#[tokio::test]
async fn a_late_change_cancels_the_remote_launch() {
    if !is_child("manual::a_late_change_cancels_the_remote_launch") {
        return;
    }
    let provider = Provider::working();
    let (mut fixture, deployment) = Fixture::manual(&provider).await;
    let database = Database(fixture.server.root.join("data/macro.db"));
    let request = fixture.order(ID, &deployment);
    for (answer, code) in [
        (Err(Code("forbidden")), "forbidden"),
        (Err(Code("unavailable")), "unavailable"),
        (Ok(START), "unavailable"),
    ] {
        let relay = Relay::new(answer);
        assert_eq!(fixture.order_code(&request, &relay).await, code);
        fixture.assert_nothing_started().await;
    }

    // Even with the same permissions, another generation needs another request.
    for change in [
        "UPDATE server_devices SET generation = generation + 1",
        "UPDATE server_devices SET generation = generation + 1, permissions_json = '[]',
             encryption_key = NULL",
    ] {
        let request = fixture.order(ID, &deployment);
        let relay = Relay::open();
        let changed = database.clone();
        *relay.meanwhile.lock().unwrap() = Some(Box::new(move || changed.change(change)));
        assert_eq!(fixture.order_code(&request, &relay).await, "stale_rights");
        fixture.assert_nothing_started().await;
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
    let request = fixture.order(ID, &deployment);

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
        (
            "UPDATE server_deployments SET state = 'suspended'",
            "UPDATE server_deployments SET state = 'enabled'",
            "validation_failed",
        ),
        (
            "UPDATE server_connections SET state = 'revoked' WHERE class = 'model'",
            "UPDATE server_connections SET state = 'active' WHERE class = 'model'",
            "validation_failed",
        ),
        // The operation cannot be written: the run goes with it.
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
        assert_eq!(fixture.order_code(&request, &relay).await, code, "{change}");
        assert_eq!(relay.asked.load(Relaxed), 1);
        fixture.assert_nothing_started().await;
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
        assert_eq!(fixture.order_code(&request, &relay).await, code);
        fixture.assert_nothing_started().await;
        fixture.installation.write_policy(A, &open_policy());
    }

    // The authorization ends while the run is being written.
    let relay = Relay::new(Ok(START + 1000));
    let (admitted, clock) = (fixture.admitted.clone(), fixture.server.clock.clone());
    *relay.meanwhile.lock().unwrap() = Some(Box::new(move || {
        let next = admitted.clone();
        *admitted.lock().unwrap() = Some(Box::new(move || {
            *next.lock().unwrap() = Some(Box::new(move || clock.0.store(START + 1000, Relaxed)));
        }));
    }));
    assert_eq!(fixture.order_code(&request, &relay).await, "unavailable");
    fixture.assert_nothing_started().await;
    fixture.set_clock(START);
    database.change("UPDATE server_space SET clock_floor_ms = 0");

    // Refused before the relay: a guest, a missing right, a missing function, and
    // an agent capability that this host lost, which is not the function.
    let relay = Relay::open();
    fixture.server.binding.usage = Usage::Invited;
    let refused = fixture.deliver(&request, &relay).await.unwrap_err();
    assert_eq!(refused["capability"], "macro-server-launch-1");
    fixture.server.binding.usage = Usage::Personal;
    let held = std::mem::replace(
        &mut fixture.server.rights.permissions,
        vec![Permission::SchedulesManage, Permission::DeploymentsActivate],
    );
    assert_eq!(fixture.order_code(&request, &relay).await, "forbidden");
    fixture.server.rights.permissions = held;
    fixture.server.capabilities.remove(&Capability::Launch);
    let refused = fixture.order_code(&request, &relay).await;
    assert_eq!(refused, "capability_unavailable");
    fixture.server.capabilities.insert(Capability::Launch);
    assert_eq!(relay.asked.load(Relaxed), 0);
    let qualified = std::mem::take(&mut fixture.server.qualified);
    fixture.open(&provider).await;
    let refused = fixture.order_code(&request, &relay).await;
    assert_eq!(refused, "validation_failed");
    fixture.server.qualified = qualified;
    fixture.open(&provider).await;
    fixture.assert_nothing_started().await;
    assert_eq!(provider.requests().len(), 0);

    // No refusal used the operation.
    let launched = fixture.deliver(&request, &relay).await.unwrap();
    assert_eq!(launched["replayed"], false);
    assert_eq!(launched["receipt"]["state"], "applied");
    fixture.finish().await;
    assert_eq!(fixture.runs().await, 1);
}

/// The state of each scenario is written in the database, then the real checks
/// decide. The client only sees the code of the contract.
#[tokio::test]
async fn the_launch_scenarios_give_the_expected_decision() {
    if !is_child("manual::the_launch_scenarios_give_the_expected_decision") {
        return;
    }
    const EXAMPLES: &str = include_str!(
        "../../../../../contracts/macro-pilot/v2/macro-server/fixtures/launch/scenarios.json"
    );
    let provider = Provider::working();
    let (fixture, deployment) = Fixture::manual(&provider).await;
    // A deadline that is reserved and has no run yet.
    let schedule = fixture
        .schedule("operation-daily", &deployment, START + HOUR, Repeat::Daily)
        .await;
    let schedules = Schedules::new(fixture.server.store.clone(), Kind::Owner);
    let mut tx = schedules.begin().await.unwrap();
    let mut occurrence = Occurrence {
        schedule_id: schedule.clone(),
        due_at_ms: START + HOUR,
        scope: tx.schedule(&schedule).await.unwrap().unwrap().scope,
    };
    tx.commit().await.unwrap();

    let scenarios: Vec<Value> = serde_json::from_str(EXAMPLES).unwrap();
    let mut replayed = 0;
    for (index, scenario) in scenarios.iter().enumerate() {
        if scenario["check"] != "inspectLaunch" {
            continue;
        }
        let name = scenario["name"].as_str().unwrap();
        let enable = "UPDATE server_deployments SET state = 'enabled', mandate = 'active'";
        let (mut target, mut now, mut reserved) = (deployment.clone(), START, false);
        let (change, undo) = match name {
            "lancement du déploiement confirmé" => (NOTHING, NOTHING),
            "lancement sans déploiement confirmé" => (
                "UPDATE server_deployments SET state = 'removed', mandate = 'none'",
                enable,
            ),
            "lancement d’un déploiement suspendu" => {
                ("UPDATE server_deployments SET state = 'suspended'", enable)
            }
            "lancement d’une ancienne révision" => {
                target["revision"] = 2.into();
                (NOTHING, NOTHING)
            }
            "lancement sans mandat" => ("UPDATE server_deployments SET mandate = 'none'", enable),
            "lancement avec un mandat révoqué" => {
                ("UPDATE server_deployments SET mandate = 'revoked'", enable)
            }
            "lancement à l’expiration du mandat" => {
                now += DAY;
                (NOTHING, "UPDATE server_space SET clock_floor_ms = 0")
            }
            "lancement avec une horloge reculée" => (
                "UPDATE server_space SET clock_floor_ms = 1768028400001",
                "UPDATE server_space SET clock_floor_ms = 0",
            ),
            "lancement pendant une exécution du même déploiement"
            | "lancement sans contrôle de l’occupation" => {
                reserved = true;
                (NOTHING, "DELETE FROM server_departures")
            }
            other => panic!("unknown scenario: {other}"),
        };
        let expected = scenario["expected"]["code"]
            .as_str()
            .map(|code| match code {
                "not_found" | "stale_revision" | "mandate_revoked" | "deployment_busy" => code,
                "deployment_suspended"
                | "mandate_missing"
                | "mandate_expired"
                | "clock_untrusted" => "validation_failed",
                other => panic!("unknown code: {other}"),
            });
        fixture.server.execute(change).await;
        if reserved {
            let mut tx = schedules.begin().await.unwrap();
            tx.reserve(&occurrence).await.unwrap();
            tx.commit().await.unwrap();
            // A deadline is handled once.
            occurrence.due_at_ms += DAY;
        }
        fixture.set_clock(now);
        let before = fixture.runs().await;
        let request = fixture.order(&format!("operation-scenario-{index}"), &target);
        let answer = fixture.deliver(&request, &Relay::open()).await;
        let refused = answer.as_ref().err();
        assert_eq!(
            refused.map(|error| &error["code"]),
            expected.map(Value::from).as_ref(),
            "{name}"
        );
        // A reserved deadline has no run to name.
        assert!(refused.is_none_or(|error| error.get("active_run_id").is_none()));
        fixture.finish().await;
        let started = i64::from(expected.is_none());
        assert_eq!(fixture.runs().await, before + started, "{name}");
        fixture.set_clock(START);
        fixture.server.execute(undo).await;
        replayed += 1;
    }
    assert_eq!(replayed, 10);
}
