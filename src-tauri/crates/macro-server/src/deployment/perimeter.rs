//! Custom scripts and local network of a personal publication.
//!
//! The host first qualifies each capability for its machine. The version then
//! names exactly what it needs, the plan gives each need its own approval, and a
//! confirmation without all of them is refused. A run only gets what the plan in
//! force approved. Another publication needs new approvals, and a guest never
//! gets any.
//!
//! - **Script.** One literal Bash command of an Argentic agent, which runs in the
//!   sandbox of Argentic: a read-only copy of the run folder and no network.
//! - **Completion check.** One of these scripts, which Argentic also runs by itself
//!   on the answers of the agent. It has its own approval.
//! - **Local MCP server.** One packaged server of an agent, with its exact command and
//!   files, in the sandbox of Argentic: no network, no secret, and writes that end
//!   with the session. An agent can only call the tools that it names.
//! - **Local network.** The model of one agent, at one declared address. Neither
//!   agents nor scripts can reach the network themselves.
//!
//! Direct command steps have separate exact grants. They never become shell rules.
use super::{AgentCapability, ModelUse, Qualified};
use crate::{
    connect::{canonical::sha256_hex, identity::Usage},
    connections::mcp::is_name,
};
use argentic_harness::{policy::subcommands, tools::linux_mcp};
use argentic_runtime::permissions::{Action, Effect, PermissionRule};
use macro_engine::{
    requirements::{AgentRequirement, McpServer, SourceRequirements, Usage as SourceUsage},
    review::is_visible,
};
use serde_json::{json, Value};
use std::collections::BTreeSet;

/// Component of a server in a plan, before its name in the version.
const SERVERS: &str = "mcpServers/";
/// End of the component of a completion check, after its agent. Names hold no `/`.
pub(super) const CHECK: &str = "/completionCheck";
/// Scripts of one agent. Each one asks the user for an approval.
const MAX_SCRIPTS: usize = 16;
/// Far below the limit of the parser of Argentic.
const MAX_SCRIPT_BYTES: usize = 16 * 1024;

/// What the host lets a personal version ask for. Nothing by default.
#[derive(Debug, Clone, Copy)]
pub struct Perimeter {
    scripts: bool,
    local_network: bool,
    /// Whether the sandbox starts from this very process.
    confined: fn() -> bool,
    #[cfg(test)]
    command_probe: Option<bool>,
}

impl Default for Perimeter {
    fn default() -> Self {
        Self::of(&Qualified::new())
    }
}

impl Perimeter {
    /// Use the capabilities that the host qualified, never a value of a request.
    pub fn of(qualified: &Qualified) -> Self {
        Self {
            scripts: qualified.contains(&AgentCapability::CustomScripts),
            local_network: qualified.contains(&AgentCapability::LocalNetwork),
            confined,
            #[cfg(test)]
            command_probe: None,
        }
    }

    /// The agent sandbox probe cannot attest to the direct call transport.
    pub(super) async fn commands_confined(&self) -> bool {
        #[cfg(test)]
        if let Some(result) = self.command_probe {
            return result;
        }
        #[cfg(any(target_arch = "aarch64", target_arch = "x86_64"))]
        return argentic_runtime::api::qualify_linux_command().await.is_ok();
        #[cfg(not(any(target_arch = "aarch64", target_arch = "x86_64")))]
        false
    }

    /// No shell pattern matching for a direct step. The entire visible line is approved.
    pub(super) fn command(&self, script: &str) -> Option<String> {
        (self.scripts && visible_command(script)).then(|| script_sha256(script))
    }

    /// Digests of the scripts of an agent, or `None` without any or if one of them
    /// cannot be described exactly or confined. The other rules are not read here. Blocking, because it tries the sandbox.
    pub(super) fn scripts(&self, agent: &AgentRequirement) -> Option<BTreeSet<String>> {
        let requested = &agent.permissions;
        // An explicit refusal of outside reads also covers the system programs.
        if !self.scripts
            || requested.preset.as_deref() != Some("read-only")
            || requested.outside.is_some()
        {
            return None;
        }
        let mut scripts = BTreeSet::new();
        let rules = requested.rules.iter();
        for rule in rules.filter(|rule| rule.action == "shell") {
            let script = rule.pattern.as_deref()?;
            if rule.effect != "allow" || !is_exact(script) {
                return None;
            }
            scripts.insert(script);
        }
        if scripts.is_empty() || scripts.len() > MAX_SCRIPTS || !(self.confined)() {
            return None;
        }
        Some(scripts.into_iter().map(script_sha256).collect())
    }

