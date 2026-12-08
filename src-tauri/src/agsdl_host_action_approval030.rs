//! Current Macro source/policy verification; no native approval or response API.
use crate::db::agsdl_execution::{failure, start030::StartCapture030, Result};
use argentic_runtime::host::{ActionPolicyLease, ActionPolicySource, PolicyFuture};
use serde_json::Value;
use std::path::{Path, PathBuf};
use tauri::Manager;
pub(crate) struct CurrentActionPolicy030<R: tauri::Runtime> {
    pub app: tauri::AppHandle<R>,
    pub config: crate::config::ConfigManager,
}
impl<R: tauri::Runtime> ActionPolicySource for CurrentActionPolicy030<R> {
    fn lock_current<'a>(
        &'a self,
        capture: &'a StartCapture030,
        payload: &'a serde_json::Value,
    ) -> PolicyFuture<'a, ActionPolicyLease> {
        Box::pin(async move {
            let workspace = self
                .app
                .state::<crate::WorkspaceMetadataRoot>()
                .0
                .read()
                .await
                .clone();
            let metadata = crate::agsdl_host_capture::metadata_root(&workspace)?;
            let source = crate::workspace::architect::lock_execution_source_owner(
                &workspace,
                &metadata,
                &capture.source.owner,
                None,
            )
            .await?;
            let ceiling = self
                .config
                .lock_agsdl_host_permissions()
                .await
                .map_err(|_| {
                    failure(
                        "PERMISSION",
                        "approval",
                        "Current permissions are unavailable",
                    )
                })?;
            let project = self
                .config
                .lock_execution_tools(&capture.source.owner.project_id)
                .await
                .map_err(|_| {
                    failure(
                        "PERMISSION",
                        "approval",
                        "Current project permissions are unavailable",
                    )
                })?;
            let scope = captured_scope(capture)?;
            let git = self.app.state::<crate::git::GitState>();
            let task = scope["taskId"].as_str().map(|id| (id, git.inner()));
            let current_scope =
                crate::agsdl_host_capture::execution_scope(&workspace, &source, task)?;
            if ["root", "rootIdentity", "taskId", "taskTarget"]
                .iter()
                .any(|key| current_scope[*key] != scope[*key])
            {
                return Err(failure(
                    "CAPTURE_CHANGED",
                    "approval",
                    "Current project scope differs from the native command scope",
                ));
            }
            let current_permissions = crate::agsdl_host_tools::permissions(
                "Implement",
                source.project.user_read_only || source.project.is_read_only,
                &project.tools,
            )?;
            verify_argentic_ceiling(capture, payload, ceiling.permissions())?;
            let decision = argentic_decision(
                payload,
                &scope,
                ceiling.permissions(),
                &project.agsdl_host_permissions,
                &current_permissions,
            )?;
            let allowed = match &decision {
                Some(decision) => decision.allowed,
                None => {
                    policy_allows(ceiling.permissions(), &current_permissions, &scope, payload)?
                }
            };
            Ok(action_lease(allowed, (source, ceiling, project), decision))
        })
    }
}

/// The admitted archive run is the source owner. Its folder is independent
/// of the legacy project registry and must still match the captured identity.
pub(crate) struct ArchiveActionPolicy030 {
    pub pool: sqlx::SqlitePool,
    pub config: crate::config::ConfigManager,
}

impl ActionPolicySource for ArchiveActionPolicy030 {
    fn lock_current<'a>(
        &'a self,
        capture: &'a StartCapture030,
        payload: &'a Value,
    ) -> PolicyFuture<'a, ActionPolicyLease> {
        Box::pin(async move {
            let (allowed, guards, decision) = self.lock_decision(capture, payload).await?;
            Ok(action_lease(allowed, guards, decision))
        })
    }
}

