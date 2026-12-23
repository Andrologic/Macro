use argentic_runtime::{
    content_network::{ContentNetwork, UnavailableNetwork},
    harness::ArgenticAdapter030,
    host::{HostPolicyLease, PolicyFuture, PolicySource, ProjectPolicyLease},
    persistence::{failure, Result},
};
use macro_engine::{
    host_context, EngineHost, EventSink, HostEvent, PolicyCapture, PrivateRoot, Space,
};
use serde_json::json;
use std::sync::{Arc, Mutex};

/// Refuses every permission and exposes what the boundary passed to it.
struct Refusing(PolicyCapture);

impl PolicySource for Refusing {
    fn lock_project<'a>(&'a self, project: &'a str) -> PolicyFuture<'a, ProjectPolicyLease> {
        Box::pin(async move { Err(failure("PERMISSION", project, "Refused")) })
    }
    fn lock_ceiling(&self) -> PolicyFuture<'_, HostPolicyLease> {
        let captured = json!([self.0.ceiling, self.0.call_permissions]).to_string();
        Box::pin(async move { Err(failure("PERMISSION", &captured, "Refused")) })
    }
}

#[derive(Default)]
struct Events(Mutex<Vec<HostEvent>>);

impl EventSink for Events {
    fn publish(&self, event: HostEvent) {
        self.0.lock().unwrap().push(event);
    }
}

struct Host {
    space: Space,
    network: Arc<dyn ContentNetwork>,
    events: Arc<Events>,
}

impl EngineHost for Host {
    fn space(&self) -> &Space {
        &self.space
    }
    fn policy(&self, capture: PolicyCapture) -> Arc<dyn PolicySource> {
        Arc::new(Refusing(capture))
    }
    fn argentic_adapter(&self) -> Result<Arc<ArgenticAdapter030>> {
        Err(failure("MODEL_UNAVAILABLE", "harness", "No model access"))
    }
    fn network(&self) -> Arc<dyn ContentNetwork> {
        self.network.clone()
    }
    fn events(&self) -> Arc<dyn EventSink> {
        self.events.clone()
    }
}

#[tokio::test(flavor = "current_thread")]
async fn context_uses_only_the_services_of_its_host() {
    let (data, engine) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let space = Space::new(
        "instance-demo".parse().unwrap(),
        PrivateRoot::open(data.path()).unwrap(),
    )
    .with_engine_root(PrivateRoot::open(engine.path()).unwrap());
    let host = Host {
        space,
        network: Arc::new(UnavailableNetwork),
        events: Arc::default(),
    };
    let capture = PolicyCapture {
        ceiling: Some(json!("ceiling")),
        call_permissions: Some(json!("calls")),
    };
    let context = host_context(&host, capture);

    assert_eq!(context.root(), engine.path());
    assert!(Arc::ptr_eq(&context.network(), &host.network));
    let refused = context.lock_agsdl_host_permissions().await.err().unwrap();
    assert_eq!(refused.code, "PERMISSION");
    assert_eq!(refused.pointer, r#"["ceiling","calls"]"#);
    let refused = context.lock_execution_tools("project").await.err().unwrap();
    assert_eq!(refused.pointer, "project");
}

#[test]
fn a_host_without_an_interface_never_waits_for_private_access() {
    let events = Events::default();
    assert!(!events.can_request_private_access());
    events.publish(HostEvent::PrivateAccessChanged);
    assert_eq!(*events.0.lock().unwrap(), [HostEvent::PrivateAccessChanged]);
}
