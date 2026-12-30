//! `deployment.suspend`, `deployment.resume` and `schedule.clear` over the real
//! launches, planner, policy, rights and SQLite of a synthetic space. The relay
//! and the model provider are doubles: nothing here proves a network.
use super::{remote::*, *};
use macro_server::connect::producer::InstanceStore;
use std::sync::atomic::AtomicBool;

const SUSPEND: &str = "deployment.suspend";
const RESUME: &str = "deployment.resume";
const CLEAR: &str = "schedule.clear";
const FIRST: i64 = START + HOUR;
const STATE: &str = "SELECT state FROM server_deployments";

impl Fixture {
    async fn changing(provider: &Provider) -> (Self, Value) {
        let (mut fixture, deployment) = Self::remote_for(
            provider,
            Capability::Lifecycle,
            Permission::DeploymentsActivate,
        )
        .await;
        fixture
            .allow(&[Permission::DeploymentsActivate, Permission::SchedulesManage])
            .await;
        (fixture, deployment)
    }

    fn change(&self, operation: &str, id: &str, deployment: &Value) -> Message {
        let body = json!({
            "operation_id": id, "deployment_id": deployment["deployment_id"],
            "expected_revision": deployment["revision"],
        });
        self.server.request(operation, body)
    }

    async fn changed(&self, operation: &str, id: &str, deployment: &Value) -> Value {
        let request = self.change(operation, id, deployment);
        let answer = self.send(&request, &Relay::open()).await.unwrap();
        assert_eq!(answer["replayed"], false);
        assert_eq!(answer["receipt"]["state"], "applied");
        answer["receipt"].clone()
    }

    async fn text(&self, sql: &'static str) -> String {
        sqlx::query_scalar(sql)
            .fetch_one(self.server.store.pool())
            .await
            .unwrap()
    }

    async fn receipts(&self) -> i64 {
        self.server
            .count(
                "server_operations WHERE kind IN
                 ('deployment.suspend', 'deployment.resume', 'schedule.clear')",
            )
            .await
    }
}

#[tokio::test]
async fn a_suspension_keeps_the_work_and_never_replays_a_deadline() {
    if !is_child("lifecycle::a_suspension_keeps_the_work_and_never_replays_a_deadline") {
        return;
    }
    let release = Arc::new(AtomicBool::new(false));
    let released = release.clone();
    let provider = Provider::start(move |index| {
        while !released.load(Relaxed) {
            std::thread::sleep(Duration::from_millis(5));
        }
        Some(if index % 2 == 0 {
            ("list", json!({ "path": "." }))
        } else {
            (
                "agsdl_submit_result",
                json!({ "results": { "report": "three orders" } }),
            )
        })
    });
    let (mut fixture, deployment) = Fixture::changing(&provider).await;
    fixture
        .schedule(
            "operation-hourly",
            &deployment,
            FIRST,
            Repeat::Hourly { hours: 1 },
        )
        .await;
    let mut planner = fixture.planner();
    let running = fixture.launch("operation-run", &deployment).await.unwrap();

    let suspended = fixture
        .changed(SUSPEND, "operation-suspend-1", &deployment)
        .await;
    assert_eq!(
        suspended["result"],
        json!({ "deployment_id": deployment["deployment_id"], "deployment_revision": 1,
            "state": "suspended" })
    );
    // The run goes on. No other one starts, by hand or on time.
    assert_eq!(fixture.open_runs().await, 1);
    let refused = fixture.launch("operation-again", &deployment).await;
    assert_eq!(refused.unwrap_err(), "deployment_suspended");
    fixture.set_clock(FIRST);
    let report = planner.tick().await;
    assert_eq!(report.refused[0].refusal, Refusal::Suspended);
    assert!(report.settled.is_empty());
    release.store(true, Relaxed);
    assert_eq!(fixture.verdict().await, "succeeded");
    fixture.finish().await;
    drop(planner);

    // The answer was lost: the receipt survives a restart, and so does the state.
    fixture.launches = None;
    fixture.server.restart().await;
    fixture.open(&provider).await;
    assert_eq!(fixture.text(STATE).await, "suspended");
    let stored = fixture
        .instance()
        .await
        .receipt("operation-suspend-1")
        .await;
    assert_eq!(json!(stored.unwrap()), suspended);
    let read = json!({ "operation_id": "operation-suspend-1", "operation": SUSPEND });
    let read = fixture.server.request("operation.read", read);
    Message::response(&read, json!({ "receipt": suspended })).unwrap();

    // Two more deadlines pass before the planner runs. The last one is so recent
    // that the planner would still start it.
    let mut planner = fixture.planner();
    let now = FIRST + 2 * HOUR + 1000;
    fixture.set_clock(now);
    let resumed = fixture
        .changed(RESUME, "operation-resume-1", &deployment)
        .await;
    assert_eq!(
        resumed["result"],
        json!({ "deployment_id": deployment["deployment_id"], "deployment_revision": 1,
            "state": "active", "run_started": false })
    );
    assert_eq!(fixture.text(STATE).await, "enabled");
    let report = planner.tick().await;
    assert!(report.settled.is_empty() && report.refused.is_empty());
    let next: i64 = sqlx::query_scalar("SELECT next_at_ms FROM architect_launch_schedules")
        .fetch_one(fixture.server.store.pool())
        .await
        .unwrap();
    assert_eq!(next, FIRST + 3 * HOUR);
    let skipped = |due| ("refused deployment_suspended".to_owned(), due, None);
    let mut departures = vec![skipped(FIRST), skipped(FIRST + 2 * HOUR)];
    assert_eq!(fixture.departures().await, departures);

    // A repetition of the suspension only gives its receipt: it has no effect.
    let offline = Relay::new(Err(Code("unavailable")));
    let again = fixture.change(SUSPEND, "operation-suspend-1", &deployment);
    let replayed = fixture.send(&again, &offline).await.unwrap();
    assert_eq!(replayed, json!({ "receipt": suspended, "replayed": true }));
    assert_eq!(offline.asked.load(Relaxed), 0);
    assert_eq!(fixture.text(STATE).await, "enabled");

    fixture.set_clock(next);
    let started = started(&planner.tick().await.settled, next);
    assert_ne!(started, running.system_id);
    departures.push(("started".into(), next, Some(started)));
    assert_eq!(fixture.departures().await, departures);
    fixture.finish().await;
}

