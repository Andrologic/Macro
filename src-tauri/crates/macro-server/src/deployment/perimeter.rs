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
//! - **Local network.** The model of one agent, at one declared address. Neither
//!   agents nor scripts can reach the network themselves.
//!
//! Three other kinds of scripts stay refused. This revision of Argentic does not
//! confine the steps with a `command` on Linux. The shared engine of Macro does not
//! qualify a `completionCheck`, and nothing qualified the local MCP servers here.
use super::{AgentCapability, ModelUse, Qualified};
use crate::connect::{canonical::sha256_hex, identity::Usage};
use argentic_harness::{policy::subcommands, tools::linux_mcp};
use macro_engine::requirements::AgentRequirement;
use serde_json::{json, Value};
use std::collections::BTreeSet;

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
        }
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

/// Text that shows as itself: ASCII, letters and digits. This refuses more than it
/// must, such as typographic quotes, rather than list every invisible character.
fn is_visible(c: char) -> bool {
    // Letters for Unicode, but drawn as nothing.
    let filler = ['\u{115f}', '\u{1160}', '\u{3164}', '\u{ffa0}'].contains(&c);
    c.is_ascii_graphic() || " \n\t".contains(c) || (c.is_alphanumeric() && !filler)
}

/// `subject_sha256` of a script: the digest of its text in UTF-8.
fn script_sha256(script: &str) -> String {
    sha256_hex(script.as_bytes())
}

/// Scripts that a personal plan approved, found again in the version. `None` if the
/// plan and the document do not agree, or if an approval is missing.
pub(super) fn approved_scripts(plan: &Value, document: &Value) -> Option<BTreeSet<String>> {
    let mut scripts = BTreeSet::new();
    for permission in approved(plan, AgentCapability::CustomScripts) {
        let permission = permission?;
        let agent = permission["component"].as_str()?.strip_prefix("agents/")?;
        let rules = document["agents"][agent]["permissions"]["rules"].as_array()?;
        let script = rules
            .iter()
            .filter(|rule| rule["action"] == "shell" && rule["effect"] == "allow")
            .filter_map(|rule| rule["match"].as_str())
            .find(|script| permission["subject_sha256"] == script_sha256(script))?;
        if !is_exact(script) {
            return None;
        }
        scripts.insert(script.to_owned());
    }
    Some(scripts)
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
            local_network: true,
            confined: if starts { || true } else { || false },
        }
    }
}

#[cfg(test)]
mod tests;
