//! First personal subset that a host can qualify without guessing anything.
//!
//! It covers AgSDL 0.5.0 flows whose reachable agents use Argentic,
//! use a model of the host and only work in the private folder of the run. An agent
//! that names no model gets the default of the space, if there is one. An agent
//! may also use the exact tools that the owner declared to only read, on a remote
//! MCP server of the space. Exact scripts, packaged MCP servers and local models need
//! a [`Perimeter`] of the host. An agent may read the skills packaged with the version, which grant it
//! nothing. A step may read a declared remote tool or run an approved command.
//! Only a binary approval at entry can be answered from the inventory alone.
//! Inspection grants no rights.
use super::{read_version, OpenedVersion, VALIDATION};
use crate::{
    connect::{identity::Usage, Check},
    connections::{
        destination::destination,
        mcp::{is_name, McpCatalog, McpServer, McpUse},
    },
    deployment::{
        perimeter::{command_component, CHECK},
        private_files::FolderAccess,
        AgentCapability, Blocker, Inspection, ModelUse, Perimeter, PermissionUse, Provider,
        ReceivedVersion, Requirements, VersionInspector,
    },
};
use macro_engine::{
    reachable,
    requirements::{
        AgentRequirement, CallTarget, McpTransport, ReferenceKind, RequestedPermissions,
        SourceRequirements, Usage as SourceUsage,
    },
    settings::WorkingFolderMode,
};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};

mod calls;
mod skills;

/// Argentic validates this edition against a closed schema when it opens the
/// archive. Another edition may give the same fields another meaning.
const CONTRACT: &str = "agsdl-0.5.0";
const HARNESS: &str = "argentic";
/// Most models, connections and permissions a plan accepts.
const MAX_MODELS: usize = 128;
const MAX_CONNECTIONS: usize = 64;
const MAX_PERMISSIONS: usize = 256;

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
    /// network. Such a model needs a [`Perimeter`] that covers it.
    pub local_network: bool,
}

/// Only reachable agents need a model. A command-only flow still needs
/// the exact permissions granted to this host.
#[derive(Debug, Clone, Default)]
pub struct HostInspector {
    models: Arc<BTreeMap<String, HostModel>>,
    default_model: Option<String>,
    entry_reviews: bool,
    /// `None` when the host offers no MCP server to this space.
    mcp: Option<Arc<McpCatalog>>,
    perimeter: Perimeter,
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
            mcp: None,
            perimeter: Perimeter::default(),
        })
    }

    /// Let the versions of the owner ask for these scripts and local models. The
    /// plan still needs an approval for each one.
    pub fn with_perimeter(mut self, perimeter: Perimeter) -> Self {
        self.perimeter = perimeter;
        self
    }

    /// Only a host that can present the whole decision and recover the
    /// receipt of an answer may accept an entry approval, or a tool that asks.
    pub fn with_entry_reviews(mut self, enabled: bool) -> Self {
        self.entry_reviews = enabled;
        self
    }

    /// Let the agents use the servers that the owner declared in this space.
    pub fn with_mcp_servers(mut self, servers: McpCatalog) -> Self {
        self.mcp = Some(Arc::new(servers));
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
    fn matches_default(&self, name: &str) -> Check<bool> {
        Ok(self.default_model().is_some_and(|model| model.name == name))
    }

    async fn inspect(&self, version: ReceivedVersion<'_>) -> Check<Inspection> {
        let (mut host, usage) = (self.clone(), version.usage);
        if usage != Usage::Personal {
            host.perimeter = Perimeter::default();
        }
        let chosen = Chosen {
            origin: McpServer::origin_of(version.source),
            connections: version.configuration["connections"].clone(),
        };
        let result = read_version(version, move |opened| {
            qualify(&opened, &host, usage, &chosen)
        })
        .await?;
        if let Inspection::Ready(needs) = &result {
            let command = needs.permissions.iter().find(|p| {
                p.capability == AgentCapability::CustomScripts && command_component(&p.component)
            });
            if let Some(command) = command {
                if self.perimeter.commands_confined().await {
                    return Ok(result);
                }
                let mut found = Findings::default();
                found.unavailable(
                    Some(AgentCapability::CustomScripts),
                    Some(&command.component),
                );
                return Ok(Inspection::Blocked(found.blockers));
            }
        }
        Ok(result)
    }
}

/// What the author of the publication said about its connections.
struct Chosen {
    origin: Option<String>,
    connections: Value,
}

impl Chosen {
    fn connections(&self, component: &str) -> BTreeSet<&str> {
        let all = self.connections.as_array().into_iter().flatten();
        all.filter(|item| item["component"] == component)
            .filter_map(|item| item["connection_id"].as_str())
            .collect()
    }
}