#[tokio::test]
async fn a_cleared_schedule_returns_to_manual_launches() {
    if !is_child("lifecycle::a_cleared_schedule_returns_to_manual_launches") {
        return;
    }
    let provider = Provider::working();
    let (fixture, deployment) = Fixture::changing(&provider).await;
    let empty = fixture.change(CLEAR, "operation-clear-1", &deployment);
    let refused = fixture.send(&empty, &Relay::open()).await;
    assert_eq!(refused, Err("stale_revision"));

    // Every schedule goes, or the deployment would not be on demand.
    for (id, first) in [("one", FIRST), ("two", FIRST + MINUTE)] {
        let id = format!("operation-schedule-{id}");
        fixture
            .schedule(&id, &deployment, first, Repeat::Daily)
            .await;
    }
    let mut planner = fixture.planner();
    fixture.set_clock(FIRST);
    let run = started(&planner.tick().await.settled, FIRST);
    let cleared = fixture
        .changed(CLEAR, "operation-clear-1", &deployment)
        .await;
    assert_eq!(
        cleared["result"],
        json!({ "deployment_id": deployment["deployment_id"], "deployment_revision": 1,
            "schedule": "none" })
    );
    for table in ["architect_launch_schedules", "server_schedules"] {
        assert_eq!(fixture.server.count(table).await, 0, "{table}");
    }
    // The run in progress and the result of its departure remain.
    assert_eq!(fixture.verdict().await, "succeeded");
    fixture.finish().await;
    assert_eq!(
        fixture.departures().await,
        [("started".into(), FIRST, Some(run))]
    );
    fixture.set_clock(FIRST + DAY);
    let report = planner.tick().await;
    assert!(report.settled.is_empty() && report.refused.is_empty() && report.failures.is_empty());
    fixture.set_clock(FIRST + HOUR);
    assert_eq!(fixture.text(STATE).await, "enabled");
}