impl ArchiveActionPolicy030 {
    pub(crate) async fn lock_decision(
        &self,
        capture: &StartCapture030,
        payload: &Value,
    ) -> Result<(bool, impl Send + Sync + 'static, Option<ArgenticDecision>)> {
        use crate::architect_launch::{current_run_folder, start::scope_for, BRANCH, PROJECT_ID};
        let owner = &capture.source.owner;
        if owner.project_id != PROJECT_ID || owner.branch != BRANCH {
            return Err(failure(
                "CORRELATION",
                "approval",
                "Archive source owner changed",
            ));
        }
        let scope = captured_scope(capture)?;
        let folder = current_run_folder(&self.pool, capture, &scope).await?;
        let ceiling = self
            .config
            .lock_agsdl_host_permissions()
            .await
            .map_err(|_| {
                failure(
                    "PERMISSION",
                    "approval",
                    "Current permissions are unavailable",
                )
            })?;
        let project = self
            .config
            .lock_execution_tools(PROJECT_ID)
            .await
            .map_err(|_| failure("PERMISSION", "approval", "Current tools are unavailable"))?;
        if scope_for(&folder, owner)?["rootIdentity"] != scope["rootIdentity"] {
            return Err(failure(
                "CAPTURE_CHANGED",
                "approval",
                "Archive workspace identity changed",
            ));
        }
        if let Some((server, tool)) = mcp_request(payload)? {
            if scope["sourceOwner"] != serde_json::to_value(owner)?
                || scope["projectId"] != PROJECT_ID
            {
                return Err(failure(
                    "CAPTURE_CHANGED",
                    "approval",
                    "Archive MCP owner differs from capture",
                ));
            }
            let document: Value = serde_json::from_str(&capture.authored_source)?;
            let declared = document["mcpServers"]
                .get(server)
                .is_some_and(Value::is_object);
            let allowed = declared
                && crate::architect_launch::mcp::current_tool_allowed(
                    &folder,
                    ceiling.permissions(),
                    &project.agsdl_host_permissions,
                    server,
                    tool,
                )?;
            return Ok((allowed, (ceiling, project), None));
        }
        let current = crate::agsdl_host_tools::permissions("Implement", false, &project.tools)?;
        verify_argentic_ceiling(capture, payload, ceiling.permissions())?;
        if let Some(decision) = argentic_decision(
            payload,
            &scope,
            ceiling.permissions(),
            &project.agsdl_host_permissions,
            &current,
        )? {
            return Ok((decision.allowed, (ceiling, project), Some(decision)));
        }
        let path = write_target(payload)?;
        let in_scope = path != folder
            && path.starts_with(&folder)
            && path.is_file()
            && path.canonicalize().is_ok_and(|actual| actual == path);
        let allowed = in_scope && policy_allows(ceiling.permissions(), &current, &scope, payload)?;
        Ok((allowed, (ceiling, project), None))
    }
}

pub(crate) struct ArgenticDecision {
    allowed: bool,
    project: crate::agsdl_permissions::NormalizedPolicy,
    read_only: bool,
}

fn action_lease(
    allowed: bool,
    guard: impl Send + Sync + 'static,
    decision: Option<ArgenticDecision>,
) -> ActionPolicyLease {
    let lease = ActionPolicyLease::new(allowed, guard);
    match decision {
        Some(decision) => lease.with_argentic_policy(decision.project, decision.read_only),
        None => lease,
    }
}

fn argentic_decision(
    payload: &Value,
    scope: &Value,
    ceiling: &crate::agsdl_permissions::RequestedPermissions,
    project: &crate::agsdl_permissions::RequestedPermissions,
    tools: &Value,
) -> Result<Option<ArgenticDecision>> {
    use crate::agsdl_permissions::*;
    use argentic_harness::tools::ApprovalSource;
    let native = &payload["nativeRequest"];
    if native["method"] != "argentic/tool/requestApproval" {
        return Ok(None);
    }
    let requests: Vec<ActionRequest> = serde_json::from_value(native["params"]["actions"].clone())?;
    let proofs = payload
        .get("approvalProofs")
        .cloned()
        .map(serde_json::from_value::<Vec<Option<ApprovalSource>>>)
        .transpose()?;
    let root = scope["root"]
        .as_str()
        .ok_or_else(|| failure("CORRELATION", "approval", "Native root is absent"))?;
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .ok_or_else(|| failure("PERMISSION", "approval", "Native home is absent"))?;
    let normalize = |policy: &RequestedPermissions| {
        normalize_requested(
            policy.clone(),
            PathContext {
                workspace: root.into(),
                home: home.clone(),
            },
        )
        .map_err(|_| {
            failure(
                "PERMISSION",
                "approval",
                "Approved policy cannot be normalized",
            )
        })
    };
    let ceiling = normalize(ceiling)?;
    let project = normalize(project)?;
    let person_required =
        [ceiling.reviewer(), project.reviewer()].contains(&Some(Reviewer::Person));
    let read_only = crate::core::tool_policy::agsdl_native_read_only(tools);
    let tool = native["params"]["tool"].as_str().unwrap_or_default();
    let tool_enabled = !matches!(
        tool,
        "read" | "list" | "glob" | "grep" | "write" | "edit" | "apply_patch"
    ) || tools["allowedToolIds"]
        .as_array()
        .is_some_and(|ids| ids.iter().any(|id| id == tool));
    let allowed = tool_enabled
        && !requests.is_empty()
        && proofs
            .as_ref()
            .is_none_or(|proofs| proofs.len() == requests.len())
        && !(payload["reviewer"] == "model" && person_required)
        && requests.iter().enumerate().all(|(index, request)| {
            let action = request.action();
            matches!(
                action,
                Action::Read | Action::Write | Action::Shell | Action::Network | Action::Delegate
            ) && (!read_only || action != Action::Write)
                && [&ceiling, &project].iter().all(|policy| {
                    evaluate_requested(policy, request).is_ok_and(|effect| match &proofs {
                        Some(proofs) => {
                            let approved_by = proofs[index];
                            (approved_by != Some(ApprovalSource::Model) || !person_required)
                                && match effect {
                                    Effect::Allow => true,
                                    Effect::Ask => approved_by.is_some(),
                                    Effect::Deny => false,
                                }
                        }
                        None => effect != Effect::Deny,
                    })
                })
        });
    Ok(Some(ArgenticDecision {
        allowed,
        // The executor applies the captured host ceiling itself. Add the live
        // project layer for file paths discovered after the initial check.
        project,
        read_only,
    }))
}