    /// Digest of the completion check of an agent, or `None` unless it is exactly one
    /// of its `scripts`. Argentic runs no check that the agent itself may not run.
    pub(super) fn check(agent: &AgentRequirement, scripts: &BTreeSet<String>) -> Option<String> {
        let check = script_sha256(agent.completion_check.as_deref()?);
        scripts.contains(&check).then_some(check)
    }

    /// Digest of the text that shows a whole local MCP server, or `None` if it cannot be
    /// shown, needs a secret or cannot be confined. Blocking, like [`Self::scripts`].
    pub(super) fn local_server(&self, server: &McpServer) -> Option<String> {
        let review = server.review.as_deref()?;
        (self.scripts && server.required_secrets.is_empty() && (self.confined)())
            .then(|| script_sha256(review))
    }

    /// Whether Argentic can only send the key and the messages of the run to this
    /// local address. In clear text, that holds for the machine itself.
    pub(super) fn local_model(&self, destination: &str) -> bool {
        let Ok(url) = reqwest::Url::parse(destination) else {
            return false;
        };
        let host = url.host_str().unwrap_or_default();
        let address = host.trim_start_matches('[').trim_end_matches(']');
        let loopback = host == "localhost"
            || address
                .parse::<std::net::IpAddr>()
                .is_ok_and(|address| address.is_loopback());
        self.local_network && (url.scheme() == "https" || (url.scheme() == "http" && loopback))
    }
}

/// Bubblewrap, seccomp and Landlock all start here. The probe for local MCP
/// servers is the only one of Argentic that requires Landlock.
fn confined() -> bool {
    linux_mcp::preflight().is_ok()
}

/// A rule is a pattern whose `*` cannot be escaped. Argentic also evaluates each
/// command of a list alone, so only a single command keeps the approved meaning.
/// The user reads this text before the approval: nothing in it may be invisible or
/// change the order of what is shown.
fn is_exact(script: &str) -> bool {
    script.len() <= MAX_SCRIPT_BYTES
        && !script.contains('*')
        && script.chars().all(is_visible)
        && subcommands(script).is_ok_and(|commands| commands == [script])
}

/// `subject_sha256` of a script: the digest of its text in UTF-8.
fn script_sha256(script: &str) -> String {
    sha256_hex(script.as_bytes())
}

fn visible_command(script: &str) -> bool {
    !script.trim().is_empty()
        && script.len() <= MAX_SCRIPT_BYTES
        && script.chars().all(|c| is_visible(c) && !c.is_control())
}

pub(super) fn command_component(component: &str) -> bool {
    component.starts_with("flow/steps/") || component.starts_with("compositions/")
}

/// Recover only approved step texts from the same assembled version.
pub(super) fn approved_commands(plan: &Value, needs: &SourceRequirements) -> Option<Vec<String>> {
    use macro_engine::requirements::CallTarget;
    let mut expected = std::collections::BTreeMap::new();
    for call in &needs.direct_calls {
        if let (SourceUsage::Reachable, CallTarget::Shell { command }) = (call.usage, &call.target)
        {
            expected.insert(call.component.as_str(), command);
        }
    }
    let mut commands = Vec::new();
    for permission in approved(plan, AgentCapability::CustomScripts) {
        let permission = permission?;
        let component = permission["component"].as_str()?;
        if !command_component(component) {
            continue;
        }
        let command = expected.remove(component)?;
        if !visible_command(command) || permission["subject_sha256"] != script_sha256(command) {
            return None;
        }
        commands.push(command.clone());
    }
    expected.is_empty().then_some(commands)
}