/// Suspending and clearing only remove departures, so an expired mandate, old
/// rights or a closed admission do not prevent them. Resuming needs them all.
#[tokio::test]
async fn every_access_is_checked_again_before_a_resumption() {
    if !is_child("lifecycle::every_access_is_checked_again_before_a_resumption") {
        return;
    }
    let provider = Provider::working();
    let (mut fixture, deployment) = Fixture::changing(&provider).await;
    let database = Database(fixture.server.root.join("data/macro.db"));
    fixture
        .schedule("operation-daily", &deployment, FIRST, Repeat::Daily)
        .await;
    let closed = json!({
        "v": 1, "spaceId": A, "revision": 3, "kind": "owner", "admission": "closed",
        "reason": "suspended",
        "account": { "relayOrigin": RELAY, "accountId": "account-alice" },
    })
    .to_string();
    fixture.installation.write_policy(A, &closed);
    database.change("UPDATE server_space SET rights_validated_at_ms = 1");
    fixture
        .changed(SUSPEND, "operation-suspend-1", &deployment)
        .await;
    let request = fixture.change(RESUME, "operation-resume-1", &deployment);
    let refused = fixture.send(&request, &Relay::open()).await;
    assert_eq!(refused, Err("unavailable"));
    fixture.installation.write_policy(A, &open_policy());
    database.change("UPDATE server_space SET rights_validated_at_ms = 1768028400000");

    // Each change happens while the relay answers, after the first reading.
    for (change, undo, code) in [
        (
            "UPDATE server_deployments SET mandate = 'revoked'",
            "UPDATE server_deployments SET mandate = 'active'",
            "mandate_revoked",
        ),
        (
            "UPDATE server_space SET rights_validated_at_ms = 1",
            "UPDATE server_space SET rights_validated_at_ms = 1768028400000",
            "validation_failed",
        ),
        (
            "UPDATE server_connections SET state = 'revoked' WHERE class = 'model'",
            "UPDATE server_connections SET state = 'active' WHERE class = 'model'",
            "validation_failed",
        ),
        (
            "UPDATE server_space SET hold = 'restore'",
            "UPDATE server_space SET hold = 'none'",
            "unavailable",
        ),
        (
            "UPDATE server_deployments SET state = 'enabled'",
            "UPDATE server_deployments SET state = 'suspended'",
            "stale_revision",
        ),
        // Without its receipt, the resumption and the skipped deadlines go too.
        (
            "CREATE TRIGGER synthetic_failure BEFORE INSERT ON server_operations
             BEGIN SELECT RAISE(ABORT, 'synthetic'); END",
            "DROP TRIGGER synthetic_failure",
            "unavailable",
        ),
    ] {
        let (relay, changed) = (Relay::open(), database.clone());
        *relay.meanwhile.lock().unwrap() = Some(Box::new(move || changed.change(change)));
        assert_eq!(fixture.send(&request, &relay).await, Err(code), "{change}");
        assert_eq!(relay.asked.load(Relaxed), 1, "{change}");
        database.change(undo);
        assert_eq!(fixture.text(STATE).await, "suspended", "{change}");
        assert_eq!(fixture.receipts().await, 1, "{change}");
        assert_eq!(fixture.departures().await, []);
    }
    // The author lost the right meanwhile.
    let relay = Relay::open();
    let changed = database.clone();
    *relay.meanwhile.lock().unwrap() = Some(Box::new(move || {
        changed.change("UPDATE server_devices SET generation = generation + 1");
    }));
    assert_eq!(fixture.send(&request, &relay).await, Err("stale_rights"));
    fixture.server.rights.generation += 1;

    // An update keeps the suspension, and makes the former revision stale.
    fixture
        .server
        .capabilities
        .extend([Capability::Publication]);
    fixture
        .allow(&[
            Permission::DeploymentsActivate,
            Permission::DeploymentsPublish,
            Permission::SchedulesManage,
        ])
        .await;
    let target = json!({ "kind": "update", "deployment_id": deployment["deployment_id"],
        "expected_revision": 1 });
    fixture.server.gate.generation = fixture.server.rights.generation;
    let updated = fixture.publish(target, 4).await;
    assert_eq!(
        (&updated["revision"], &updated["state"]),
        (&json!(2), &json!("suspended"))
    );
    let request = fixture.change(RESUME, "operation-resume-1", &deployment);
    let refused = fixture.send(&request, &Relay::open()).await;
    assert_eq!(refused, Err("stale_revision"));

    // No refusal used the operation. The schedule is the one agreed before.
    fixture
        .changed(RESUME, "operation-resume-1", &updated)
        .await;
    assert_eq!(fixture.server.count("server_schedules").await, 1);
    fixture.assert_nothing_started().await;
}

