//! First personal subset that a host can qualify without guessing anything.
//!
//! It covers unattended AgSDL 0.5.0 flows whose reachable agents use Argentic,
//! name a model of the host and only read the private folder of the run. Scripts,
//! tools, connections, approvals and external content are refused, because no
//! server service supplies them yet. The plan still needs the capabilities that
//! the host qualified, so an inspection never grants one.
use super::{read_version, OpenedVersion, VALIDATION};
use crate::{
    connect::{identity::Usage, Check},
    deployment::{
        AgentCapability, Blocker, Inspection, ModelUse, PermissionUse, Provider, ReceivedVersion,
        Requirements, VersionInspector,
    },
};
use macro_engine::{
    reachable,
    requirements::{
        AgentRequirement, McpTransport, ReferenceKind, RequestedPermissions, SourceRequirements,
        Usage as SourceUsage,
    },
    settings::WorkingFolderMode,
};
use serde_json::Value;
use std::{collections::BTreeMap, sync::Arc};

/// Argentic validates this edition against a closed schema when it opens the
/// archive. Another edition may give the same fields another meaning.
const CONTRACT: &str = "agsdl-0.5.0";
const HARNESS: &str = "argentic";
/// Most models a plan accepts. Each one has two permissions.
const MAX_MODELS: usize = 128;

/// Agent fields that need nothing beyond the model and the permissions checked
/// here. Any other field is refused, including one added by a later edition.
const PLAIN_FIELDS: [&str; 8] = [
    "description",
    "harness",
    "model",
    "instructions",
    "resources",
    "permissions",
    "results",
    "maxCorrections",
];

/// Model of the owner that the host can really call from this space.
#[derive(Debug, Clone)]
pub struct HostModel {
    /// Exact `model.name` of the version, such as `provider/model`.
    pub name: String,
    pub provider_id: String,
    pub model_id: String,
    /// Address without credentials, query or fragment.
    pub destination: String,
    /// Reasoning efforts that this model accepts.
    pub efforts: Vec<String>,
    /// Whether the host found the destination on its own machine or local
    /// network. This subset refuses such a model.
    pub local_network: bool,
}

/// Inspector limited to the models declared by the host. Without any model,
/// it blocks every version, like [`super::ArchiveInspector`].
#[derive(Debug, Clone, Default)]
pub struct HostInspector {
    models: Arc<BTreeMap<String, HostModel>>,
}

impl HostInspector {
    /// Refuse a catalogue that is ambiguous or that no plan could describe.
    pub fn new(models: Vec<HostModel>) -> Check<Self> {
        let mut known = BTreeMap::new();
        for model in models {
            let valid = !model.name.is_empty()
                && identifier(&model.provider_id, 8, 128, "._:-")
                && identifier(&model.model_id, 1, 255, "._:/-")
                && destination(&model.destination, model.local_network);
            if !valid || known.insert(model.name.clone(), model).is_some() {
                return Err(VALIDATION);
            }
        }
        Ok(Self {
            models: Arc::new(known),
        })
    }
}

impl VersionInspector for HostInspector {
    async fn inspect(&self, version: ReceivedVersion<'_>) -> Check<Inspection> {
        let (models, usage) = (self.models.clone(), version.usage);
        read_version(version, move |opened| qualify(&opened, &models, usage)).await
    }
}

/// Needs found so far. One blocker is enough to refuse the plan.
#[derive(Default)]
struct Findings {
    blockers: Vec<Blocker>,
    models: Vec<ModelUse>,
    permissions: Vec<PermissionUse>,
}

impl Findings {
    fn block(
        &mut self,
        code: &'static str,
        capability: Option<AgentCapability>,
        component: Option<&str>,
    ) {
        self.blockers.push(Blocker {
            code,
            component: component.map(str::to_owned),
            capability,
            connection_id: None,
        });
    }

    fn unavailable(&mut self, capability: Option<AgentCapability>, component: Option<&str>) {
        self.block("capability_unavailable", capability, component);
    }
}

