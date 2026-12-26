//! What an approved run may use of the MCP servers of its owner.
//!
//! Argentic keeps the protocol, the approvals and the journal. This module only
//! gives it the exact tools that the owner declared to read, the approved
//! address and the secret of the space. Every check reads SQLite again, so a
//! revocation or a narrower declaration also applies to a run in progress.
use super::{account, is_public, McpError, McpServer, Protocol, SecretDelivery, SETTING};
use crate::{
    connections::find, deployment::ConnectionUse, error::SpaceError, host::Kind, store::SpaceStore,
    vault::Class,
};
use argentic_runtime::{
    host::{HostContext, McpHttpSecret},
    permissions::{Action, Effect, PermissionRule},
    persistence::dto::EngineSourceRevision,
};
use reqwest::Url;
use serde_json::Value;
use sqlx::SqliteConnection;
use std::{
    collections::{BTreeMap, BTreeSet},
    net::SocketAddr,
    sync::{Arc, Mutex, PoisonError},
};

impl McpServer {
    /// Value of [`McpServer::origin`] for the `source` of a publication. The
    /// name of an imported system is not enough: its library counts too.
    pub fn origin_of(source: &Value) -> Option<String> {
        let library = source["library_id"].as_str()?;
        let system = source["system_id"].as_str()?;
        // The contract allows no `/` in the first part, which keeps them apart.
        (!library.is_empty() && !library.contains('/') && !system.is_empty())
            .then(|| format!("{library}/{system}"))
    }

    /// Argentic only opens the sessions of `initialize`.
    pub(crate) fn is_callable(&self) -> bool {
        self.protocol != Protocol::Modern && self.url().is_some()
    }
}

/// Servers that the owner declared in one space, without their secrets.
#[derive(Debug, Clone, Default)]
pub struct McpCatalog {
    servers: Vec<McpServer>,
}

impl McpCatalog {
    /// `kind` comes from the policy of the host, never from a request. An
    /// unreadable declaration gives no access and does not block the others.
    pub async fn open(store: &SpaceStore, kind: Kind) -> Result<Self, McpError> {
        if kind != Kind::Owner {
            return Err(McpError::Forbidden);
        }
        let rows: Vec<(String, String)> = sqlx::query_as(
            "SELECT key, value_json FROM app_settings WHERE substr(key, 1, ?) = ? ORDER BY key",
        )
        .bind(SETTING.len() as i64)
        .bind(SETTING)
        .fetch_all(store.pool())
        .await?;
        let servers = rows.iter().filter_map(|(key, raw)| parse(key, raw));
        Ok(Self {
            servers: servers.collect(),
        })
    }

    #[cfg(test)]
    pub(crate) fn of(servers: Vec<McpServer>) -> Self {
        Self { servers }
    }

    /// Declaration for this server of this version, or the code of a blocker.
    /// Between several accounts, only the user chooses.
    pub(crate) fn resolve(
        &self,
        origin: Option<&str>,
        server: &str,
        url: &str,
        secrets: &[String],
        chosen: &BTreeSet<&str>,
    ) -> Result<&McpServer, &'static str> {
        let candidates: Vec<_> = self
            .servers
            .iter()
            .filter(|known| {
                Some(known.origin.as_str()) == origin
                    && known.server == server
                    && known.destination == url
                    && secrets == known.secret_names()
            })
            .collect();
        let selected = candidates
            .iter()
            .find(|known| chosen.contains(known.connection_id.as_str()));
        match (selected, candidates.as_slice()) {
            (Some(selected), _) => Ok(selected),
            // The plan then reports that the user did not choose it yet.
            (None, [only]) => Ok(only),
            (None, []) => Err("connection_missing"),
            (None, _) => Err("connection_ambiguous"),
        }
    }
}

fn parse(key: &str, raw: &str) -> Option<McpServer> {
    let server: McpServer = serde_json::from_str(raw).ok()?;
    let intact = McpServer::setting(&server.connection_id) == key && server.is_valid();
    intact.then_some(server)
}

