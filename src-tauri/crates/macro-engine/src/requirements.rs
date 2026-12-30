//! Static requirements of an opened AgSDL project or archive.
//!
//! This inventory grants no access. Hosts must resolve unknown uses, permissions,
//! providers and bindings before admission, or refuse the launch.

use crate::{reachable, review};
use argentic_runtime::{persistence::dto::EngineFailure, source::OpenedSource};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

/// Inspection failures may include source details. Hosts should redact diagnostics
/// before reporting a refusal across a trust boundary.
#[derive(Debug, thiserror::Error)]
pub enum InspectError {
    /// The assembled document or its validation report was unreadable.
    #[error("Invalid inspection JSON")]
    Json(#[from] serde_json::Error),
    /// Validation failed at the original project location.
    #[error("Invalid AgSDL document")]
    Validation(#[from] EngineFailure),
}

/// Static use relative to the flow. Reachable work may still be conditional.
#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub enum Usage {
    /// No use from the flow.
    DeclaredOnly,
    /// Possible use, including a service available to an agent. Requires host review.
    Unknown,
    /// Referenced from the flow or a composition it invokes.
    Reachable,
}

/// Agent configuration before host resolution.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRequirement {
    /// Static use relative to the flow.
    pub usage: Usage,
    /// Requested harness.
    pub harness: String,
    /// Optional harness version constraint.
    pub harness_version: Option<String>,
    /// Requested model settings.
    pub model: Option<ModelRequirement>,
    /// Requested access before host policy.
    pub permissions: RequestedPermissions,
    /// Services available to this agent.
    pub mcp_servers: Vec<String>,
    /// Completion command, if configured.
    pub completion_check: Option<String>,
    /// Distinct choices accepted from the completion command.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub completion_check_choices: Vec<String>,
    /// Failure limit as decimal text, including the contract default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completion_check_max_failures: Option<String>,
}

/// Authored model selection.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRequirement {
    /// Model identifier.
    pub name: Option<String>,
    /// Reasoning effort.
    pub effort: Option<String>,
}

/// Permission declarations without host defaults or grants.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestedPermissions {
    /// Named permission preset.
    pub preset: Option<String>,
    /// Directory access by authored path.
    pub directories: BTreeMap<String, String>,
    /// Access outside configured directories.
    pub outside: Option<String>,
    /// Requested approval reviewer.
    pub reviewer: Option<String>,
    /// Action rules in authored order.
    pub rules: Vec<PermissionRule>,
}

/// One requested action rule.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRule {
    /// Action name.
    pub action: String,
    /// Optional match expression.
    #[serde(rename = "match")]
    pub pattern: Option<String>,
    /// Requested effect.
    pub effect: String,
}

/// Origin in the packaged project.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Location {
    /// Project-relative path.
    pub file: String,
    /// JSON pointer within the file.
    pub pointer: String,
}

/// A call step independent of agent tooling.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectCall {
    /// Step in the assembled document, independent of the source file layout.
    pub component: String,
    /// Declaration site.
    pub location: Location,
    /// Static use relative to the flow.
    pub usage: Usage,
    /// Requested operation.
    pub target: CallTarget,
}

/// Operation requested by a call step.
#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum CallTarget {
    /// Shell command.
    Shell {
        /// Authored command.
        command: String,
    },
    /// Direct tool invocation.
    Mcp {
        /// Service identifier.
        server: String,
        /// Tool name.
        tool: String,
    },
}

/// Declared MCP service and associated project manifest entries.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServer {
    /// Static use relative to the flow.
    pub usage: Usage,
    /// How the service would be reached.
    pub transport: McpTransport,
    /// Files packaged for the service.
    pub packaged_files: Vec<String>,
    /// Required secret names only.
    pub required_secrets: Vec<String>,
    /// Text of [`review::local_server`] for a local service that a person can read
    /// whole. `None` for a remote service.
    pub review: Option<String>,
}

/// Authored service transport.
#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum McpTransport {
    /// Child process.
    Local {
        /// Program and arguments.
        command: Vec<String>,
    },
    /// Remote service.
    Remote {
        /// Endpoint URL.
        url: String,
    },
}

/// Purpose of an external URI.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ReferenceKind {
    /// Message content.
    Content,
    /// Agent skill.
    Skill,
    /// Remote MCP service.
    McpEndpoint,
}

/// External dependency, recorded without fetching it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalReference {
    /// Authored URI.
    pub uri: String,
    /// Purpose of this reference.
    pub kind: ReferenceKind,
    /// Static use relative to the flow.
    pub usage: Usage,
    /// Declaration site.
    pub location: Location,
}

/// Diagnostic attached to a project location.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewWarning {
    /// Stable diagnostic identifier.
    pub code: String,
    /// Explanation for the author.
    pub message: String,
    /// Whether this diagnostic blocks launch.
    pub launch_blocker: bool,
    /// Declaration site.
    pub location: Location,
}

