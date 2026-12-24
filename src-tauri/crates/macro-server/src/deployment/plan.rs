//! Plan of a publication, from what the engine found in the verified version.
use super::{
    check,
    staging::{random_id, Record},
    store::{self, Deployment},
};
use crate::connect::{
    canonical::{configuration_digest, timestamp},
    identity::{Binding, Usage},
    Check, Code,
};
use crate::connections::mcp::McpUse;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::SqliteConnection;
use std::{collections::BTreeSet, future::Future, path::Path};

/// Most blockers a message accepts.
const MAX_BLOCKERS: usize = 64;

/// Capabilities an agent may need, as named by the contract.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentCapability {
    Models,
    RemoteMcp,
    PrivateFiles,
    CustomScripts,
    LocalNetwork,
    BrowserAutomation,
}

impl AgentCapability {
    /// Whether the user approves each use, on top of the plan.
    pub(crate) fn needs_approval(self) -> bool {
        matches!(self, Self::CustomScripts | Self::LocalNetwork)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Provider {
    OwnerProvider,
    MacroAi,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ModelUse {
    pub component: String,
    pub provider: Provider,
    pub provider_id: String,
    pub model_id: String,
    pub destination: String,
}

/// Connection chosen in the configuration. Its generation comes from SQLite.
#[derive(Debug, Clone, Serialize)]
pub struct ConnectionUse {
    pub component: String,
    pub connection_id: String,
    pub destination: String,
    pub secret_names: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PermissionUse {
    pub component: String,
    pub capability: AgentCapability,
    /// `call`, `read`, `write` or `execute`.
    pub access: &'static str,
    pub destination: Option<String>,
    /// Digest of a script.
    pub subject_sha256: Option<String>,
}

/// Why a version cannot run here. Never a private diagnostic.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct Blocker {
    pub code: &'static str,
    pub component: Option<String>,
    pub capability: Option<AgentCapability>,
    pub connection_id: Option<String>,
}

/// Everything the reachable agents, reviews and direct calls use.
#[derive(Debug, Clone)]
pub struct Requirements {
    /// `source_sha256()` of the opened archive. It differs from its byte digest.
    pub compilation_source_sha256: String,
    pub models: Vec<ModelUse>,
    /// Name given to Argentic for the agents whose version names no model. `None`
    /// when every agent names its own. `models` shows what it stands for.
    pub default_model: Option<String>,
    pub connections: Vec<ConnectionUse>,
    /// Destinations are classified by the target, never by the archive.
    pub permissions: Vec<PermissionUse>,
    /// Declaration and tools behind each connection. They are private to the
    /// host: the plan shows the destination, and the version names the tools.
    pub mcp: Vec<McpUse>,
}

#[derive(Debug, Clone)]
pub enum Inspection {
    Ready(Requirements),
    Blocked(Vec<Blocker>),
}

/// Received pair whose sizes and digests match the announced ones.
pub struct ReceivedVersion<'a> {
    pub archive: &'a Path,
    pub settings: &'a Path,
    /// `configuration` of the contract.
    pub configuration: &'a Value,
    /// Approved origin of the version, `source` of the contract.
    pub source: &'a Value,
    pub usage: Usage,
}

/// Engine side of a publication. The implementation must open the archive with
/// Argentic, check its inventory, validate the Macro settings and the declared
/// inputs, then resolve models, tools and destinations in this space.
///
/// It runs nothing, contacts no provider and returns `integrity_failed` or
/// `validation_failed` for an unusable version. It blocks any need that the
/// host did not resolve.
pub trait VersionInspector: Send + Sync {
    fn inspect(
        &self,
        version: ReceivedVersion<'_>,
    ) -> impl Future<Output = Check<Inspection>> + Send;
}

/// Agent capabilities the host qualified. The default is none.
pub type Qualified = BTreeSet<AgentCapability>;

pub(super) enum Outcome {
    Ready {
        plan: Value,
        default_model: Option<String>,
    },
    Blocked(Vec<Blocker>),
}

pub(super) struct Draft<'a> {
    pub record: &'a Record,
    pub binding: &'a Binding,
    pub configuration: &'a Value,
    pub current: Option<&'a Deployment>,
    pub qualified: &'a Qualified,
    pub now: i64,
    pub expires_at: i64,
}

impl Draft<'_> {
    pub async fn build(&self, db: &mut SqliteConnection, found: Inspection) -> Check<Outcome> {
        let needs = match found {
            Inspection::Ready(needs) => needs,
            Inspection::Blocked(blockers) => {
                check(!blockers.is_empty(), "validation_failed")?;
                return Ok(blocked(blockers));
            }
        };
        let mut blockers = self.policy_blockers(&needs);
        let connections = self.connections(db, &needs, &mut blockers).await?;
        if !blockers.is_empty() {
            return Ok(blocked(blockers));
        }
        let mut permissions = Vec::new();
        for permission in &needs.permissions {
            let mut value = json!(permission);
            value["approval_id"] = if permission.capability.needs_approval() {
                random_id("approval-")?.into()
            } else {
                Value::Null
            };
            permissions.push(value);
        }
        let (record, binding) = (self.record, self.binding);
        let transfer = &record.transfer;
        let base = record.base_revision;
        let mut plan = json!({
            "plan_id": random_id("plan-")?,
            "publication_id": record.id(),
            "account_id": binding.account_id,
            "instance_id": binding.instance_id,
            "space_id": binding.space_id,
            "usage": binding.usage,
            "deployment": {
                "deployment_id": record.deployment_id,
                "base_revision": base,
                "next_revision": base.unwrap_or(0) + 1,
            },
            "source": record.source,
            "version": {
                "archive_bytes": transfer["archive"]["bytes"],
                "archive_sha256": transfer["archive"]["sha256"],
                "compilation_source_sha256": needs.compilation_source_sha256,
                "settings_sha256": transfer["settings"]["sha256"],
            },
            "configuration_sha256": configuration_digest(self.configuration)?,
            "models": needs.models,
            "connections": connections,
            "permissions": permissions,
            "changes": [],
            "prepared_at": timestamp(self.now)?,
            "expires_at": timestamp(self.expires_at)?,
        });
        if let Some(current) = self.current {
            plan["changes"] = json!(self.changes(current, &plan));
        }
        Ok(Outcome::Ready {
            plan,
            default_model: needs.default_model,
        })
    }