/// Server of a version, with the tools that its agents and steps name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpUse {
    pub server: McpServer,
    pub tools: BTreeSet<String>,
}

impl McpUse {
    pub(crate) fn connection(&self, component: String) -> ConnectionUse {
        ConnectionUse {
            component,
            connection_id: self.server.connection_id.clone(),
            destination: self.server.destination.clone(),
            secret_names: self.server.secret_names().to_vec(),
        }
    }

    /// The declaration still covers this use and its connection is active. A
    /// renewed secret is accepted: the answer is its generation.
    pub(crate) async fn recheck(&self, db: &mut SqliteConnection) -> Result<i64, McpError> {
        let key = McpServer::setting(&self.server.connection_id);
        let raw: Option<String> =
            sqlx::query_scalar("SELECT value_json FROM app_settings WHERE key = ?")
                .bind(&key)
                .fetch_optional(&mut *db)
                .await?;
        let binding = self.server.binding_sha256();
        raw.and_then(|raw| parse(&key, &raw))
            .filter(|now| {
                now.binding_sha256() == binding
                    && now.is_callable()
                    && self.tools.iter().all(|tool| now.read_tools.contains(tool))
            })
            .ok_or(McpError::PlanChanged)?;
        let current = find(db, &self.server.connection_id)
            .await?
            .filter(|current| {
                current.active && current.class == Class::Mcp && current.binding == binding
            })
            .ok_or(SpaceError::ReauthRequired)?;
        Ok(current.generation)
    }
}

/// Servers of one run. Without any, the run reaches no server.
pub(crate) struct RunMcp {
    store: Arc<SpaceStore>,
    source: EngineSourceRevision,
    uses: Vec<McpUse>,
    ready: Mutex<Ready>,
}

/// Secrets for the sessions that the engine may open next. Argentic asks for them
/// from a synchronous callback, which cannot wait for SQLite or the vault: the
/// server has a single thread. Each check of the permissions, before any work of
/// the engine, therefore prepares them.
#[derive(Default)]
struct Ready {
    /// [`SpaceStore::revocations`] before the check. A later one closes them all.
    revocations: u64,
    /// By connection. Erased with the run.
    secrets: BTreeMap<String, account::Access>,
}

impl RunMcp {
    /// Fails if a secret cannot be read now. Nothing leaves the machine.
    pub async fn open(
        store: Arc<SpaceStore>,
        source: EngineSourceRevision,
        uses: Vec<McpUse>,
    ) -> Result<Arc<Self>, McpError> {
        let run = Self {
            store,
            source,
            uses,
            ready: Mutex::default(),
        };
        for used in &run.uses {
            account::access(&run.store, &used.server).await?;
        }
        run.current().await?;
        Ok(Arc::new(run))
    }

    /// Tools captured for the run.
    pub fn approved(&self) -> Vec<PermissionRule> {
        tools(&self.uses)
    }

    /// Tools now, never wider than [`Self::approved`]. A server that the
    /// user disconnected loses its tools, and the rest of the run goes on.
    pub async fn current(&self) -> Result<Vec<PermissionRule>, McpError> {
        if self.uses.is_empty() {
            return Ok(self.approved());
        }
        let revocations = self.store.revocations();
        let mut usable = Vec::new();
        {
            let mut db = self.store.pool().acquire().await?;
            for used in &self.uses {
                match used.recheck(&mut db).await {
                    Ok(generation) => usable.push((used, generation)),
                    Err(McpError::PlanChanged | McpError::Space(SpaceError::ReauthRequired)) => {}
                    Err(error) => return Err(error),
                }
            }
        }
        // The connection to SQLite is released: reading the vault takes another.
        let (mut read, mut lost) = (BTreeMap::new(), BTreeSet::new());
        for (used, generation) in &usable {
            let id = &used.server.connection_id;
            let known = |ready: &Ready| {
                ready.secrets.get(id).is_some_and(|it| {
                    it.generation == *generation
                        && it.until_ms.is_none_or(|until| account::now_ms() < until)
                })
            };
            if !known(&self.ready()) {
                match account::access(&self.store, &used.server).await {
                    Ok(access) => drop(read.insert(id.clone(), access)),
                    // The account ended or its service fails: only these tools stop.
                    Err(_) if used.server.delivery == SecretDelivery::Account => {
                        lost.insert(id.clone());
                    }
                    Err(error) => return Err(error),
                }
            }
        }
        usable.retain(|(used, _)| !lost.contains(&used.server.connection_id));
        let mut ready = self.ready();
        ready.revocations = revocations;
        ready.secrets.retain(|id, _| {
            let mut usable = usable.iter();
            usable.any(|(used, _)| used.server.connection_id == *id)
        });
        ready.secrets.extend(read);
        Ok(tools(usable.into_iter().map(|(used, _)| used)))
    }