/// Needs found so far. One blocker is enough to refuse the plan.
#[derive(Default)]
struct Findings {
    invited: bool,
    blockers: Vec<Blocker>,
    models: Vec<ModelUse>,
    default_model: Option<String>,
    permissions: Vec<PermissionUse>,
    /// Servers of the space that the agents and the steps may use, by name in the version.
    mcp: BTreeMap<String, McpUse>,
    /// Tools that the agents name on the packaged servers of the version.
    local: BTreeMap<String, BTreeSet<String>>,
    /// Tools that each agent with the preset `workspace` names on a server.
    writers: Vec<(String, String, BTreeSet<String>)>,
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
        let forbidden = self.invited && capability.is_some_and(AgentCapability::needs_approval);
        let code = if forbidden {
            "capability_forbidden"
        } else {
            "capability_unavailable"
        };
        self.block(code, capability, component);
    }
}

fn qualify(
    opened: &OpenedVersion,
    host: &HostInspector,
    usage: Usage,
    chosen: &Chosen,
) -> Check<Inspection> {
    // Exhaustive, so that a need added to the inventory must be handled here.
    let SourceRequirements {
        title: _,
        authored_id: _,
        contract,
        entry_point,
        agents,
        direct_calls,
        mcp_servers,
        external_references,
        warnings,
    } = &opened.needs;
    let document: Value =
        serde_json::from_str(opened.source.authored_json()).map_err(|_| VALIDATION)?;
    let mut found = Findings {
        invited: usage == Usage::Invited,
        ..Findings::default()
    };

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
        if server.usage == SourceUsage::DeclaredOnly {
            continue;
        }
        let component = format!("mcpServers/{id}");
        let at = Some(component.as_str());
        let remote = Some(AgentCapability::RemoteMcp);
        let (url, servers) = match (&server.transport, &host.mcp) {
            (McpTransport::Local { .. }, _) => {
                match host.perimeter.local_server(server).filter(|_| is_name(id)) {
                    Some(review) => {
                        found.local.insert(id.clone(), BTreeSet::new());
                        found.permissions.push(PermissionUse {
                            component,
                            capability: AgentCapability::CustomScripts,
                            access: "execute",
                            destination: None,
                            subject_sha256: Some(review),
                        });
                    }
                    None => found.unavailable(Some(AgentCapability::CustomScripts), at),
                }
                continue;
            }
            (McpTransport::Remote { url }, Some(servers)) if is_name(id) => (url, servers),
            (McpTransport::Remote { .. }, _) => {
                found.unavailable(remote, at);
                continue;
            }
        };
        let resolved = servers.resolve(
            chosen.origin.as_deref(),
            id,
            url,
            &server.required_secrets,
            &chosen.connections(&component),
        );
        match resolved {
            Ok(server) if server.is_callable() => {
                let used = McpUse {
                    server: server.clone(),
                    tools: BTreeSet::new(),
                };
                found.mcp.insert(id.clone(), used);
            }
            Ok(_) => found.unavailable(remote, at),
            Err(code) => found.block(code, remote, at),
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
            check_agent(id, agent, opened, &document, host, &mut found);
        }
    }

    // A read-only command mount can coexist with exact MCP tools, but not
    // with writes or agent shell rules (including completion checks).
    let compatible = !found.permissions.iter().any(|p| {
        p.access == "write"
            || (p.capability == AgentCapability::CustomScripts
                && p.component.starts_with("agents/"))
    });
    for call in direct_calls
        .iter()
        .filter(|call| call.usage == SourceUsage::Reachable)
    {
        let CallTarget::Shell { command } = &call.target else {
            continue;
        };
        match host.perimeter.command(command) {
            Some(digest) if compatible => found.permissions.push(PermissionUse {
                component: call.component.clone(),
                capability: AgentCapability::CustomScripts,
                access: "execute",
                destination: None,
                subject_sha256: Some(digest),
            }),
            _ => found.unavailable(Some(AgentCapability::CustomScripts), Some(&call.component)),
        }
    }

    // The ceiling is shared by the run, and the preset of a writer allows any tool of
    // its servers. Refuse it the tools that only another agent names.
    for (at, server, named) in std::mem::take(&mut found.writers) {
        let used = found.mcp.get(&server).map(|used| &used.tools);
        let used = used.or_else(|| found.local.get(&server));
        if used.is_some_and(|tools| !tools.is_subset(&named)) {
            found.unavailable(Some(AgentCapability::RemoteMcp), Some(&at));
        }
    }

    if found.models.is_empty() {
        // With no agent to declare the private working folder, the flow
        // itself must request its read-only mount. Never infer a grant at launch.
        found.permissions.push(PermissionUse {
            component: "flow".into(),
            capability: AgentCapability::PrivateFiles,
            access: "read",
            destination: None,
            subject_sha256: None,
        });
    }
    if found.models.len() > MAX_MODELS {
        found.block("limit_reached", Some(AgentCapability::Models), None);
    } else if found.mcp.len() > MAX_CONNECTIONS {
        found.block("limit_reached", Some(AgentCapability::RemoteMcp), None);
    } else if found.permissions.len() > MAX_PERMISSIONS {
        found.block("limit_reached", None, None);
    }
    if found.models.is_empty() && found.blockers.is_empty() {
        // Absence of a resolved model alone is not evidence that a flow can
        // run unattended. Only positively identified calls qualify.
        let unknown = direct_calls
            .iter()
            .any(|call| call.usage == SourceUsage::Unknown)
            || mcp_servers
                .values()
                .any(|server| server.usage == SourceUsage::Unknown)
            || external_references
                .iter()
                .any(|item| item.usage == SourceUsage::Unknown);
        let has_call = direct_calls
            .iter()
            .any(|call| call.usage == SourceUsage::Reachable);
        if unknown
            || !has_call
            || agents
                .values()
                .any(|a| a.usage != SourceUsage::DeclaredOnly)
        {
            found.block("model_unavailable", Some(AgentCapability::Models), None);
        }
    }
    if !found.blockers.is_empty() {
        return Ok(Inspection::Blocked(found.blockers));
    }
    Ok(Inspection::Ready(Requirements {
        compilation_source_sha256: opened.source.source_sha256(),
        models: found.models,
        default_model: found.default_model,
        connections: found
            .mcp
            .iter()
            .map(|(id, used)| used.connection(format!("mcpServers/{id}")))
            .collect(),
        permissions: found.permissions,
        mcp: found.mcp.into_values().collect(),
    }))
}