/// The state of each scenario is written in the database, then the real checks
/// decide. The client only sees the code of the contract.
#[tokio::test]
async fn the_lifecycle_scenarios_give_the_expected_decision() {
    if !is_child("lifecycle::the_lifecycle_scenarios_give_the_expected_decision") {
        return;
    }
    const EXAMPLES: &str = include_str!(
        "../../../../../contracts/macro-pilot/v2/macro-server/fixtures/lifecycle/scenarios.json"
    );
    let provider = Provider::working();
    let (fixture, deployment) = Fixture::changing(&provider).await;
    let database = Database(fixture.server.root.join("data/macro.db"));
    let scenarios: Vec<Value> = serde_json::from_str(EXAMPLES).unwrap();
    let mut replayed = 0;
    for scenario in scenarios {
        if scenario["check"] != "inspectLifecycle" {
            continue;
        }
        let name = scenario["name"].as_str().unwrap();
        let (request, state) = (&scenario["args"][0], &scenario["args"][1]);
        let (found, mandate) = (&state["deployment"], &state["mandate"]);
        if state["scheduled"] == true {
            let request = schedule_request("operation-daily", &deployment, FIRST, Repeat::Daily);
            fixture.create_schedule(request).await.unwrap();
        }
        if found["state"] == "suspended" {
            database.change("UPDATE server_deployments SET state = 'suspended'");
        }
        if mandate.is_null() {
            database.change("UPDATE server_deployments SET mandate = 'none'");
        } else if mandate["state"] == "revoked" {
            database.change("UPDATE server_deployments SET mandate = 'revoked'");
        } else if mandate["plan_sha256"] != found["plan_sha256"] && !found.is_null() {
            database.change("UPDATE server_mandates SET plan_sha256 = printf('%064d', 0)");
        }
        if found.is_null() {
            database.change("UPDATE server_deployments SET state = 'removed', mandate = 'none'");
        }
        if state["now"].as_i64().unwrap() >= START + DAY {
            fixture.set_clock(START + DAY);
        }
        let mut target = deployment.clone();
        target["revision"] = request["body"]["expected_revision"].clone();
        let operation = request["operation"].as_str().unwrap();
        let request = fixture.change(operation, "operation-remote-1", &target);
        let answer = fixture.send(&request, &Relay::open()).await;
        let expected = scenario["expected"]["code"]
            .as_str()
            .map(|code| match code {
                "not_found" | "stale_revision" | "mandate_revoked" => code,
                "mandate_missing" | "mandate_expired" | "mandate_scope" => "validation_failed",
                other => panic!("unknown code: {other}"),
            });
        assert_eq!(answer.err(), expected, "{name}");
        assert_eq!(
            fixture.receipts().await,
            i64::from(expected.is_none()),
            "{name}"
        );
        fixture.assert_nothing_started().await;
        fixture.set_clock(START);
        database.change(
            "DELETE FROM architect_launch_schedules; DELETE FROM server_departures;
             DELETE FROM server_operations WHERE kind GLOB 'schedule.*' OR kind GLOB 'deployment.*';
             UPDATE server_deployments SET state = 'enabled', mandate = 'active';
             UPDATE server_space SET clock_floor_ms = 0;
             UPDATE server_mandates SET plan_sha256 =
                 (SELECT plan_sha256 FROM server_deployment_revisions)",
        );
        replayed += 1;
    }
    assert_eq!(replayed, 17);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn resume_does_not_revive_a_departure_in_preparation() {
    if !is_child("lifecycle::resume_does_not_revive_a_departure_in_preparation") {
        return;
    }
    check_suspension_during_preparation(true, false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn suspension_during_preparation_is_reported_consistently() {
    if !is_child("lifecycle::suspension_during_preparation_is_reported_consistently") {
        return;
    }
    check_suspension_during_preparation(false, false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn clearing_before_suspension_preserves_the_cancellation() {
    if is_child("lifecycle::clearing_before_suspension_preserves_the_cancellation") {
        check_suspension_during_preparation(true, true).await;
    }
}

async fn check_suspension_during_preparation(resume_immediately: bool, clear_first: bool) {
    let provider = Provider::start(|_| None);
    let (fixture, deployment) = Fixture::changing(&provider).await;
    fixture
        .schedule(
            "operation-hourly",
            &deployment,
            FIRST,
            Repeat::Hourly { hours: 1 },
        )
        .await;
    let mut planner = fixture.planner();
    let (reached, waiting) = mpsc::channel();
    let (release, resume) = mpsc::channel();
    *fixture.prepared.lock().unwrap() = Some(Box::new(move || {
        reached.send(()).unwrap();
        resume.recv_timeout(Duration::from_secs(30)).unwrap();
    }));
    fixture.set_clock(FIRST);
    let pass = tokio::spawn(async move { planner.tick().await });
    tokio::task::spawn_blocking(move || waiting.recv_timeout(Duration::from_secs(30)).unwrap())
        .await
        .unwrap();
    let expected = if clear_first {
        fixture
            .changed(CLEAR, "operation-clear-1", &deployment)
            .await;
        "SCHEDULE_CANCELLED"
    } else {
        "deployment_suspended"
    };
    fixture
        .changed(SUSPEND, "operation-suspend-1", &deployment)
        .await;
    if resume_immediately {
        fixture
            .changed(RESUME, "operation-resume-1", &deployment)
            .await;
    }
    release.send(()).unwrap();
    let report = pass.await.unwrap();
    assert!(report.failures.is_empty());
    assert_eq!(fixture.server.count("server_runs").await, 0);
    assert_eq!(
        fixture.departures().await,
        [(format!("failed {expected}"), FIRST, None)]
    );
    assert!(matches!(report.settled.as_slice(), [(_, Outcome::Failed {code})] if code == expected));
    assert!(provider.requests().is_empty());
}
