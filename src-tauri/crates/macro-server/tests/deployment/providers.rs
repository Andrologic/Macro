//! Two personal providers, the real vault, planner, adapter and inventory.
//! Connect's authority and the device are synthetic in both modes.
use super::*;
use macro_server::{
    connect::{
        canonical::timestamp,
        mandate::{admit_validation, SpaceRightsContext},
        producer::{InstanceStore, ProviderService, SpaceProof},
        providers::SpaceProviders,
        MANDATE_MS,
    },
    connections::access::{setup::PersonalSetup, PersonalModels},
};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Endpoint {
    destination: String,
    model: String,
    key: String,
}

impl Endpoint {
    fn declaration(&self, alias: &str) -> Value {
        json!({
            "connection_id": format!("conn_{alias}"), "provider_id": format!("provider-{alias}"),
            "protocol": "chat-completions", "destination": self.destination,
            "models": [{"name": format!("{alias}/{}", self.model), "model_id": self.model, "efforts": []}],
            "key": {"expected_generation": 0, "value": self.key}
        })
    }
}

type Runs = Arc<Launches<PersonalModels, TestClock>>;

async fn open(f: &mut Fixture, config: Option<Value>, default: &str) -> Runs {
    let store = f.server.store.clone();
    let clock = f.server.clock.clone();
    let setup = PersonalSetup::open(store.clone(), f.instance().await, clock.clone())
        .await
        .unwrap();
    let api = SpaceProviders::new(setup.clone(), f.instance().await);
    let owner = device("one");
    if let Some(body) = config {
        let request = f.server.request("providers.configure", body);
        let answer = api.handle(&request, &owner, None).await.unwrap();
        request.validate_exchange(&answer).unwrap();
    }
    let request = f.server.request("providers.read", json!({}));
    let answer = api.handle(&request, &owner, None).await.unwrap();
    request.validate_exchange(&answer).unwrap();
    let settings = &answer.value()["result"];
    assert_eq!(settings["default_model"], default);
    assert_eq!(settings["connections"].as_array().unwrap().len(), 2);
    for conn in settings["connections"].as_array().unwrap() {
        assert_eq!(conn["state"], "active");
    }
    let models = setup.models().clone();
    let catalog = ProviderCatalog::open(&store, Kind::Owner, &models.declarations().unwrap())
        .await
        .unwrap();
    f.server.inspector.1 = Some(
        catalog
            .with_default_model(models.default_model().unwrap().as_deref())
            .inspector()
            .with_perimeter(Perimeter::of(&f.server.qualified)),
    );
    f.server.start().await;
    Launches::open(store, models, clock, f.server.qualified.clone())
        .await
        .unwrap()
        .0
}

// Supply a synthetic Connect answer before each deadline. The store verifies
// the scope, timestamps and sequence in the same transaction as the renewal.
async fn validate(f: &Fixture, deployment: &str) {
    let store = f.instance().await;
    let (m, _) = store.mandate(deployment).await.unwrap().unwrap();
    let rights = store.space_rights().await.unwrap();
    let now = f.server.clock.now();
    let mut body = json!({
        "mandate_id": m.mandate_id, "mandate_revision": m.revision,
        "deployment_id": deployment, "deployment_revision": m.deployment_revision,
        "plan_sha256": m.plan_sha256, "applied_through_sequence": 0,
        "space_rights": {"space_id": A, "rights_generation": rights.rights_generation}
    });
    let request = Message::new(json!({
        "contract": "macro-server-1", "type": "request", "request_id": format!("request-{now}"),
        "account_id": m.account_id, "instance_id": m.instance_id, "operation": "mandate.validate", "body": body
    })).unwrap();
    body["validated_at"] = json!(timestamp(now).unwrap());
    body["expires_at"] = json!(timestamp(now + MANDATE_MS).unwrap());
    body["space_rights"]["account_id"] = json!(m.account_id);
    body["space_rights"]["instance_id"] = json!(m.instance_id);
    body["space_rights"]["validated_at"] = body["validated_at"].clone();
    body["space_rights"]["applied_through_sequence"] = json!(0);
    let response = Message::response(&request, body).unwrap();
    let renewed = admit_validation(&m, &request, &response, now, now, 0).unwrap();
    let proof = SpaceProof {
        previous: &rights,
        request: &request,
        response: &response,
        context: SpaceRightsContext {
            relay_origin: RELAY,
            started: now,
            now,
            last_observed: store.clock_floor().await.unwrap(),
            applied_through: 0,
        },
    };
    store.renew_with_rights(&m, &renewed, proof).await.unwrap();
}

