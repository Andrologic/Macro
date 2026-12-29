//! Services that a run of a personal space gives to the engine. They only allow
//! what `HostInspector` qualifies and the plan shows: a declared model, the access to
//! the run folder and the MCP tools that the owner declared to only read.
use super::{admission, refusal, storage, Granted, PROJECT_ID};
use crate::{
    connect::canonical::sha256_hex,
    connections::mcp::{McpError, RunMcp},
    policy::{Policy, PolicyGate},
};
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
        evaluate_requested, normalize_requested, ActionRequest, Effect, PathContext,
        RequestedPermissions,
    },
    persistence::{dto::EngineFailure, start030::StartCapture030, Result},
};
use macro_engine::{scope_for, EngineHost, EventSink, HostEvent, PolicyCapture, Space};
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{Arc, Mutex},
};

/// Everything that one run may do. The permissions of each agent still apply below.
#[derive(Clone)]
pub(super) struct Rights {
    pub plan: Arc<CommandPlan>,
    /// From the plan in force. It never changes during the run.
    pub granted: Granted,
    /// Tools that a revocation or a narrower declaration removes at once.
    pub mcp: Arc<RunMcp>,
}

/// Only the project lease locks publication. The host qualification is fixed
/// for the lifetime of the locked space and the policy gate is read afresh.
pub(super) struct CommandPlan {
    pub store: Arc<crate::store::SpaceStore>,
    pub deployment: String,
    pub digest: String,
}

impl CommandPlan {
    async fn lock(&self) -> Result<(tokio::sync::OwnedRwLockReadGuard<()>, bool)> {
        let guard = self.store.command_plans.clone().read_owned().await;
        let mut db = self.store.pool().acquire().await?;
        let installed = super::store::deployment(&mut db, &self.deployment)
            .await
            .map_err(super::refused)?;
        let current = installed.is_some_and(|version| {
            super::plan_digest(&version.installed.plan).is_ok_and(|digest| digest == self.digest)
        });
        Ok((guard, current))
    }
}

impl Rights {
    /// Ceiling captured for the run.
    pub fn approved(&self) -> RequestedPermissions {
        self.granted.ceiling(self.mcp.approved())
    }

    /// Ceiling now, never wider than [`Self::approved`].
    async fn current(&self) -> Result<RequestedPermissions> {
        let tools = self.mcp.current().await.map_err(unreadable)?;
        Ok(self.granted.ceiling(tools))
    }
}

pub(super) struct ServerHost {
    pub space: Space,
    pub gate: Arc<PolicyGate>,
    pub adapter: Option<Arc<ArgenticAdapter030>>,
    pub rights: Rights,
}