fn qualify(
    opened: &OpenedVersion,
    models: &BTreeMap<String, HostModel>,
    usage: Usage,
) -> Check<Inspection> {
    // Exhaustive, so that a need added to the inventory must be handled here.
    let SourceRequirements {
        title: _,
        authored_id: _,
        contract,
        entry_point,
        agents,
        direct_calls: _, // Read with the other steps, which name the component.
        mcp_servers,
        external_references,
        warnings,
    } = &opened.needs;
    let document: Value =
        serde_json::from_str(opened.source.authored_json()).map_err(|_| VALIDATION)?;
    let mut found = Findings::default();

    if usage != Usage::Personal {
        found.block("provider_forbidden", Some(AgentCapability::Models), None);
    }
    if contract != CONTRACT || entry_point.is_none() {
        found.unavailable(None, None);
    }
    if opened.settings.settings().working_folder_mode != WorkingFolderMode::PerExecution {
        // Nobody can choose a folder of the server at launch.
        found.unavailable(Some(AgentCapability::PrivateFiles), None);
    }
    // MCP endpoints are reported below with their server.
    let external = external_references.iter().any(|reference| {
        reference.usage != SourceUsage::DeclaredOnly && reference.kind != ReferenceKind::McpEndpoint
    });
    if external || warnings.iter().any(|warning| warning.launch_blocker) {
        found.block("source_dependency", None, None);
    }
    for (id, server) in mcp_servers {
        if server.usage != SourceUsage::DeclaredOnly {
            let capability = match server.transport {
                McpTransport::Local { .. } => AgentCapability::CustomScripts,
                McpTransport::Remote { .. } => AgentCapability::RemoteMcp,
            };
            found.unavailable(Some(capability), Some(&format!("mcpServers/{id}")));
        }
    }
    check_steps(&document["flow"], "flow", &mut found);
    for name in reachable(&document).1 {
        let scope = format!("compositions/{name}");
        check_steps(&document["compositions"][name], &scope, &mut found);
    }
    for (id, agent) in agents {
        if agent.usage != SourceUsage::DeclaredOnly {
            check_agent(id, agent, &document["agents"][id], models, &mut found);
        }
    }

    if found.models.len() > MAX_MODELS {
        found.block("limit_reached", Some(AgentCapability::Models), None);
    }
    if found.models.is_empty() && found.blockers.is_empty() {
        found.block("model_unavailable", Some(AgentCapability::Models), None);
    }
    if !found.blockers.is_empty() {
        return Ok(Inspection::Blocked(found.blockers));
    }
    Ok(Inspection::Ready(Requirements {
        compilation_source_sha256: opened.source.source_sha256(),
        models: found.models,
        connections: Vec::new(),
        permissions: found.permissions,
    }))
}

/// Only steps that stay inside the engine are accepted.
fn check_steps(scope: &Value, name: &str, found: &mut Findings) {
    for (id, step) in scope["steps"].as_object().into_iter().flatten() {
        let capability = match step["type"].as_str() {
            Some("agent" | "compose" | "join") => continue,
            Some("call") if step.get("command").is_some() => Some(AgentCapability::CustomScripts),
            Some("call") => Some(AgentCapability::RemoteMcp),
            // An approval needs a person, whom the server cannot reach yet.
            _ => None,
        };
        found.unavailable(capability, Some(&format!("{name}/steps/{id}")));
    }
}