fn verify_argentic_ceiling(
    capture: &StartCapture030,
    payload: &Value,
    current: &crate::agsdl_permissions::RequestedPermissions,
) -> Result<()> {
    if payload["nativeRequest"]["method"] == "argentic/tool/requestApproval"
        && captured_argentic_ceiling(capture)?.as_ref() != Some(&serde_json::to_value(current)?)
    {
        return Err(failure(
            "CAPTURE_CHANGED",
            "policy",
            "The Argentic host ceiling changed since launch",
        ));
    }
    Ok(())
}

pub(crate) fn captured_argentic_ceiling(capture: &StartCapture030) -> Result<Option<Value>> {
    let private: Value = serde_json::from_str(&capture.private_capture_json)?;
    Ok(private
        .get("argenticHostCeiling")
        .filter(|value| !value.is_null())
        .cloned())
}

fn captured_scope(capture: &StartCapture030) -> Result<Value> {
    let private: Value = serde_json::from_str(&capture.private_capture_json)?;
    Ok(serde_json::from_str(
        private["callScopeJson"]
            .as_str()
            .ok_or_else(|| failure("CORRELATION", "approval", "Native scope is absent"))?,
    )?)
}

fn write_target(payload: &Value) -> Result<&Path> {
    payload
        .pointer("/nativeRequest/params/additionalPermissions/fileSystem/write/0")
        .and_then(Value::as_str)
        .map(Path::new)
        .ok_or_else(|| failure("CORRELATION", "approval", "Native file scope is absent"))
}

fn policy_allows(
    ceiling: &crate::agsdl_permissions::RequestedPermissions,
    tools: &Value,
    scope: &Value,
    payload: &Value,
) -> Result<bool> {
    use crate::agsdl_permissions::*;
    let root = scope["root"]
        .as_str()
        .ok_or_else(|| failure("CORRELATION", "approval", "Native root is absent"))?;
    let policy = normalize_requested(
        ceiling.clone(),
        PathContext {
            workspace: root.into(),
            home: std::env::var_os("HOME")
                .map(PathBuf::from)
                .ok_or_else(|| failure("PERMISSION", "approval", "Native home is absent"))?,
        },
    )
    .map_err(|_| failure("PERMISSION", "approval", "Current permissions are invalid"))?;
    let path = write_target(payload)?.to_string_lossy().into_owned();
    Ok(!crate::core::tool_policy::agsdl_native_read_only(tools)
        && evaluate_requested(&policy, &ActionRequest::Write { path })
            .is_ok_and(|effect| effect != Effect::Deny)
        && evaluate_requested(
            &policy,
            &ActionRequest::Shell {
                command: payload["nativeRequest"]["params"]["command"]
                    .as_str()
                    .unwrap_or("")
                    .into(),
            },
        )
        .is_ok_and(|effect| effect == Effect::Allow))
}

fn mcp_request(payload: &Value) -> Result<Option<(&str, &str)>> {
    let request = &payload["nativeRequest"];
    if request["method"] != "mcp/tool/requestApproval" {
        return Ok(None);
    }
    let params = &request["params"];
    let invalid = || failure("CORRELATION", "approval", "Native MCP tool scope is absent");
    let server = params["server"].as_str().ok_or_else(invalid)?;
    let tool = params["tool"].as_str().ok_or_else(invalid)?;
    if !params["arguments"].is_object() {
        return Err(invalid());
    }
    Ok(Some((server, tool)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agsdl_permissions::{evaluate_requested, ActionRequest, Effect};
    use serde_json::json;

    #[test]
    fn argentic_dispatch_applies_project_asks_and_live_tool_switches() {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path().canonicalize().unwrap();
        let read = ActionRequest::Read {
            path: root.join("fixture.txt").to_string_lossy().into(),
        };
        let scope = json!({"root": root});
        let ceiling = serde_json::from_value(json!("workspace")).unwrap();
        let project = serde_json::from_value(json!({
            "preset": "workspace",
            "reviewer": "person",
            "rules": [{"action": "read", "effect": "ask"}]
        }))
        .unwrap();
        let mut payload = json!({"nativeRequest":{
            "method":"argentic/tool/requestApproval",
            "params":{"actions":[read],"tool":"read"}
        }});
        let tools = json!({"mode":"Implement","allowedToolIds":["read"]});
        let decide = |payload: &Value, tools: &Value| {
            argentic_decision(payload, &scope, &ceiling, &project, tools)
                .unwrap()
                .unwrap()
        };
        let needs_approval = decide(&payload, &tools);
        assert!(needs_approval.allowed);
        assert_eq!(
            evaluate_requested(&needs_approval.project, &read).unwrap(),
            Effect::Ask
        );
        payload["approvalProofs"] = json!([null]);
        assert!(!decide(&payload, &tools).allowed);
        payload["approvalProofs"] =
            serde_json::to_value([argentic_harness::tools::ApprovalSource::Person]).unwrap();
        assert!(decide(&payload, &tools).allowed);
        assert!(!decide(&payload, &json!({"mode":"Implement","allowedToolIds":[]})).allowed);
    }
}