/// Authored requirements, including inactive declarations and unresolved uses.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceRequirements {
    /// Optional project title.
    pub title: Option<String>,
    /// System identifier in the authored document.
    pub authored_id: String,
    /// AgSDL contract version.
    pub contract: String,
    /// Entry step, absent for a system without a flow.
    pub entry_point: Option<String>,
    /// Agents by authored identifier.
    pub agents: BTreeMap<String, AgentRequirement>,
    /// Shell and MCP call steps.
    pub direct_calls: Vec<DirectCall>,
    /// MCP services by authored identifier.
    pub mcp_servers: BTreeMap<String, McpServer>,
    /// External content, skills and service endpoints.
    pub external_references: Vec<ExternalReference>,
    /// Validation and launch diagnostics.
    pub warnings: Vec<PreviewWarning>,
}

/// Read the entry schema only for contracts that support run input.
pub fn run_input_schema(
    source: &OpenedSource,
    contract: &str,
) -> serde_json::Result<Option<Value>> {
    if !argentic_core::supports_run_input(contract) {
        return Ok(None);
    }
    let document: Value = serde_json::from_str(source.authored_json())?;
    Ok(document.pointer("/flow/input").cloned())
}

/// Inspect the assembled source returned by [`crate::inspection::open_version`]
/// or the Desktop importer without running tools or reading additional files.
pub fn inspect(source: &OpenedSource) -> Result<SourceRequirements, InspectError> {
    let doc: Value = serde_json::from_str(source.authored_json())?;
    let (reachable_agents, reachable_compositions) = reachable(&doc);
    let mut refs = References {
        source,
        external: Vec::new(),
        content_uses: BTreeMap::new(),
    };
    let mut direct_calls = Vec::new();
    let mut mcp_uses = BTreeMap::new();
    let mut skill_uses = BTreeMap::new();
    let has_flow = doc.get("flow").is_some();

    let agents = fields(&doc["agents"])
        .map(|(id, agent)| {
            let usage = if reachable_agents.contains(id.as_str()) {
                Usage::Reachable
            } else if has_flow {
                Usage::DeclaredOnly
            } else {
                Usage::Unknown // The host can address agents directly without a flow.
            };
            refs.message(agent, &pointer("/agents", id), "instructions", usage);
            for skill in strings(&agent["skills"]) {
                record_use(&mut skill_uses, skill, usage);
            }
            let mcp_servers = strings(&agent["mcpServers"]);
            for server in &mcp_servers {
                record_use(&mut mcp_uses, server.clone(), usage.min(Usage::Unknown));
            }
            let check = &agent["completionCheck"];
            let completion_check = optional_text(&check["command"]);
            let completion_check_max_failures = completion_check.as_ref().map(|_| {
                check["maxFailures"]
                    .as_number()
                    .map_or_else(|| "3".into(), ToString::to_string)
            });
            let mut completion_check_choices = strings(&check["choices"]);
            completion_check_choices.sort_unstable();
            completion_check_choices.dedup();
            (
                id.clone(),
                AgentRequirement {
                    usage,
                    harness: text(&agent["harness"]),
                    harness_version: optional_text(&agent["harnessVersion"]),
                    model: agent.get("model").map(|model| ModelRequirement {
                        name: optional_text(&model["name"]),
                        effort: optional_text(&model["effort"]),
                    }),
                    permissions: permissions(&agent["permissions"]),
                    mcp_servers,
                    completion_check,
                    completion_check_choices,
                    completion_check_max_failures,
                },
            )
        })
        .collect();

    let scopes = fields(&doc["compositions"]).map(|(name, body)| {
        let usage = if reachable_compositions.contains(name.as_str()) {
            Usage::Reachable
        } else {
            Usage::DeclaredOnly
        };
        (pointer("/compositions", name), body, usage)
    });
    for (base, body, usage) in
        std::iter::once(("/flow".to_owned(), &doc["flow"], Usage::Reachable)).chain(scopes)
    {
        refs.route(&body["onError"], &pointer(&base, "onError"), usage);
        for (id, step) in fields(&body["steps"]) {
            let at = pointer(&pointer(&base, "steps"), id);
            refs.message(step, &at, "prompt", usage);
            refs.route(&step["onError"], &pointer(&at, "onError"), usage);
            let next = &step["next"];
            let next_at = pointer(&at, "next");
            if next.is_object() && next.get("step").is_none() && next.get("output").is_none() {
                for (name, route) in fields(next) {
                    refs.route(route, &pointer(&next_at, name), usage);
                }
            } else {
                refs.route(next, &next_at, usage);
            }

            if step["type"] == "call" {
                let target = if let Some(command) = optional_text(&step["command"]) {
                    CallTarget::Shell { command }
                } else {
                    let server = text(&step["mcp"]["server"]);
                    record_use(&mut mcp_uses, server.clone(), usage);
                    CallTarget::Mcp {
                        server,
                        tool: text(&step["mcp"]["tool"]),
                    }
                };
                direct_calls.push(DirectCall {
                    component: at[1..].to_owned(),
                    location: location(source, &at),
                    usage,
                    target,
                });
            }
        }
    }

    for (id, content) in fields(&doc["content"]) {
        refs.uri(
            content,
            &pointer("/content", id),
            ReferenceKind::Content,
            usage_of(&refs.content_uses, id),
        );
    }
    for (id, skill) in fields(&doc["skills"]) {
        refs.uri(
            skill,
            &pointer("/skills", id),
            ReferenceKind::Skill,
            usage_of(&skill_uses, id),
        );
    }
    let mcp_servers = fields(&doc["mcpServers"])
        .map(|(id, server)| {
            let usage = usage_of(&mcp_uses, id);
            let transport = if let Some(url) = optional_text(&server["url"]) {
                refs.external.push(ExternalReference {
                    uri: url.clone(),
                    kind: ReferenceKind::McpEndpoint,
                    usage,
                    location: location(source, &pointer(&pointer("/mcpServers", id), "url")),
                });
                McpTransport::Remote { url }
            } else {
                McpTransport::Local {
                    command: strings(&server["command"]),
                }
            };
            let declared = |map: Option<&BTreeMap<String, Vec<String>>>| {
                map.and_then(|map| map.get(id)).cloned().unwrap_or_default()
            };
            let packaged_files = declared(source.mcp_files());
            let review = match &transport {
                McpTransport::Local { command } => review_text(source, command, &packaged_files),
                McpTransport::Remote { .. } => None,
            };
            (
                id.clone(),
                McpServer {
                    usage,
                    transport,
                    packaged_files,
                    required_secrets: declared(source.secrets()),
                    review,
                },
            )
        })
        .collect();

    let mut warnings: Vec<_> = refs
        .external
        .iter()
        .filter(|entry| entry.kind == ReferenceKind::Skill)
        .map(|entry| PreviewWarning {
            code: "EXTERNAL_SKILL".into(),
            message: "Replace this external skill with a packaged skill before launch.".into(),
            launch_blocker: true,
            location: entry.location.clone(),
        })
        .collect();
    let report = argentic_core::validate_document_json(source.authored_json().as_bytes(), None)
        .map_err(|error| {
            source.locate_error(argentic_runtime::persistence::failure(
                &error.code,
                &error.pointer,
                &error.message,
            ))
        })?;
    let report: Value = serde_json::from_str(&report)?;
    warnings.extend(
        items(&report["diagnostics"])
            .filter(|diagnostic| diagnostic["severity"] == "warning")
            .map(|diagnostic| PreviewWarning {
                code: text(&diagnostic["code"]),
                message: text(&diagnostic["message"]),
                launch_blocker: false,
                location: location(source, diagnostic["path"].as_str().unwrap_or("")),
            }),
    );

    Ok(SourceRequirements {
        title: optional_text(&doc["title"]),
        authored_id: text(&doc["id"]),
        contract: text(&doc["contract"]),
        entry_point: optional_text(&doc["flow"]["entry"]),
        agents,
        direct_calls,
        mcp_servers,
        external_references: refs.external,
        warnings,
    })
}