fn check_agent(
    id: &str,
    agent: &AgentRequirement,
    authored: &Value,
    models: &BTreeMap<String, HostModel>,
    found: &mut Findings,
) {
    let component = format!("agents/{id}");
    let at = Some(component.as_str());
    if agent.harness != HARNESS {
        found.unavailable(None, at);
    }
    for (field, value) in authored.as_object().into_iter().flatten() {
        let unused = *value == Value::Bool(false) || value.as_array().is_some_and(Vec::is_empty);
        if unused || PLAIN_FIELDS.contains(&field.as_str()) {
            continue;
        }
        match field.as_str() {
            "skills" => found.block("source_dependency", None, at),
            "mcpServers" => found.unavailable(Some(AgentCapability::RemoteMcp), at),
            "completionCheck" => found.unavailable(Some(AgentCapability::CustomScripts), at),
            _ => found.unavailable(None, at),
        }
    }
    check_permissions(&agent.permissions, at, found);

    let requested = agent.model.as_ref();
    let model = requested
        .and_then(|model| model.name.as_ref())
        .and_then(|name| models.get(name))
        .filter(|model| {
            requested
                .and_then(|requested| requested.effort.as_ref())
                .is_none_or(|effort| model.efforts.contains(effort))
        });
    // An unnamed model is refused too: the host must not choose for the author.
    let Some(model) = model else {
        found.block("model_unavailable", Some(AgentCapability::Models), at);
        return;
    };
    if model.local_network {
        found.unavailable(Some(AgentCapability::LocalNetwork), at);
    }
    found.models.push(ModelUse {
        component: component.clone(),
        provider: Provider::OwnerProvider,
        provider_id: model.provider_id.clone(),
        model_id: model.model_id.clone(),
        destination: model.destination.clone(),
    });
    let mut allow = |capability, access, destination| {
        found.permissions.push(PermissionUse {
            component: component.clone(),
            capability,
            access,
            destination,
            subject_sha256: None,
        });
    };
    allow(
        AgentCapability::Models,
        "call",
        Some(model.destination.clone()),
    );
    allow(AgentCapability::PrivateFiles, "read", None);
}

/// The plan can only describe the `read-only` preset: Argentic then allows reads
/// in the folder of the run and denies every other action.
fn check_permissions(
    permissions: &RequestedPermissions,
    component: Option<&str>,
    found: &mut Findings,
) {
    let RequestedPermissions {
        preset,
        directories,
        outside,
        reviewer,
        rules,
    } = permissions;
    match preset.as_deref() {
        Some("read-only") => {}
        // Both presets allow the shell.
        Some("workspace" | "full") => {
            found.unavailable(Some(AgentCapability::CustomScripts), component);
        }
        _ => found.unavailable(None, component),
    }
    if !directories.is_empty() || outside.as_deref().is_some_and(|outside| outside != "deny") {
        found.unavailable(Some(AgentCapability::PrivateFiles), component);
    }
    if !rules.is_empty() || reviewer.is_some() {
        found.unavailable(None, component);
    }
}

fn identifier(value: &str, min: usize, max: usize, symbols: &str) -> bool {
    (min..=max).contains(&value.len())
        && value.starts_with(|c: char| c.is_ascii_alphanumeric())
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || symbols.contains(c))
}

/// Address accepted by a plan. The host classifies it, but an address that is
/// visibly local or in clear text can never pass for a public one.
fn destination(value: &str, local_network: bool) -> bool {
    let secure = value.strip_prefix("https://");
    let Some(rest) = secure.or_else(|| value.strip_prefix("http://")) else {
        return false;
    };
    let authority = rest.split('/').next().unwrap_or_default();
    if value.len() > 2048
        || authority.is_empty()
        || rest.contains(|c: char| c.is_whitespace() || c.is_control() || "@?#\\".contains(c))
    {
        return false;
    }
    local_network || (secure.is_some() && public_name(authority))
}

/// A complete DNS name with an optional port, never an IP literal.
fn public_name(authority: &str) -> bool {
    let (host, port) = authority.split_once(':').unwrap_or((authority, "443"));
    let labels: Vec<_> = host.split('.').collect();
    let last = labels.last().copied().unwrap_or_default();
    let reserved = ["local", "localhost", "internal", "lan"];
    port.parse::<u16>().is_ok_and(|port| port != 0)
        && labels.len() > 1
        && labels.iter().all(|label| {
            !label.is_empty()
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        && last.starts_with(|c: char| c.is_ascii_alphabetic())
        && !reserved.iter().any(|name| last.eq_ignore_ascii_case(name))
        && !host.to_ascii_lowercase().ends_with(".home.arpa")
}

#[cfg(test)]
mod tests;
