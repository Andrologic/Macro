//! What the plan in force lets one run do, and the ceiling that the engine applies.
//!
//! In Argentic a denial always wins over an allowed exception. The ceiling therefore
//! starts from the preset that denies everything but the reads of the run folder,
//! and only adds exact permissions. Nothing here opens another folder, the network
//! or a delegation.
use super::{
    perimeter::{approved_commands, approved_scripts, approved_servers},
    private_files::FolderAccess,
};
use argentic_runtime::permissions::{
    Action, ActionRequest, Effect, PermissionObject, PermissionRule, Preset, RequestedPermissions,
    Reviewer,
};
use macro_engine::requirements::SourceRequirements;
use serde_json::Value;
use std::collections::BTreeSet;

/// Every path below the folder of the run. Written this way, Argentic still asks
/// for sensitive names such as `.env`.
const FOLDER: &str = "**";

#[derive(Debug, Clone)]
pub(super) struct Granted {
    files: FolderAccess,
    scripts: BTreeSet<String>,
    /// Immutable owner approvals for this run, separate from agent permissions.
    pub commands: std::sync::Arc<Vec<String>>,
    /// Tools of the packaged MCP servers. Nothing can revoke them during the run.
    local_tools: Vec<PermissionRule>,
}

impl Granted {
    /// `None` if the plan holds an access that is not exactly known, or a script or a
    /// local server that is not in the version or not approved.
    pub fn read(plan: &Value, document: &Value, needs: &SourceRequirements) -> Option<Self> {
        Some(Self {
            files: FolderAccess::approved(plan)?,
            commands: approved_commands(plan, needs)?.into(),
            scripts: approved_scripts(plan, document)?,
            local_tools: approved_servers(plan, needs)?,
        })
    }

    /// Ceiling of the host for the whole run, with the remote MCP `tools` that remain
    /// usable. Argentic intersects it with the permissions of each agent.
    pub fn ceiling(&self, mut tools: Vec<PermissionRule>) -> RequestedPermissions {
        tools.extend(self.local_tools.iter().cloned());
        // Makes Argentic wait for a person when a tool asks: without a reviewer it
        // hides such a tool, and a model never decides.
        let reviewer = (!tools.is_empty()).then_some(Reviewer::Person);
        let mut rules = Vec::new();
        if self.files == FolderAccess::Write {
            rules.push(allow(Action::Write, FOLDER));
        }
        let scripts = self.scripts.iter();
        rules.extend(scripts.map(|script| allow(Action::Shell, script)));
        rules.extend(tools);
        if rules.is_empty() {
            return RequestedPermissions::Preset(Preset::ReadOnly);
        }
        RequestedPermissions::Object(PermissionObject {
            preset: Some(Preset::ReadOnly),
            rules,
            reviewer,
            ..Default::default()
        })
    }

    /// Whether every file of the run stays read-only.
    pub fn read_only(&self) -> bool {
        self.files == FolderAccess::Read
    }

    /// Kinds of action that may be allowed. The ceiling then decides.
    pub fn covers(&self, request: &ActionRequest) -> bool {
        match request {
            ActionRequest::Read { .. } => true,
            ActionRequest::Write { .. } => !self.read_only(),
            ActionRequest::Shell { command } => self.scripts.contains(command),
            _ => false,
        }
    }
}

fn allow(action: Action, pattern: &str) -> PermissionRule {
    PermissionRule {
        action,
        pattern: Some(pattern.into()),
        effect: Effect::Allow,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use argentic_runtime::permissions::{evaluate_requested, normalize_requested, PathContext};

    #[test]
    fn the_ceiling_stops_at_the_folder_of_the_run() {
        let root = tempfile::tempdir().unwrap();
        let [folder, other] = ["run-a", "run-b"].map(|name| root.path().join(name));
        for path in [&folder, &other] {
            std::fs::create_dir(path).unwrap();
        }
        std::os::unix::fs::symlink(&other, folder.join("link")).unwrap();
        let path = |path: std::path::PathBuf| path.to_str().unwrap().to_owned();
        for files in [FolderAccess::Read, FolderAccess::Write] {
            let granted = Granted {
                files,
                commands: Default::default(),
                scripts: BTreeSet::new(),
                local_tools: Vec::new(),
            };
            let context = PathContext {
                workspace: folder.clone(),
                home: folder.clone(),
            };
            let policy = normalize_requested(
                granted.ceiling(vec![allow(Action::Mcp, "reports/list")]),
                context,
            )
            .unwrap();
            let effect = |request| evaluate_requested(&policy, &request).unwrap();
            let own = path(folder.join("results/report.md"));
            assert_eq!(
                effect(ActionRequest::Read { path: own.clone() }),
                Effect::Allow
            );
            let written = effect(ActionRequest::Write { path: own });
            assert_eq!(written == Effect::Allow, files == FolderAccess::Write);
            for outside in [
                path(other.join("report.md")),
                path(folder.join("../run-b/report.md")),
                path(folder.join("link/report.md")),
                "/etc/passwd".into(),
            ] {
                for request in [
                    ActionRequest::Read {
                        path: outside.clone(),
                    },
                    ActionRequest::Write { path: outside },
                ] {
                    assert_eq!(effect(request), Effect::Deny);
                }
            }
            for request in [
                ActionRequest::Shell {
                    command: "true".into(),
                },
                ActionRequest::Network {
                    host: "example.test".into(),
                },
                ActionRequest::Mcp {
                    server: "reports".into(),
                    tool: Some("read".into()),
                },
                ActionRequest::Delegate {},
            ] {
                assert!(!granted.covers(&request));
                assert_eq!(effect(request), Effect::Deny);
            }
        }
    }

    #[test]
    fn an_exact_tool_is_allowed_beside_the_writes() {
        let root = tempfile::tempdir().unwrap();
        let context = PathContext {
            workspace: root.path().to_owned(),
            home: root.path().to_owned(),
        };
        let granted = Granted {
            files: FolderAccess::Write,
            commands: Default::default(),
            scripts: BTreeSet::new(),
            local_tools: Vec::new(),
        };
        let ceiling = granted.ceiling(vec![allow(Action::Mcp, "reports/read")]);
        let policy = normalize_requested(ceiling, context).unwrap();
        let effect = |tool: &str| {
            let (server, tool) = ("reports".into(), Some(tool.into()));
            evaluate_requested(&policy, &ActionRequest::Mcp { server, tool }).unwrap()
        };
        assert_eq!(effect("read"), Effect::Allow);
        assert_eq!(effect("delete"), Effect::Deny);
    }
}