fn review_text(source: &OpenedSource, command: &[String], names: &[String]) -> Option<String> {
    let files: BTreeMap<_, _> = source
        .selected_files()?
        .filter(|file| names.iter().any(|name| name == file.path))
        .map(|file| {
            let (bytes, executable) = (file.bytes, file.executable);
            (file.path, review::File { bytes, executable })
        })
        .collect();
    let complete = files.len() == names.len();
    complete.then(|| review::local_server(command, &files))?
}

fn permissions(value: &Value) -> RequestedPermissions {
    RequestedPermissions {
        preset: optional_text(value).or_else(|| optional_text(&value["preset"])),
        directories: fields(&value["directories"])
            .map(|(path, access)| (path.clone(), text(access)))
            .collect(),
        outside: optional_text(&value["outside"]),
        reviewer: optional_text(&value["reviewer"]),
        rules: items(&value["rules"])
            .map(|rule| PermissionRule {
                action: text(&rule["action"]),
                pattern: optional_text(&rule["match"]),
                effect: text(&rule["effect"]),
            })
            .collect(),
    }
}

struct References<'a> {
    source: &'a OpenedSource,
    external: Vec<ExternalReference>,
    content_uses: BTreeMap<String, Usage>,
}

impl References<'_> {
    fn message(&mut self, message: &Value, at: &str, prompt: &str, usage: Usage) {
        for (i, source) in items(&message[prompt]).enumerate() {
            self.content(
                source,
                &pointer(&pointer(at, prompt), &i.to_string()),
                usage,
            );
        }
        for (id, source) in fields(&message["resources"]) {
            self.content(source, &pointer(&pointer(at, "resources"), id), usage);
        }
    }

    fn route(&mut self, route: &Value, at: &str, usage: Usage) {
        if route.is_array() {
            for (i, target) in items(route).enumerate() {
                self.message(
                    &target["message"],
                    &pointer(&pointer(at, &i.to_string()), "message"),
                    "prompt",
                    usage,
                );
            }
        } else {
            self.message(&route["message"], &pointer(at, "message"), "prompt", usage);
        }
    }

    fn content(&mut self, source: &Value, at: &str, usage: Usage) {
        if let Some(name) = optional_text(&source["ref"]) {
            record_use(&mut self.content_uses, name, usage);
        }
        self.uri(source, at, ReferenceKind::Content, usage);
    }

    fn uri(&mut self, value: &Value, at: &str, kind: ReferenceKind, usage: Usage) {
        if let Some(uri) = value["uri"].as_str().filter(|uri| has_uri_scheme(uri)) {
            self.external.push(ExternalReference {
                uri: uri.into(),
                kind,
                usage,
                location: location(self.source, &pointer(at, "uri")),
            });
        }
    }
}

