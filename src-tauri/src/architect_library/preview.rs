use super::{project, project::PROJECT_FORMAT, Result};
use argentic_runtime::source::OpenedSource;
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

pub(crate) use macro_engine::reachable;
use macro_engine::requirements::{self, InspectError};
pub use macro_engine::requirements::{
    AgentRequirement, CallTarget, DirectCall, ExternalReference, Location, McpServer, McpTransport,
    ModelRequirement, PermissionRule, PreviewWarning, ReferenceKind, RequestedPermissions, Usage,
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
    pub title: Option<String>,
    pub authored_id: String,
    pub contract: String,
    pub package_format: &'static str,
    pub project_format: &'static str,
    /// Archive bytes, or the ordered paths, executable flags and bytes of a project.
    pub staged_sha256: String,
    pub history_will_be_removed: bool,
    pub entry_point: Option<String>,
    pub agents: BTreeMap<String, AgentRequirement>,
    pub direct_calls: Vec<DirectCall>,
    pub mcp_servers: BTreeMap<String, McpServer>,
    pub files: Vec<PackagedFile>,
    pub external_references: Vec<ExternalReference>,
    pub warnings: Vec<PreviewWarning>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackagedFile {
    pub path: String,
    pub size: u64,
    pub executable: bool,
}

/// What the flow does not reach, read the way the launch preview reads it: the agents a system
/// declares, and which of them no step of the flow (or of a composition it calls) hands work to.
/// A system without a flow reaches none. Argentic reports a step that cannot be reached, but not
/// an agent that no step uses: this is the same reading as `Usage`, so both views agree.
pub(crate) struct FlowReach {
    pub declared: Vec<String>,
    pub unreached: Vec<String>,
}

pub(crate) fn flow_reach(source: &OpenedSource) -> Result<FlowReach> {
    let doc: Value = serde_json::from_str(source.authored_json())?;
    let (reached, _) = reachable(&doc);
    let declared: Vec<String> = doc["agents"]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(id, _)| id.clone())
        .collect();
    let unreached = declared
        .iter()
        .filter(|id| !reached.contains(id.as_str()))
        .cloned()
        .collect();
    Ok(FlowReach {
        declared,
        unreached,
    })
}

pub(crate) fn inspect(
    source: &OpenedSource,
    package_format: &'static str,
    staged_sha256: String,
    history_will_be_removed: bool,
) -> Result<ImportPreview> {
    let requirements = requirements::inspect(source).map_err(|error| match error {
        InspectError::Json(error) => super::Error::from(error),
        InspectError::Validation(error) => super::Error::from(error),
    })?;
    Ok(ImportPreview {
        title: requirements.title,
        authored_id: requirements.authored_id,
        contract: requirements.contract,
        package_format,
        project_format: source.project_format().unwrap_or(PROJECT_FORMAT),
        staged_sha256,
        history_will_be_removed,
        entry_point: requirements.entry_point,
        agents: requirements.agents,
        direct_calls: requirements.direct_calls,
        mcp_servers: requirements.mcp_servers,
        files: project::members(source)?
            .map(|member| PackagedFile {
                path: member.path.into(),
                size: member.bytes.len() as u64,
                executable: member.executable,
            })
            .collect(),
        external_references: requirements.external_references,
        warnings: requirements.warnings,
    })
}
