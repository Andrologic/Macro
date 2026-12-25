//! Steps that call a remote MCP tool themselves, without any agent.
//!
//! Argentic admits such a call only if the ceiling captured at the start and the
//! current ones all name its exact `server/tool`. The ceiling of a run already does,
//! for each tool recorded here, over a folder that stays as the plan shows it. So a
//! step needs no preset, and gives nothing to the agents: their own permissions stay
//! the limit, and a writer that would gain the tool is refused with the other ones.
use super::{is_name, AgentCapability, Findings, PermissionUse};
use serde_json::Value;

/// Record the tool of one `call` step. As for an agent, the owner must have declared
/// that it only reads. Argentic calls a packaged server for a step only under the whole
/// preset `workspace`, which no run gets.
pub(super) fn check_call(step: &Value, at: &str, found: &mut Findings) {
    let (remote, component) = (Some(AgentCapability::RemoteMcp), Some(at));
    let call = &step["mcp"];
    let known = call.as_object().is_some_and(|call| {
        call.iter().all(|(field, value)| match field.as_str() {
            "server" | "tool" => true,
            // No device could answer this private request.
            "requestSecret" => *value == Value::Bool(false),
            _ => false,
        })
    });
    let named = call["server"].as_str().zip(call["tool"].as_str());
    let Some((server, tool)) = named.filter(|(_, tool)| known && is_name(tool)) else {
        found.unavailable(remote, component);
        return;
    };
    let Some(used) = found.mcp.get_mut(server) else {
        // Its own blocker, if any, says what the server lacks.
        let server = format!("mcpServers/{server}");
        let mut blockers = found.blockers.iter();
        if !blockers.any(|blocker| blocker.component.as_ref() == Some(&server)) {
            found.unavailable(remote, component);
        }
        return;
    };
    if !used.server.read_tools.iter().any(|known| known == tool) {
        found.block("capability_forbidden", remote, component);
        return;
    }
    used.tools.insert(tool.to_owned());
    let destination = Some(used.server.destination.clone());
    found.permissions.push(PermissionUse {
        component: at.to_owned(),
        capability: AgentCapability::RemoteMcp,
        access: "call",
        destination,
        subject_sha256: None,
    });
}