fn has_uri_scheme(uri: &str) -> bool {
    uri.split_once(':').is_some_and(|(scheme, _)| {
        scheme.starts_with(|c: char| c.is_ascii_alphabetic())
            && scheme
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"+-.".contains(&b))
    })
}

fn pointer(base: &str, key: &str) -> String {
    format!("{base}/{}", key.replace('~', "~0").replace('/', "~1"))
}

fn location(source: &OpenedSource, at: &str) -> Location {
    let (file, pointer) = source.component_origin(at).unwrap_or(("agsdl.json", at));
    Location {
        file: file.into(),
        pointer: pointer.into(),
    }
}

fn record_use(uses: &mut BTreeMap<String, Usage>, id: String, usage: Usage) {
    let current = uses.entry(id).or_insert(usage);
    *current = (*current).max(usage);
}

fn usage_of(uses: &BTreeMap<String, Usage>, id: &str) -> Usage {
    uses.get(id).copied().unwrap_or(Usage::DeclaredOnly)
}

fn fields(value: &Value) -> impl Iterator<Item = (&String, &Value)> {
    value.as_object().into_iter().flatten()
}

fn items(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn optional_text(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}

fn text(value: &Value) -> String {
    optional_text(value).unwrap_or_default()
}

fn strings(value: &Value) -> Vec<String> {
    items(value).filter_map(optional_text).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inspection::{open_version, reference_archive};
    use serde_json::json;

    #[test]
    fn published_version_retains_agent_requirements() {
        let source = open_version(&reference_archive()).unwrap();
        let requirements = inspect(&source).unwrap();
        let agent = &requirements.agents["analyst"];
        assert_eq!(agent.usage, Usage::Reachable);
        assert_eq!(agent.harness, "codex");
        assert_eq!(agent.permissions.preset.as_deref(), Some("read-only"));
        assert_eq!(requirements.entry_point.as_deref(), Some("summarize"));
    }

    #[test]
    fn no_flow_keeps_possible_agent_access_and_named_secrets_unresolved() {
        let root = tempfile::tempdir().unwrap();
        let project = json!({
            "projectFormat": "agsdl-project-2",
            "contract": "agsdl-0.5.0",
            "id": "manual",
            "agents": {"reader": {
                "harness": "codex", "permissions": "read-only", "mcpServers": ["reports"]
            }},
            "mcpServers": {"reports": {"url": "https://example.invalid/mcp"}},
            "secrets": {"file": "secrets.json"}
        });
        std::fs::write(root.path().join("agsdl.json"), project.to_string()).unwrap();
        std::fs::write(
            root.path().join("secrets.json"),
            br#"{"reports":["REPORT_TOKEN"]}"#,
        )
        .unwrap();
        let mut bytes = Vec::new();
        OpenedSource::open_path(root.path())
            .unwrap()
            .write_archive(&mut bytes)
            .unwrap();
        let requirements = inspect(&open_version(&bytes).unwrap()).unwrap();
        assert_eq!(requirements.entry_point, None);
        assert_eq!(requirements.agents["reader"].usage, Usage::Unknown);
        let service = &requirements.mcp_servers["reports"];
        assert_eq!(service.usage, Usage::Unknown);
        assert_eq!(service.required_secrets, ["REPORT_TOKEN"]);
        assert_eq!(requirements.external_references[0].usage, Usage::Unknown);
    }
}
