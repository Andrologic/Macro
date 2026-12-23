//! Services that a run of a personal space gives to the engine. They only allow
//! what `HostInspector` qualifies: a declared model and reads in the run folder.
use super::{admission, refusal, PROJECT_ID};
use crate::policy::{Policy, PolicyGate};
use argentic_runtime::{
    content_network::{ContentNetwork, UnavailableNetwork},
    harness::{
        AgentExecutor030, AgentExecutorContext030, ArgenticAdapter030, HarnessAdapter030,
        HarnessObservation030,
    },
    host::{
        ActionPolicyLease, ActionPolicySource, HostContext, HostPolicyLease, PolicyFuture,
        PolicySource, ProjectPolicyLease, ProjectToolPolicy,
    },
    permissions::{
        evaluate_requested, normalize_requested, Action, ActionRequest, Effect, PathContext,
        Preset, RequestedPermissions,
    },
    persistence::{start030::StartCapture030, Result},
};
use macro_engine::{scope_for, EngineHost, EventSink, HostEvent, PolicyCapture, Space};
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{Arc, Mutex},
};

pub(super) fn ceiling() -> RequestedPermissions {
    RequestedPermissions::Preset(Preset::ReadOnly)
}

pub(super) struct ServerHost {
    pub space: Space,
    pub gate: Arc<PolicyGate>,
    pub adapter: Arc<ArgenticAdapter030>,
}

impl EngineHost for ServerHost {
    fn space(&self) -> &Space {
        &self.space
    }
    fn policy(&self, capture: PolicyCapture) -> Arc<dyn PolicySource> {
        Arc::new(ReadOnly {
            gate: self.gate.clone(),
            capture,
        })
    }
    fn argentic_adapter(&self) -> Result<Arc<ArgenticAdapter030>> {
        Ok(self.adapter.clone())
    }
    fn network(&self) -> Arc<dyn ContentNetwork> {
        Arc::new(UnavailableNetwork)
    }
    fn events(&self) -> Arc<dyn EventSink> {
        Arc::new(NoInterface)
    }
}

struct NoInterface;

impl EventSink for NoInterface {
    fn publish(&self, _: HostEvent) {}
}

/// The host policy is read again before each piece of work. A suspended space
/// finishes its current runs. A withdrawn one, or one without a policy, does not.
struct ReadOnly {
    gate: Arc<PolicyGate>,
    capture: PolicyCapture,
}

impl ReadOnly {
    fn check(&self) -> Result<()> {
        self.gate.storage().map_err(admission)?;
        let known = self.capture.call_permissions.is_none()
            && self
                .capture
                .ceiling
                .as_ref()
                .is_none_or(|captured| *captured == json!(ceiling()));
        known
            .then_some(())
            .ok_or_else(|| refusal("CAPTURE_CHANGED", "policy"))
    }
}

impl PolicySource for ReadOnly {
    fn lock_project<'a>(&'a self, project: &'a str) -> PolicyFuture<'a, ProjectPolicyLease> {
        Box::pin(async move {
            self.check()?;
            if project != PROJECT_ID {
                return Err(refusal("PERMISSION", "project"));
            }
            let tools = ProjectToolPolicy { read_only: true };
            Ok(ProjectPolicyLease::new(tools, ceiling(), ()))
        })
    }
    fn lock_ceiling(&self) -> PolicyFuture<'_, HostPolicyLease> {
        Box::pin(async move {
            self.check()?;
            Ok(HostPolicyLease::new(
                ceiling(),
                "macro-server-read-only/1".into(),
                (),
            ))
        })
    }
}

/// Allow reads inside the folder of the run and nothing else. Nobody can answer
/// a request for approval, so one is never needed nor accepted.
pub(super) struct ReadActions {
    pub gate: Arc<PolicyGate>,
}