/// Scripts that a personal plan approved, found again in the version. `None` if the
/// plan and the document do not agree, or if an approval is missing.
pub(super) fn approved_scripts(plan: &Value, document: &Value) -> Option<BTreeSet<String>> {
    let mut scripts = BTreeSet::new();
    for permission in approved(plan, AgentCapability::CustomScripts) {
        let permission = permission?;
        let component = permission["component"].as_str()?;
        if component.starts_with(SERVERS) || command_component(component) {
            continue; // Separate grants, never agent shell rules.
        }
        let agent = component.strip_prefix("agents/")?;
        let (agent, check) = match agent.strip_suffix(CHECK) {
            Some(agent) => (agent, true),
            None => (agent, false),
        };
        let rules = document["agents"][agent]["permissions"]["rules"].as_array()?;
        let script = rules
            .iter()
            .filter(|rule| rule["action"] == "shell" && rule["effect"] == "allow")
            .filter_map(|rule| rule["match"].as_str())
            .find(|script| permission["subject_sha256"] == script_sha256(script))?;
        let authored = &document["agents"][agent]["completionCheck"]["command"];
        if !is_exact(script) || (check && authored != script) {
            return None;
        }
        scripts.insert(script.to_owned());
    }
    Some(scripts)
}

/// Tools of the local MCP servers that a personal plan approved, as the agents of the
/// version name them. `None` if a server is not exactly the approved one.
pub(super) fn approved_servers(
    plan: &Value,
    needs: &SourceRequirements,
) -> Option<Vec<PermissionRule>> {
    let mut tools = BTreeSet::new();
    for permission in approved(plan, AgentCapability::CustomScripts) {
        let permission = permission?;
        let Some(id) = permission["component"].as_str()?.strip_prefix(SERVERS) else {
            continue;
        };
        let review = needs.mcp_servers.get(id)?.review.as_deref()?;
        if permission["subject_sha256"] != script_sha256(review) {
            return None;
        }
        let agents = needs.agents.values();
        for agent in agents.filter(|agent| agent.usage != SourceUsage::DeclaredOnly) {
            if agent.mcp_servers.iter().any(|server| server == id) {
                tools.extend(local_tools(agent, id));
            }
        }
    }
    let rule = |pattern| PermissionRule {
        action: Action::Mcp,
        pattern: Some(pattern),
        effect: Effect::Allow,
    };
    Some(tools.into_iter().map(rule).collect())
}

/// Exact `server/tool` rules of an agent. The inspection refuses any other form.
fn local_tools<'a>(
    agent: &'a AgentRequirement,
    server: &'a str,
) -> impl Iterator<Item = String> + 'a {
    let rules = agent.permissions.rules.iter();
    rules
        .filter(|rule| rule.action == "mcp" && ["allow", "ask"].contains(&rule.effect.as_str()))
        .filter_map(|rule| rule.pattern.as_deref())
        .filter(move |pattern| {
            pattern
                .split_once('/')
                .is_some_and(|(named, tool)| named == server && is_name(tool))
        })
        .map(str::to_owned)
}

/// Whether the plan approved the local address of this model.
pub(super) fn local_model_approved(plan: &Value, model: &ModelUse) -> bool {
    approved(plan, AgentCapability::LocalNetwork)
        .flatten()
        .any(|permission| {
            permission["component"] == *model.component
                && permission["destination"] == *model.destination
        })
}

/// Permissions of a personal plan for this capability. `None` stands for one
/// that has no approval.
fn approved(
    plan: &Value,
    capability: AgentCapability,
) -> impl Iterator<Item = Option<&Value>> + '_ {
    let personal = plan["usage"] == json!(Usage::Personal);
    let permissions = plan["permissions"].as_array().into_iter().flatten();
    permissions
        .filter(move |permission| permission["capability"] == json!(capability))
        .map(move |permission| {
            (personal && permission["approval_id"].is_string()).then_some(permission)
        })
}

#[cfg(test)]
impl Perimeter {
    /// Everything qualified, on a machine whose sandbox does or does not start.
    pub(super) fn with_sandbox(starts: bool) -> Self {
        Self {
            scripts: true,
            command_probe: Some(starts),
            local_network: true,
            confined: if starts { || true } else { || false },
        }
    }
}

#[cfg(test)]
mod tests;