async fn finish(f: &Fixture, runs: &Runs) {
    tokio::time::timeout(Duration::from_secs(120), async {
        while f.open_runs().await != 0 {
            runs.settle_runs().await.unwrap();
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("report did not finish");
    assert_eq!(f.state().await["verdict"], "succeeded");
}

async fn week([first, second]: [Endpoint; 2]) {
    assert!(
        first.destination != second.destination,
        "use distinct endpoints"
    );
    let mut f = Fixture::unconfigured().await;
    f.server
        .execute("UPDATE server_space SET rights_generation = 1")
        .await;
    f.register_device(Capability::Providers, Permission::ProvidersManage)
        .await;
    f.server.capabilities.insert(Capability::Inventory);
    f.server.qualified = [
        AgentCapability::Models,
        AgentCapability::PrivateFiles,
        AgentCapability::LocalNetwork,
    ]
    .into();
    let permissions = [
        Permission::ProvidersManage,
        Permission::DeploymentsPublish,
        Permission::DeploymentsActivate,
        Permission::ServerRead,
        Permission::DeploymentsRead,
        Permission::RunsRead,
    ];
    f.grant(&permissions).await;
    f.server.gate.generation = f.server.rights.generation;
    let default = format!("first/{}", first.model);
    let explicit = format!("second/{}", second.model);
    let config = json!({
        "operation_id": "operation-configure", "expected_generation": 0,
        "providers": [first.declaration("first"), second.declaration("second")],
        "default_model": default
    });
    let expected = [
        ("provider-first", first.model, first.destination),
        ("provider-second", second.model, second.destination),
    ];
    let runs = open(&mut f, Some(config), &default).await;
    let mut ids = BTreeSet::new();
    let mut daily = Value::Null;
    for (version, model) in [(1, json!({})), (2, json!({"name": explicit}))] {
        let archive = archive_with(model, |project| {
            project["flow"]["steps"]["summarize"]["prompt"] = json!(
                "Report the orders. Call agsdl_submit_result with results.report equal to the order count followed by ' orders', using digits."
            );
        });
        let target = if version == 1 { new() } else { update(&daily) };
        let prepared = perimeter::prepare(&f, target, version, &archive).await;
        assert_eq!(prepared["outcome"], "ready");
        let (provider, model, destination) = &expected[(version - 1) as usize];
        assert_eq!(
            prepared["plan"]["models"],
            json!([{
                "component": "agents/analyst", "provider": "owner_provider",
                "provider_id": provider, "model_id": model, "destination": destination
            }])
        );
        let operation = format!("operation-confirm-{version}");
        let deployment =
            applied(f.server.confirm(&operation, &prepared).await)["deployment"].clone();
        let run = runs
            .launch(LaunchRequest {
                operation_id: format!("operation-run-{version}"),
                actor_id: "alice".into(),
                deployment_id: id(&deployment["deployment_id"]),
                revision: version,
            })
            .await
            .unwrap();
        assert!(ids.insert(run.system_id));
        finish(&f, &runs).await;
        daily = deployment;
    }
    let first_due = START + HOUR;
    runs.schedule(schedule_request(
        "operation-daily",
        &daily,
        first_due,
        Repeat::Daily,
    ))
    .await
    .unwrap();
    runs.shutdown().await.unwrap();
    drop(runs);
    f.server.restart().await;
    let runs = open(&mut f, None, &default).await;
    assert_eq!(f.inventory().await["runs"].as_array().unwrap().len(), 2);
    let mut planner = runs.planner().unwrap();
    for day in 0..7 {
        let due = first_due + day * DAY;
        f.set_clock(due - MINUTE);
        validate(&f, &id(&daily["deployment_id"])).await;
        f.set_clock(due - 1);
        let early = planner.tick().await;
        assert!(early.failures.is_empty() && early.refused.is_empty() && early.settled.is_empty());
        f.set_clock(due);
        assert!(ids.insert(started(&planner.tick().await.settled, due)));
        finish(&f, &runs).await;
    }
    // A fresh device read after seven days without inventory reads.
    drop(planner);
    runs.shutdown().await.unwrap();
    drop(runs);
    f.server.restart().await;
    let runs = open(&mut f, None, &default).await;
    let again = runs.planner().unwrap().tick().await;
    assert!(again.failures.is_empty() && again.refused.is_empty() && again.settled.is_empty());
    let inventory = f.inventory().await;
    let reports = inventory["runs"].as_array().unwrap();
    assert_eq!(reports.len(), 9);
    for report in reports {
        assert!(ids.remove(&id(&report["run_id"])));
        assert_eq!(report["status"], "succeeded");
        assert!(report["report_summary"] == "3 orders");
    }
    let scheduled = inventory["deployments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["deployment_id"] == daily["deployment_id"])
        .unwrap();
    assert_eq!(scheduled["schedule"]["next_at_ms"], first_due + 7 * DAY);
}

#[tokio::test]
async fn simulated_week() {
    if !is_child("providers::simulated_week") {
        return;
    }
    let mock = || {
        Provider::start(|_| {
            Some((
                "agsdl_submit_result",
                json!({"results": {"report": "3 orders"}}),
            ))
        })
    };
    let providers = [mock(), mock()];
    let config = [0, 1].map(|i| Endpoint {
        destination: providers[i].base_url.clone(),
        model: format!("model-{i}"),
        key: format!("synthetic-key-{i}"),
    });
    week(config).await;
    for (i, count) in [1, 8].into_iter().enumerate() {
        let requests = providers[i].requests();
        assert_eq!(requests.len(), count);
        for request in requests {
            assert_eq!(request["model"], format!("model-{i}"));
        }
    }
}

#[tokio::test]
#[ignore = "requires two explicitly authorized free test endpoints"]
async fn live_week() {
    if !is_child("providers::live_week") {
        return;
    }
    let file = std::env::var_os("MACRO_FREE_TEST_PROVIDERS").expect("missing test configuration");
    use std::os::unix::fs::PermissionsExt;
    let input = fs::File::open(file).expect("cannot open test configuration");
    let metadata = input.metadata().unwrap();
    assert!(
        metadata.is_file() && metadata.permissions().mode() & 0o077 == 0,
        "use a private test configuration file (mode 0600)"
    );
    let endpoints: [Endpoint; 2] =
        serde_json::from_reader(input).unwrap_or_else(|_| panic!("invalid test configuration"));
    week(endpoints).await;
}
