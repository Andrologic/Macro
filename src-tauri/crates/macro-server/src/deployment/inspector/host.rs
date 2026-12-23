//! First personal subset that a host can qualify without guessing anything.
//!
//! It covers AgSDL 0.5.0 flows whose reachable agents use Argentic,
//! use a model of the host and only read the private folder of the run. An agent
//! that names no model gets the default of the space, if there is one. Scripts,
//! tools, connections and external content are refused. Only a binary approval
//! at entry can be answered from the inventory alone. Inspection grants no rights.
use super::{read_version, OpenedVersion, VALIDATION};
use crate::{
    connect::{identity::Usage, Check},
    connections::destination::destination,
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
    default_model: Option<String>,
    entry_reviews: bool,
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
            default_model: None,
            entry_reviews: false,
        })
    }

    /// Only a host that can present the whole decision and recover the
    /// receipt of an answer may accept an entry approval.
    pub fn with_entry_reviews(mut self, enabled: bool) -> Self {
        self.entry_reviews = enabled;
        self
    }

    /// Give the default chosen by the owner to the agents that name no model. A
    /// name outside the catalogue resolves nothing: those agents stay blocked.
    pub fn with_default_model(mut self, name: Option<&str>) -> Self {
        self.default_model = name.map(str::to_owned);
        self
    }

    /// Default that a plan can show. The contract has no field for a variant, so
    /// the user could not see which one they approve.
    fn default_model(&self) -> Option<&HostModel> {
        let name = self.default_model.as_deref()?;
        self.models.get(name).filter(|_| !name.contains('#'))
    }
}

impl VersionInspector for HostInspector {
    async fn inspect(&self, version: ReceivedVersion<'_>) -> Check<Inspection> {
        let (host, usage) = (self.clone(), version.usage);
        read_version(version, move |opened| qualify(&opened, &host, usage)).await
    }
}

/// Needs found so far. One blocker is enough to refuse the plan.
#[derive(Default)]
struct Findings {
    blockers: Vec<Blocker>,
    models: Vec<ModelUse>,
    default_model: Option<String>,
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

fn qualify(opened: &OpenedVersion, host: &HostInspector, usage: Usage) -> Check<Inspection> {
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
    let settings = opened.settings.settings();
    let flow = &document["flow"];
    let review = entry_point.as_deref().filter(|_| {
        host.entry_reviews
            && flow.get("input").is_none()
            && !settings.requires_start_message(true)
            && settings.launch_fields.is_none()
    });
    check_steps(flow, "flow", review, &mut found);
    for name in reachable(&document).1 {
        let scope = format!("compositions/{name}");
        check_steps(&document["compositions"][name], &scope, None, &mut found);
    }
    for (id, agent) in agents {
        if agent.usage != SourceUsage::DeclaredOnly {
            check_agent(id, agent, &document["agents"][id], host, &mut found);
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
        default_model: found.default_model,
        connections: Vec::new(),
        permissions: found.permissions,
    }))
}

/// Only steps that stay inside the engine are accepted.
fn check_steps(scope: &Value, name: &str, review: Option<&str>, found: &mut Findings) {
    for (id, step) in scope["steps"].as_object().into_iter().flatten() {
        let capability = match step["type"].as_str() {
            Some("agent" | "compose" | "join") => continue,
            Some("call") if step.get("command").is_some() => Some(AgentCapability::CustomScripts),
            Some("call") => Some(AgentCapability::RemoteMcp),
            Some("approval") if review == Some(id.as_str()) && binary_review(step) => continue,
            _ => None,
        };
        found.unavailable(capability, Some(&format!("{name}/steps/{id}")));
    }
}

/// Only the title reaches the device. Refusal must end the branch.
fn binary_review(step: &Value) -> bool {
    step.get("description").is_none()
        && step["title"]
            .as_str()
            .is_some_and(crate::deployment::inventory::visible_title)
        && step["next"].as_object().is_some_and(|routes| {
            routes.len() == 2
                && routes.contains_key("yes")
                && routes
                    .get("no")
                    .and_then(Value::as_array)
                    .is_some_and(Vec::is_empty)
        })
}

fn check_agent(
    id: &str,
    agent: &AgentRequirement,
    authored: &Value,
    host: &HostInspector,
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
    let named = requested.and_then(|model| model.name.as_ref());
    // A named model that is unavailable never falls back to the default.
    let model = named
        .map_or_else(|| host.default_model(), |name| host.models.get(name))
        .filter(|model| {
            requested
                .and_then(|requested| requested.effort.as_ref())
                .is_none_or(|effort| model.efforts.contains(effort))
        });
    let Some(model) = model else {
        found.block("model_unavailable", Some(AgentCapability::Models), at);
        return;
    };
    if named.is_none() {
        found.default_model = Some(model.name.clone());
    }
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

#[cfg(test)]
mod tests;