    fn ready(&self) -> std::sync::MutexGuard<'_, Ready> {
        self.ready.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Let the engine reach these servers, and only them.
    pub fn connect(self: &Arc<Self>, context: HostContext) -> HostContext {
        if self.uses.is_empty() {
            return context;
        }
        let (consent, vault) = (self.clone(), self.clone());
        context
            // Operate can surface and answer a question from a published agent.
            // This does not grant access to any additional tool or server.
            .with_agent_mcp_questions(true)
            .with_mcp_http(Arc::new(move |source, server, url, addresses, names| {
                consent.authorize(source, server, url, addresses, names)
            }))
            .with_mcp_secrets(Arc::new(move |source, server, names| {
                vault.secret(source, server, names)
            }))
    }

    fn used(
        &self,
        source: &EngineSourceRevision,
        server: &str,
        names: &[String],
    ) -> Option<&McpUse> {
        self.uses.iter().find(|used| {
            *source == self.source
                && used.server.server == server
                && names == used.server.secret_names()
        })
    }

    /// Argentic resolved `addresses` and pins them for the session. It follows no
    /// redirect and uses no proxy.
    pub(super) fn authorize(
        &self,
        source: &EngineSourceRevision,
        server: &str,
        url: &Url,
        addresses: &[SocketAddr],
        names: &[String],
    ) -> Option<BTreeMap<String, McpHttpSecret>> {
        let used = &self.used(source, server, names)?.server;
        let port = url.port_or_known_default();
        let reachable = used.url().as_ref() == Some(url)
            && !addresses.is_empty()
            && addresses
                .iter()
                .all(|address| is_public(address.ip()) && Some(address.port()) == port);
        let delivery = match &used.delivery {
            SecretDelivery::Bearer | SecretDelivery::Account => Some(McpHttpSecret::Bearer),
            SecretDelivery::Header(name) => Some(McpHttpSecret::Header(name.clone())),
            SecretDelivery::None => None,
        };
        let named = |delivery| (used.secret_name.clone(), delivery);
        reachable.then(|| delivery.map(named).into_iter().collect())
    }

    /// Secret of one session, as the last check left it. Argentic takes a plain
    /// `String`, which it does not erase.
    pub(super) fn secret(
        &self,
        source: &EngineSourceRevision,
        server: &str,
        names: &[String],
    ) -> Option<BTreeMap<String, String>> {
        let used = self.used(source, server, names)?;
        let ready = self.ready();
        if ready.revocations != self.store.revocations() {
            return None;
        }
        let secret = &ready.secrets.get(&used.server.connection_id)?.token;
        if used.server.delivery == SecretDelivery::None {
            return Some(BTreeMap::new());
        }
        let value = std::str::from_utf8(secret.expose()).ok()?.to_owned();
        Some(BTreeMap::from([(used.server.secret_name.clone(), value)]))
    }
}

/// One rule per exact tool. The ceiling of the run denies any other one, and each
/// agent keeps its own rule, so a tool that asks still needs an answer.
fn tools<'a>(uses: impl IntoIterator<Item = &'a McpUse>) -> Vec<PermissionRule> {
    uses.into_iter()
        .flat_map(|used| {
            used.tools.iter().map(|tool| PermissionRule {
                action: Action::Mcp,
                pattern: Some(format!("{}/{tool}", used.server.server)),
                effect: Effect::Allow,
            })
        })
        .collect()
}