/// Command permissions are checked separately from the assembled call inventory.
fn check_steps(scope: &Value, name: &str, review: Option<&str>, found: &mut Findings) {
    for (id, step) in scope["steps"].as_object().into_iter().flatten() {
        let capability = match step["type"].as_str() {
            Some("agent" | "compose" | "join") => continue,
            Some("call") if step["command"].is_string() => continue,
            Some("call") => {
                calls::check_call(step, &format!("{name}/steps/{id}"), found);
                continue;
            }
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
    opened: &OpenedVersion,
    document: &Value,
    host: &HostInspector,
    found: &mut Findings,
) {
    let authored = &document["agents"][id];
    let component = format!("agents/{id}");
    let at = Some(component.as_str());
    if agent.harness != HARNESS {
        found.unavailable(None, at);
    }
    let scripts = host.perimeter.scripts(agent);
    let check = scripts
        .as_ref()
        .and_then(|scripts| Perimeter::check(agent, scripts));
    let local = |server| found.local.contains_key(server);
    let calls_tools = !agent.mcp_servers.is_empty()
        && (host.mcp.is_some() || agent.mcp_servers.iter().all(local));
    for (field, value) in authored.as_object().into_iter().flatten() {
        let unused = *value == Value::Bool(false) || value.as_array().is_some_and(Vec::is_empty);
        if unused || PLAIN_FIELDS.contains(&field.as_str()) {
            continue;
        }
        match field.as_str() {
            // Reported once more with its address when it is outside the archive.
            "skills" if skills::are_packaged(&opened.source, document, value) => {}
            "skills" => found.block("source_dependency", None, at),
            "mcpServers" if calls_tools => {}
            "mcpServers" => found.unavailable(Some(AgentCapability::RemoteMcp), at),
            "completionCheck" if check.is_some() => {}
            "completionCheck" => found.unavailable(Some(AgentCapability::CustomScripts), at),
            _ => found.unavailable(None, at),
        }
    }
    let files = FolderAccess::requested(&agent.permissions);
    check_permissions(&agent.permissions, files, at, found);
    let destinations = if calls_tools {
        check_tools(agent, host, files, &component, found)
    } else {
        BTreeSet::new()
    };
    // Each rule is either understood here or refused.
    for rule in &agent.permissions.rules {
        let shell = rule.action == "shell";
        let known = (calls_tools && rule.action == "mcp")
            || (shell && scripts.is_some())
            || files.is_some_and(|files| files.denies(rule));
        if !known {
            found.unavailable(shell.then_some(AgentCapability::CustomScripts), at);
        }
    }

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
    if model.local_network && !host.perimeter.local_model(&model.destination) {
        found.unavailable(Some(AgentCapability::LocalNetwork), at);
    }
    found.models.push(ModelUse {
        component: component.clone(),
        provider: Provider::OwnerProvider,
        provider_id: model.provider_id.clone(),
        model_id: model.model_id.clone(),
        destination: model.destination.clone(),
    });
    let mut allow = |capability, access, destination, subject_sha256| {
        found.permissions.push(PermissionUse {
            component: component.clone(),
            capability,
            access,
            destination,
            subject_sha256,
        });
    };
    allow(
        AgentCapability::Models,
        "call",
        Some(model.destination.clone()),
        None,
    );
    for access in files.map_or(&[][..], FolderAccess::uses) {
        allow(AgentCapability::PrivateFiles, access, None, None);
    }
    for destination in destinations {
        allow(AgentCapability::RemoteMcp, "call", Some(destination), None);
    }
    if model.local_network {
        let destination = Some(model.destination.clone());
        allow(AgentCapability::LocalNetwork, "call", destination, None);
    }
    for script in scripts.into_iter().flatten() {
        let script = Some(script);
        allow(AgentCapability::CustomScripts, "execute", None, script);
    }
    if check.is_some() {
        found.permissions.push(PermissionUse {
            component: format!("{component}{CHECK}"),
            capability: AgentCapability::CustomScripts,
            access: "execute",
            destination: None,
            subject_sha256: check,
        });
    }
}

/// Record the tools that an agent names on its servers and return the addresses
/// it may call. Each rule must name one tool. On a remote server, the owner must have
/// declared that it only reads: a pattern, or a tool that could write, is refused even
/// if it asks. A packaged server has no effect outside its sandbox.
fn check_tools(
    agent: &AgentRequirement,
    host: &HostInspector,
    files: Option<FolderAccess>,
    at: &str,
    found: &mut Findings,
) -> BTreeSet<String> {
    let (remote, component) = (Some(AgentCapability::RemoteMcp), Some(at));
    let mut called = BTreeMap::<&str, BTreeSet<String>>::new();
    let rules = agent.permissions.rules.iter();
    for rule in rules.filter(|rule| rule.action == "mcp") {
        let named = rule
            .pattern
            .as_deref()
            .and_then(|text| text.split_once('/'));
        let Some((server, tool)) = named.filter(|(server, tool)| {
            agent.mcp_servers.iter().any(|known| known == server) && is_name(tool)
        }) else {
            found.unavailable(remote, component);
            continue;
        };
        let tools = called.entry(server).or_default();
        tools.insert(tool.to_owned());
        // Its server is already reported when nothing resolves it.
        if let Some(used) = found.mcp.get(server) {
            if !used.server.read_tools.iter().any(|known| known == tool) {
                found.block("capability_forbidden", remote, component);
                continue;
            }
        } else if !found.local.contains_key(server) {
            continue;
        }
        let can_run = match rule.effect.as_str() {
            "allow" => true,
            // Title that Argentic gives to the request, which must be readable.
            "ask" => {
                host.entry_reviews
                    && crate::deployment::inventory::visible_title(&format!(
                        "Allow MCP tool {server}/{tool}?"
                    ))
            }
            _ => false,
        };
        let used = found.mcp.get_mut(server).map(|used| &mut used.tools);
        let used = used.or_else(|| found.local.get_mut(server));
        if let Some(tools) = used.filter(|_| can_run) {
            tools.insert(tool.to_owned());
        } else {
            found.unavailable(remote, component);
        }
    }
    if agent
        .mcp_servers
        .iter()
        .any(|server| !called.contains_key(server.as_str()))
    {
        found.unavailable(remote, component);
    }
    let used = called.keys().filter_map(|server| found.mcp.get(*server));
    let destinations = used.map(|used| used.server.destination.clone()).collect();
    if files == Some(FolderAccess::Write) {
        let named = called.into_iter();
        let named = named.map(|(server, tools)| (at.to_owned(), server.to_owned(), tools));
        found.writers.extend(named);
    }
    destinations
}

/// Name what the plan cannot describe in the preset, the folders and the reviewer.
/// Always adds a blocker when [`FolderAccess`] refused them.
fn check_permissions(
    permissions: &RequestedPermissions,
    files: Option<FolderAccess>,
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
        _ if files.is_some() => {}
        Some("read-only") => {}
        // Both presets allow the shell, unless the version denies it.
        Some("workspace" | "full") => {
            found.unavailable(Some(AgentCapability::CustomScripts), component);
        }
        _ => found.unavailable(None, component),
    }
    if !directories.is_empty() || outside.as_deref().is_some_and(|outside| outside != "deny") {
        found.unavailable(Some(AgentCapability::PrivateFiles), component);
    }
    let asks = rules.iter().any(|rule| rule.effect == "ask");
    if reviewer
        .as_deref()
        .is_some_and(|reviewer| !asks || reviewer != "person")
    {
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
