//! Prepare the daily report through the local publication and schedule APIs.
//! Only the initial delivery is synthetic. No renewal uses this authority.
use super::*;
use crate::{
    connect::{
        association::Associated,
        canonical::{encode_base64, sha256_hex},
        message::Message,
        operation::Capability,
        producer::{Clock, DeliveryAuthority, PublicationService},
        publications::SpacePublications,
        rights::{Actor, Scope},
        store::SpaceInstanceStore,
        Check,
    },
    connections::providers::ProviderCatalog,
    deployment::{AgentCapability, Launches, Publications, ScheduleRequest},
    host::Kind,
    policy::PolicyGate,
    store::SpaceStore,
};
use macro_engine::schedule::{
    DepartureLauncher, Outcome, Planner, Repeat, ScheduleStore, TickReport, TimingInput,
};
use serde_json::Value;

struct InitialDelivery<'a, C>(&'a C);
impl<C: Clock + Sync> DeliveryAuthority for InitialDelivery<'_, C> {
    async fn authorize(&self) -> Check<i64> {
        Ok(self.0.now() + 60_000)
    }
}

pub(super) async fn schedule<C: Clock + Clone + Send + Sync + 'static>(
    store: Arc<SpaceStore>,
    instances: SpaceInstanceStore,
    origin: &RelayOrigin,
    associated: &Associated,
    provider: &provider::Provider,
    clock: C,
    first_at_ms: i64,
) -> Arc<Launches<LocalModels, C>> {
    let (models, settings) = PersonalModels::restore(store.clone(), Kind::Owner)
        .await
        .unwrap();
    let inspector = ProviderCatalog::open(&store, Kind::Owner, &models.declarations().unwrap())
        .await
        .unwrap()
        .with_default_model(settings.default_model())
        .inspector()
        .with_entry_reviews(true);
    let qualified: crate::deployment::Qualified =
        [AgentCapability::Models, AgentCapability::PrivateFiles].into();
    let publications =
        Publications::open(store.clone(), inspector, clock.clone(), qualified.clone())
            .await
            .unwrap();
    let service = SpacePublications::new(Arc::new(publications), instances);
    let device = associated.receipt().actor.clone();
    let binding = associated.binding();
    let scope = Scope {
        actor: &Actor::Session {
            device: device.clone(),
            active: true,
        },
        binding,
        rights: Some(associated.rights()),
        capabilities: &[Capability::Publication, Capability::Receipts].into(),
    };
    let mut serial = 0;
    let mut call = async |operation: &str, body: Value| {
        serial += 1;
        let request = Message::new(json!({
            "contract": CONTRACT, "type":"request", "request_id":format!("request-{serial:04}"),
            "account_id": binding.account_id, "instance_id": binding.instance_id,
            "rights_generation":associated.rights().generation, "operation":operation, "body":body
        }))
        .unwrap();
        let reply = service
            .handle(&request, scope, &InitialDelivery(&clock))
            .await
            .unwrap();
        request.validate_exchange(&reply).unwrap();
        reply.value()["result"].clone()
    };
    let archive = report::archive();
    let settings = br#"{"schemaVersion":1,"hiddenAgentIds":[],"workingFolderMode":"perExecution"}"#;
    let describe = |bytes: &[u8]| json!({"bytes":bytes.len(),"sha256":sha256_hex(bytes)});
    let begun = call(
        "publication.begin",
        json!({
            "operation_id":"operation-begin", "target":{"kind":"new"},
            "source":{"library_id":"library-demo","system_id":"report","version":1},
            "archive":describe(&archive), "settings":describe(settings)
        }),
    )
    .await;
    let id = &begun["receipt"]["result"]["publication_id"];
    for (part, bytes) in [
        ("archive", archive.as_slice()),
        ("settings", settings.as_slice()),
    ] {
        call(
            "publication.chunk",
            json!({
                "publication_id":id, "part":part, "offset":0, "bytes":bytes.len(),
                "sha256":sha256_hex(bytes), "data":encode_base64(bytes)
            }),
        )
        .await;
    }
    let prepared = call("publication.prepare", json!({"publication_id":id, "configuration":{
        "start_message":null,"connections":[],"inputs":[{"key":"orders","type":"number","value":"3"}]
    }})).await;
    assert_eq!(prepared["outcome"], "ready", "{prepared}");
    let plan = &prepared["plan"];
    let approvals: Vec<_> = plan["permissions"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|p| p["approval_id"].as_str())
        .collect();
    let confirmed = call("publication.confirm", json!({
        "operation_id":"operation-confirm","publication_id":id,"plan_id":plan["plan_id"],
        "plan_sha256":prepared["plan_sha256"],"deployment_id":plan["deployment"]["deployment_id"],
        "expected_revision":plan["deployment"]["base_revision"],"approvals":approvals,
        "confirmation":"activate_deployment"
    })).await;
    let deployment = &confirmed["receipt"]["result"]["deployment"];
    let policy = PolicyGate::for_local_owner(&store, origin, &binding.account_id);
    let (launches, _) = Launches::open_under(
        policy,
        store,
        LocalModels(models, provider.base_url.clone(), false),
        clock,
        qualified,
        true,
    )
    .await
    .unwrap();
    launches
        .schedule(ScheduleRequest {
            operation_id: "operation-daily".into(),
            actor_id: device.device_id,
            deployment_id: deployment["deployment_id"].as_str().unwrap().into(),
            revision: deployment["revision"].as_i64().unwrap(),
            timing: TimingInput {
                first_at_ms,
                time_zone: "UTC".into(),
                repeat: Repeat::Daily,
            },
        })
        .await
        .unwrap();
    launches
}

fn idle(tick: TickReport) {
    assert!(
        !tick.clock_untrusted
            && tick.failures.is_empty()
            && tick.settled.is_empty()
            && tick.refused.is_empty(),
        "{tick:?}"
    );
}

pub(super) async fn report_due(
    planner: &mut Planner<impl ScheduleStore, impl DepartureLauncher>,
    store: &SpaceStore,
    due: i64,
) {
    let tick = planner.tick().await;
    assert!(
        !tick.clock_untrusted
            && tick.failures.is_empty()
            && tick.refused.is_empty()
            && matches!(tick.settled.as_slice(), [(occurrence, Outcome::Started { .. })] if occurrence.due_at_ms == due),
        "{tick:?}"
    );
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            idle(planner.tick().await);
            let state: Option<String> = sqlx::query_scalar(
                "SELECT e.state_json FROM architect_launch_schedule_runs l
                 JOIN server_runs r USING (system_id)
                 JOIN engine_flow030_runs e USING (system_id)
                 WHERE l.due_at_ms = ? AND r.ended_at_ms IS NOT NULL",
            )
            .bind(due)
            .fetch_optional(store.pool())
            .await
            .unwrap();
            if let Some(state) = state {
                let state: Value = serde_json::from_str(&state).unwrap();
                assert_eq!(state["verdict"], "succeeded", "{state}");
                assert!(state["activations"][0]["result"]["outputJson"]
                    .as_str()
                    .unwrap()
                    .contains("three orders"));
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("daily report did not finish");
    idle(planner.tick().await);
}

pub(super) async fn refused(
    planner: &mut Planner<impl ScheduleStore, impl DepartureLauncher>,
    due: i64,
    code: &str,
) {
    let tick = planner.tick().await;
    assert!(
        !tick.clock_untrusted
            && tick.failures.is_empty()
            && tick.settled.is_empty()
            && matches!(tick.refused.as_slice(), [item] if item.last_due_at_ms == due && item.refusal.code() == code),
        "{tick:?}"
    );
    idle(planner.tick().await);
}