    fn policy_blockers(&self, needs: &Requirements) -> Vec<Blocker> {
        let invited = self.binding.usage == Usage::Invited;
        let providers = needs
            .models
            .iter()
            .filter(|model| (model.provider == Provider::MacroAi) != invited)
            .map(|model| Blocker {
                code: "provider_forbidden",
                component: Some(model.component.clone()),
                capability: Some(AgentCapability::Models),
                connection_id: None,
            });
        let permissions = needs.permissions.iter().filter_map(|permission| {
            let capability = permission.capability;
            let code = refusal(capability, invited, self.qualified)?;
            Some(Blocker {
                code,
                component: Some(permission.component.clone()),
                capability: Some(capability),
                connection_id: None,
            })
        });
        // Checked apart, in case no permission was derived from a model.
        let models = (!needs.models.is_empty())
            .then(|| refusal(AgentCapability::Models, invited, self.qualified))
            .flatten()
            .map(|code| Blocker {
                code,
                component: None,
                capability: Some(AgentCapability::Models),
                connection_id: None,
            });
        providers.chain(permissions).chain(models).collect()
    }

    /// The user chose every connection, and each one is usable now.
    async fn connections(
        &self,
        db: &mut SqliteConnection,
        needs: &Requirements,
        blockers: &mut Vec<Blocker>,
    ) -> Check<Vec<Value>> {
        let chosen: BTreeSet<_> = items(&self.configuration["connections"])
            .iter()
            .map(|item| (item["component"].as_str(), item["connection_id"].as_str()))
            .collect();
        let used: BTreeSet<_> = needs
            .connections
            .iter()
            .map(|item| {
                (
                    Some(item.component.as_str()),
                    Some(item.connection_id.as_str()),
                )
            })
            .collect();
        // A choice for an unknown component is a mistake of the client.
        check(chosen.is_subset(&used), "validation_failed")?;
        let mut connections = Vec::new();
        for item in &needs.connections {
            let key = (
                Some(item.component.as_str()),
                Some(item.connection_id.as_str()),
            );
            let state = store::connection(db, &item.connection_id).await?;
            let code = match state {
                Some(Some(generation)) if chosen.contains(&key) => {
                    let mut value = json!(item);
                    value["generation"] = generation.into();
                    connections.push(value);
                    continue;
                }
                Some(None) => "connection_expired",
                _ => "connection_missing",
            };
            blockers.push(Blocker {
                code,
                component: Some(item.component.clone()),
                capability: None,
                connection_id: Some(item.connection_id.clone()),
            });
        }
        Ok(connections)
    }