impl ActionPolicySource for ReadActions {
    fn lock_current<'a>(
        &'a self,
        capture: &'a StartCapture030,
        payload: &'a Value,
    ) -> PolicyFuture<'a, ActionPolicyLease> {
        Box::pin(async move {
            self.gate.storage().map_err(admission)?;
            let changed = || refusal("CAPTURE_CHANGED", "approval");
            let private: Value = serde_json::from_str(&capture.private_capture_json)?;
            let scope: Value =
                serde_json::from_str(private["callScopeJson"].as_str().ok_or_else(changed)?)?;
            let folder = Path::new(scope["root"].as_str().ok_or_else(changed)?);
            let current = scope_for(folder, &capture.source.owner)?;
            if capture.source.owner.project_id != PROJECT_ID
                || private["argenticHostCeiling"] != json!(ceiling())
                || ["projectId", "sourceOwner", "root", "rootIdentity"]
                    .iter()
                    .any(|field| current[*field] != scope[*field])
            {
                return Err(changed());
            }
            let policy = normalize_requested(
                ceiling(),
                // The preset has no rule, so nothing here depends on a home.
                PathContext {
                    workspace: folder.to_owned(),
                    home: folder.to_owned(),
                },
            )
            .map_err(|_| refusal("PERMISSION", "approval"))?;
            let native = &payload["nativeRequest"];
            if native["method"] != "argentic/tool/requestApproval" {
                return Ok(ActionPolicyLease::new(false, ()));
            }
            let requests: Vec<ActionRequest> =
                serde_json::from_value(native["params"]["actions"].clone())?;
            let allowed = !requests.is_empty()
                && requests.iter().all(|request| {
                    request.action() == Action::Read
                        && evaluate_requested(&policy, request) == Ok(Effect::Allow)
                });
            Ok(ActionPolicyLease::new(allowed, ()).with_argentic_policy(policy, true))
        })
    }
}

/// Argentic adapter that starts only if the host policy did not change since
/// the admission. The engine asks for the executor after the commit of the run
/// and before any work. A refusal here makes it interrupt the run.
pub(super) struct ConfirmedAdapter {
    pub adapter: Arc<ArgenticAdapter030>,
    pub gate: Arc<PolicyGate>,
    /// Policy read by the admission, in the transaction of the run.
    pub admitted: Arc<Mutex<Option<Policy>>>,
}

impl ConfirmedAdapter {
    /// Same rule as [`crate::policy::Admission::confirm`], whose value borrows
    /// the gate and cannot be kept by the engine.
    fn confirm(&self) -> Result<()> {
        let admitted = self.admitted.lock().ok().and_then(|mut kept| kept.take());
        let current = self.gate.storage().map_err(admission)?;
        (current.closed().is_none() && Some(current) == admitted)
            .then_some(())
            .ok_or_else(|| refusal("SPACE_ADMISSION_CLOSED", "policy"))
    }
}

/// Only used once the version is compiled and checked by the adapter itself.
impl HarnessAdapter030 for ConfirmedAdapter {
    fn id(&self) -> &str {
        self.adapter.id()
    }
    fn adapter_id(&self) -> &str {
        self.adapter.adapter_id()
    }
    fn module_json(&self) -> &str {
        self.adapter.module_json()
    }
    fn qualify_agent(&self, agent: &Value, pointer: &str) -> Result<()> {
        self.adapter.qualify_agent(agent, pointer)
    }
    fn observe<'a>(
        &'a self,
        host: &'a HostContext,
        scope: &'a Value,
        read_only: bool,
    ) -> PolicyFuture<'a, HarnessObservation030> {
        self.adapter.observe(host, scope, read_only)
    }
    fn validate_observation(
        &self,
        document: &Value,
        scope: &Value,
        observed: &HarnessObservation030,
    ) -> Result<()> {
        self.adapter.validate_observation(document, scope, observed)
    }
    fn executor(&self, context: AgentExecutorContext030<'_>) -> Result<Arc<dyn AgentExecutor030>> {
        self.confirm()?;
        self.adapter.executor(context)
    }
    fn supports_host_approval(&self) -> bool {
        self.adapter.supports_host_approval()
    }
    fn supports_mcp_equipment(&self) -> bool {
        self.adapter.supports_mcp_equipment()
    }
}