impl EngineHost for ServerHost {
    fn space(&self) -> &Space {
        &self.space
    }
    fn policy(&self, capture: PolicyCapture) -> Arc<dyn PolicySource> {
        Arc::new(GrantedPolicy {
            gate: self.gate.clone(),
            rights: self.rights.clone(),
            capture,
        })
    }
    fn argentic_adapter(&self) -> Result<Arc<ArgenticAdapter030>> {
        self.adapter
            .clone()
            .ok_or_else(|| refusal("model_unavailable", "model"))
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
struct GrantedPolicy {
    gate: Arc<PolicyGate>,
    rights: Rights,
    capture: PolicyCapture,
}

impl GrantedPolicy {
    fn check(&self) -> Result<()> {
        let policy = self.gate.storage().map_err(admission)?;
        if policy.kind() != crate::host::Kind::Owner {
            return Err(refusal("PERMISSION", "usage"));
        }
        let known = self.capture.call_permissions.is_none()
            && self
                .capture
                .ceiling
                .as_ref()
                .is_none_or(|captured| *captured == json!(self.rights.approved()));
        known
            .then_some(())
            .ok_or_else(|| refusal("CAPTURE_CHANGED", "policy"))
    }
}

/// Without a proof that a tool is still allowed, nothing is.
fn unreadable(error: McpError) -> EngineFailure {
    refusal(error.code(), "mcp")
}

impl PolicySource for GrantedPolicy {
    fn lock_project<'a>(&'a self, project: &'a str) -> PolicyFuture<'a, ProjectPolicyLease> {
        Box::pin(async move {
            self.check()?;
            if project != PROJECT_ID {
                return Err(refusal("PERMISSION", "project"));
            }
            let tools = ProjectToolPolicy {
                read_only: self.rights.granted.read_only(),
            };
            let current = self.rights.current().await?;
            #[cfg(any(target_arch = "aarch64", target_arch = "x86_64"))]
            if !self.rights.granted.commands.is_empty() {
                let (guard, active) = self.rights.plan.lock().await?;
                let commands = if active {
                    self.rights.granted.commands.as_ref().clone()
                } else {
                    Vec::new()
                };
                return Ok(ProjectPolicyLease::new(tools, current, guard)
                    .with_read_only_commands(commands));
            }
            Ok(ProjectPolicyLease::new(tools, current, ()))
        })
    }
    fn lock_ceiling(&self) -> PolicyFuture<'_, HostPolicyLease> {
        Box::pin(async move {
            self.check()?;
            // The digest names the approved ceiling. Losing a tool narrows the
            // permissions without preventing the rest of the run.
            let approved = json!(self.rights.approved()).to_string();
            let commands = &self.rights.granted.commands;
            let lease = HostPolicyLease::new(
                self.rights.current().await?,
                format!("macro-server-rights/1:{}", sha256_hex(approved.as_bytes())),
                self.rights.plan.clone(),
            );
            #[cfg(any(target_arch = "aarch64", target_arch = "x86_64"))]
            if !commands.is_empty() {
                return Ok(lease.with_read_only_commands(commands.as_ref().clone()));
            }
            Ok(lease)
        })
    }
}

/// Allow what the plan grants in the folder of the run and the approved MCP tools.
/// Argentic asks before each write and script, and for a tool that asks once a
/// person accepted, then holds the answer until it hands the action over. A
/// withdrawn space therefore stops at once, and a full folder takes no more writes.
pub(super) struct GrantedActions {
    pub gate: Arc<PolicyGate>,
    pub rights: Rights,
}

impl ActionPolicySource for GrantedActions {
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
                || private["argenticHostCeiling"] != json!(self.rights.approved())
                || ["projectId", "sourceOwner", "root", "rootIdentity"]
                    .iter()
                    .any(|field| current[*field] != scope[*field])
            {
                return Err(changed());
            }
            let policy = normalize_requested(
                self.rights.current().await?,
                // Rules only name paths of this folder, so nothing depends on a home.
                PathContext {
                    workspace: folder.to_owned(),
                    home: folder.to_owned(),
                },
            )
            .map_err(|_| refusal("PERMISSION", "approval"))?;
            let native = &payload["nativeRequest"];
            if native["method"] == "mcp/tool/requestApproval" {
                let named = |field: &str| native["params"][field].as_str().map(str::to_owned);
                let allowed = named("server")
                    .zip(named("tool"))
                    .is_some_and(|(server, tool)| {
                        let tool = Some(tool);
                        evaluate_requested(&policy, &ActionRequest::Mcp { server, tool })
                            == Ok(Effect::Allow)
                    });
                return Ok(ActionPolicyLease::new(allowed, ()));
            }
            if native["method"] != "argentic/tool/requestApproval" {
                return Ok(ActionPolicyLease::new(false, ()));
            }
            let requests: Vec<ActionRequest> =
                serde_json::from_value(native["params"]["actions"].clone())?;
            let mut allowed = !requests.is_empty()
                && requests.iter().all(|request| {
                    self.rights.granted.covers(request)
                        && evaluate_requested(&policy, request) == Ok(Effect::Allow)
                });
            let writes = |request: &ActionRequest| matches!(request, ActionRequest::Write { .. });
            if allowed && requests.iter().any(writes) {
                let folder = folder.to_owned();
                // A folder that cannot be measured does not grow either.
                allowed = tokio::task::spawn_blocking(move || storage::may_write(&folder))
                    .await
                    .is_ok_and(|room| room.unwrap_or(false));
            }
            Ok(ActionPolicyLease::new(allowed, ())
                .with_argentic_policy(policy, self.rights.granted.read_only()))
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