    fn changes(&self, current: &Deployment, plan: &Value) -> Vec<&'static str> {
        let (old, before) = (&current.installed.plan, &current.installed.configuration);
        let after = self.configuration;
        let without = |list: &Value, field: &str| -> BTreeSet<String> {
            items(list)
                .iter()
                .map(|item| {
                    let mut item = item.clone();
                    if let Some(item) = item.as_object_mut() {
                        item.remove(field);
                    }
                    item.to_string()
                })
                .collect()
        };
        let differs = |name: &str, ignored: &str| {
            without(&old[name], ignored) != without(&plan[name], ignored)
        };
        [
            (
                "version",
                old["version"] != plan["version"] || old["source"] != plan["source"],
            ),
            (
                "inputs",
                before["start_message"] != after["start_message"]
                    || without(&before["inputs"], "") != without(&after["inputs"], ""),
            ),
            ("models", differs("models", "")),
            // A renewed secret is not a change to approve.
            ("connections", differs("connections", "generation")),
            ("permissions", differs("permissions", "approval_id")),
        ]
        .into_iter()
        .filter_map(|(name, changed)| changed.then_some(name))
        .collect()
    }
}

/// Which secret of a connection satisfies a plan.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Secrets {
    /// The one that the user saw, while the plan awaits its confirmation.
    Planned,
    /// Also a later one: a rotation keeps the confirmed references valid, and the
    /// binding of a connection never changes.
    Renewed,
}

/// Every capability and connection of a stored plan is still usable.
pub(super) async fn still_usable(
    db: &mut SqliteConnection,
    plan: &Value,
    usage: Usage,
    qualified: &Qualified,
    secrets: Secrets,
) -> Check {
    let allowed = |capability| refusal(capability, usage == Usage::Invited, qualified).is_none();
    check(allowed(AgentCapability::Models), "capability_unavailable")?;
    for permission in items(&plan["permissions"]) {
        let capability = AgentCapability::deserialize(&permission["capability"])
            .map_err(|_| Code("validation_failed"))?;
        check(allowed(capability), "capability_unavailable")?;
    }
    for used in items(&plan["connections"]) {
        let id = used["connection_id"].as_str().unwrap_or_default();
        let current = store::connection(db, id).await?.flatten();
        let usable = match (current, used["generation"].as_i64()) {
            (Some(current), Some(planned)) => {
                current == planned || (secrets == Secrets::Renewed && current > planned)
            }
            _ => false,
        };
        check(usable, "plan_changed")?;
    }
    Ok(())
}

fn refusal(
    capability: AgentCapability,
    invited: bool,
    qualified: &Qualified,
) -> Option<&'static str> {
    if invited && capability.needs_approval() {
        Some("capability_forbidden")
    } else if !qualified.contains(&capability) {
        Some("capability_unavailable")
    } else {
        None
    }
}

fn blocked(mut blockers: Vec<Blocker>) -> Outcome {
    blockers.sort();
    blockers.dedup();
    blockers.truncate(MAX_BLOCKERS);
    Outcome::Blocked(blockers)
}

fn items(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}
