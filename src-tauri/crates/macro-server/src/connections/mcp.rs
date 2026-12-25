//! Reads the tools of a remote MCP server, with the access that the user of this
//! space stored in its vault. Nothing here calls a tool or grants a capability:
//! [`run`] gives the engine what an approved run may use.
//!
//! [`list_tools`] only contacts the destination of the approved plan, over HTTPS
//! and at public addresses frozen for the whole exchange. It follows no redirect
//! and uses no proxy. The local network of the machine stays out of reach.
//!
//! The protocol follows the Desktop client (`commands/mcp/streamable_http.rs`):
//! the same versions, the same evidence before `initialize` and the same limits.
//! A stream that stops before its answer is an error and is never resumed.
use super::{find, ConnectionClass, ConnectionRef};
use crate::host::Kind;
use crate::{
    connect::canonical::sha256_hex, deployment::ConnectionUse, error::SpaceError,
    store::SpaceStore, vault::SecretValue,
};
use reqwest::{
    header::{self, HeaderMap, HeaderName, HeaderValue},
    redirect, retry, Client, ClientBuilder, Response, StatusCode, Url,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sqlx::SqliteConnection;
use std::{
    collections::BTreeSet,
    fmt,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs},
    time::Duration,
};
use zeroize::Zeroizing;

mod account;
#[cfg(test)]
pub(crate) mod live;
mod run;
pub(crate) use account::Accounts;
pub(crate) use run::RunMcp;
pub use run::{McpCatalog, McpUse};

/// Prefix of the settings that hold the declarations of a space.
const SETTING: &str = "macro-server:personal-mcp:v1:";

const MODERN_VERSION: &str = "2026-07-28";
/// Version proposed to a server that only knows `initialize`, then those that
/// it may choose instead.
const LEGACY_VERSION: &str = "2025-11-25";
const LEGACY_VERSIONS: [&str; 5] = [
    "2024-10-07",
    "2024-11-05",
    "2025-03-26",
    "2025-06-18",
    LEGACY_VERSION,
];

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// For the whole reading, from the resolution of the name to the last page.
const READ_TIMEOUT: Duration = Duration::from_secs(60);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(1);
const MAX_PROBE: usize = 1024 * 1024;
const MAX_RESPONSE: usize = 8 * 1024 * 1024;
const MAX_EVENT: usize = 1024 * 1024;
const MAX_CATALOG: usize = 16 * 1024 * 1024;
const MAX_PAGES: usize = 100;

const METHOD_NOT_FOUND: i64 = -32601;
const UNSUPPORTED_VERSION: i64 = -32022;
/// Refusals that only a modern server gives: headers, capability or version.
const MODERN_REFUSALS: std::ops::RangeInclusive<i64> = UNSUPPORTED_VERSION..=-32020;

/// Header that carries the secret.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum SecretDelivery {
    /// `Authorization: Bearer <secret>`.
    Bearer,
    /// The secret alone, in this header.
    Header(String),
    /// The version asks for no secret and no header is sent.
    None,
    /// `Authorization: Bearer <token>`, with the token of an authorized [`account`].
    Account,
}

impl SecretDelivery {
    /// Header with its value, or no header. `None` if it cannot be sent.
    fn prepared(&self, secret: &SecretValue) -> Option<Option<(HeaderName, HeaderValue)>> {
        if *self == Self::None {
            return Some(None);
        }
        Some(Some((self.header()?, self.value(secret)?)))
    }

    /// Name of the header, unless the protocol or the transport owns it.
    fn header(&self) -> Option<HeaderName> {
        let name = match self {
            Self::None => return None,
            Self::Bearer | Self::Account => return Some(header::AUTHORIZATION),
            Self::Header(name) => HeaderName::from_bytes(name.as_bytes()).ok()?,
        };
        let reserved = name.as_str().starts_with("mcp-")
            || matches!(
                name.as_str(),
                "host"
                    | "content-length"
                    | "accept"
                    | "content-type"
                    | "last-event-id"
                    | "connection"
                    | "transfer-encoding"
                    | "upgrade"
                    | "proxy-authorization"
                    | "proxy-connection"
                    | "te"
                    | "trailer"
                    | "expect"
                    | "keep-alive"
            );
        (!reserved).then_some(name)
    }

    fn value(&self, secret: &SecretValue) -> Option<HeaderValue> {
        let mut text = Zeroizing::new(Vec::new());
        if matches!(self, Self::Bearer | Self::Account) {
            text.extend_from_slice(b"Bearer ");
        }
        text.extend_from_slice(secret.expose());
        let mut value = HeaderValue::from_str(std::str::from_utf8(&text).ok()?).ok()?;
        value.set_sensitive(true);
        Some(value)
    }
}

/// How to find the version of the protocol.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Protocol {
    /// Try `server/discover`, then `initialize` if the server clearly does not
    /// know it.
    #[default]
    Auto,
    /// Only `initialize`, for a server that rejects the first attempt otherwise.
    Legacy,
    /// Only `server/discover`.
    Modern,
}

/// Remote server that the user connected to this space, without its secret.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub struct McpServer {
    pub connection_id: String,
    /// Approved origin of the system that uses the server.
    pub origin: String,
    /// Identifier of the server in the version.
    pub server: String,
    /// Name of the only secret that the server needs. Empty if it needs none: the
    /// vault then keeps [`KEYLESS`], so that such a connection is revoked, counted and
    /// checked like any other.
    pub secret_name: String,
    pub delivery: SecretDelivery,
    /// Exact HTTPS address, without credentials, query or fragment.
    pub destination: String,
    pub protocol: Protocol,
    /// Exact names of the tools that the owner declares to only read. A version
    /// can use no other tool. The server's own description is never trusted for
    /// this, and an older declaration without the field allows none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub read_tools: Vec<String>,
}

/// Stored for a server without a secret. It is never sent, and nobody can type it.
pub(crate) const KEYLESS: &[u8] = b"\0keyless";

impl McpServer {
    /// Names that the version must declare, exactly.
    pub(crate) fn secret_names(&self) -> &[String] {
        match self.delivery {
            SecretDelivery::None => &[],
            _ => std::slice::from_ref(&self.secret_name),
        }
    }

    /// Remember a host-approved declaration after connecting the owner's vault.
    /// The connection id already fixes its destination. Changing the negotiation
    /// protocol does not require the user to enter the secret again.
    pub async fn save(&self, store: &SpaceStore, kind: Kind) -> Result<(), McpError> {
        self.check_saved(store, kind).await?;
        self.store_in(&mut *store.pool().acquire().await?).await
    }

    /// Write a declaration already checked, in the transaction of the caller if it
    /// has one.
    pub(super) async fn store_in(&self, db: &mut SqliteConnection) -> Result<(), McpError> {
        let raw = serde_json::to_string(self).map_err(|_| McpError::InvalidDeclaration)?;
        sqlx::query(
            "INSERT INTO app_settings(key, value_json, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP",
        )
        .bind(Self::setting(&self.connection_id))
        .bind(raw)
        .execute(db)
        .await?;
        Ok(())
    }

    /// Restore metadata only. The caller must still approve the plan before
    /// listing tools and the reader checks the vault again at the time of use.
    pub async fn load(store: &SpaceStore, kind: Kind, id: &str) -> Result<Self, McpError> {
        if kind != Kind::Owner {
            return Err(McpError::Forbidden);
        }
        let raw: String = sqlx::query_scalar("SELECT value_json FROM app_settings WHERE key = ?")
            .bind(Self::setting(id))
            .fetch_optional(store.pool())
            .await?
            .ok_or(SpaceError::ReauthRequired)?;
        let declared: Self =
            serde_json::from_str(&raw).map_err(|_| McpError::InvalidDeclaration)?;
        if declared.connection_id != id {
            return Err(McpError::PlanChanged);
        }
        declared.check_saved(store, kind).await?;
        Ok(declared)
    }

    pub(super) fn setting(id: &str) -> String {
        format!("{SETTING}{id}")
    }

    async fn check_saved(&self, store: &SpaceStore, kind: Kind) -> Result<(), McpError> {
        if kind != Kind::Owner {
            return Err(McpError::Forbidden);
        }
        if !self.is_valid() {
            return Err(McpError::InvalidDeclaration);
        }
        read_secret(store, self).await?;
        Ok(())
    }

    /// Whether the declaration itself can be used, whatever its connection is.
    pub(super) fn is_valid(&self) -> bool {
        let tools: BTreeSet<_> = self.read_tools.iter().collect();
        self.url().is_some()
            && match self.delivery {
                SecretDelivery::None => self.secret_name.is_empty(),
                _ => self.delivery.header().is_some() && !self.secret_name.trim().is_empty(),
            }
            && [&self.server, &self.origin]
                .iter()
                .all(|name| !name.trim().is_empty())
            && tools.len() == self.read_tools.len()
            && tools.into_iter().all(|name| is_name(name))
    }

    /// Binding of the connection. Create the connection with this value: the
    /// secret is then never sent for another origin, server or name, to another
    /// destination or in another header.
    pub fn binding_sha256(&self) -> String {
        let delivery = match &self.delivery {
            SecretDelivery::Bearer => json!(["bearer", "authorization"]),
            SecretDelivery::Header(name) => json!(["header", name.to_ascii_lowercase()]),
            SecretDelivery::None => json!(["none"]),
            SecretDelivery::Account => json!(["account"]),
        };
        let material = json!([
            "macro-server-mcp-connection/1",
            self.origin,
            self.server,
            self.secret_name,
            self.destination,
            delivery,
        ]);
        sha256_hex(material.to_string().as_bytes())
    }

    pub(super) fn connection(&self, generation: i64) -> ConnectionRef {
        ConnectionRef {
            id: self.connection_id.clone(),
            class: ConnectionClass::Mcp,
            binding_sha256: self.binding_sha256(),
            generation,
        }
    }

    fn matches(&self, approved: &ConnectionUse) -> bool {
        approved.connection_id == self.connection_id
            && approved.destination == self.destination
            && approved.secret_names == self.secret_names()
    }

    /// Address to call, if the rules of a plan accept it for a public service.
    fn url(&self) -> Option<Url> {
        if !super::destination::destination(&self.destination, false) {
            return None;
        }
        // Parsing must not turn the approved address into another one.
        let url = Url::parse(&self.destination).ok()?;
        let same = url.as_str() == self.destination
            || url.as_str().strip_suffix('/') == Some(self.destination.as_str());
        same.then_some(url)
    }
}

/// Name that a permission can hold without becoming a pattern.
pub(crate) fn is_name(name: &str) -> bool {
    (1..=128).contains(&name.len())
        && name.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
}

/// Tool as its server describes it. Every field is untrusted content.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpTool {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub input_schema: Map<String, Value>,
}

/// Why the tools could not be read. Messages never contain an address, a secret
/// or a text from the server.
#[derive(Debug)]
pub enum McpError {
    /// Personal declarations are only available to the owner.
    Forbidden,
    /// The declaration is malformed or its destination is not a public service.
    InvalidDeclaration,
    /// The declared server is no longer the approved one.
    PlanChanged,
    /// The name leads to an address that is not public, or the server redirects.
    DestinationForbidden,
    /// The server refused the secret.
    Unauthorized,
    /// The server refused the request.
    Refused,
    /// No version of the protocol is common to both sides.
    ProtocolUnsupported,
    /// The server is unreachable, failing or too slow.
    Unavailable,
    /// The answer does not follow the protocol or exceeds a limit.
    InvalidResponse,
    /// The connection, the database or the vault refused.
    Space(SpaceError),
}

impl McpError {
    /// Stable code. Those in capitals come from the space contract.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Forbidden => "forbidden",
            Self::InvalidDeclaration => "validation_failed",
            Self::PlanChanged => "plan_changed",
            Self::DestinationForbidden => "mcp_destination_forbidden",
            Self::Unauthorized => SpaceError::ReauthRequired.code(),
            Self::Refused => "mcp_refused",
            Self::ProtocolUnsupported => "mcp_protocol_unsupported",
            Self::Unavailable => "mcp_unavailable",
            Self::InvalidResponse => "mcp_response_invalid",
            Self::Space(error) => error.code(),
        }
    }
}

impl fmt::Display for McpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Forbidden => "personal MCP settings require the owner",
            Self::InvalidDeclaration => "the declared MCP server is invalid",
            Self::PlanChanged => "the approved MCP server is no longer the declared one",
            Self::DestinationForbidden => "the MCP server leads outside its approved destination",
            Self::Unauthorized => "the MCP server no longer accepts this connection",
            Self::Refused => "the MCP server refused the request",
            Self::ProtocolUnsupported => "the MCP server uses an unsupported protocol version",
            Self::Unavailable => "the MCP server did not answer",
            Self::InvalidResponse => "the answer of the MCP server is invalid",
            Self::Space(error) => return error.fmt(f),
        })
    }
}

impl std::error::Error for McpError {}

impl<E: Into<SpaceError>> From<E> for McpError {
    fn from(error: E) -> Self {
        Self::Space(error.into())
    }
}

/// Read the tools of an approved server.
///
/// The connection must be active and bound to exactly this declaration. A
/// renewed secret is accepted. Without a usable connection, nothing leaves the
/// machine, not even the resolution of the name.
///
/// The space may belong to the owner or to a guest: each one only reaches the
/// connections of its own store. The caller checks beforehand that the plan is
/// still approved and that the host qualified `remote_mcp`.
pub async fn list_tools(
    store: &SpaceStore,
    declared: &McpServer,
    approved: &ConnectionUse,
) -> Result<Vec<McpTool>, McpError> {
    let url = declared.url().ok_or(McpError::InvalidDeclaration)?;
    if !declared.is_valid() {
        return Err(McpError::InvalidDeclaration);
    }
    if !declared.matches(approved) {
        return Err(McpError::PlanChanged);
    }
    read_secret(store, declared).await?;
    let read = async {
        let addresses = resolve(&url).await?;
        read_tools(store, declared, url, &addresses, Client::builder()).await
    };
    tokio::time::timeout(READ_TIMEOUT, read)
        .await
        .map_err(|_| McpError::Unavailable)?
}

/// Exchange with addresses that were already checked. Only the tests give other
/// addresses, or a builder that trusts another certificate.
async fn read_tools(
    store: &SpaceStore,
    declared: &McpServer,
    url: Url,
    addresses: &[SocketAddr],
    builder: ClientBuilder,
) -> Result<Vec<McpTool>, McpError> {
    let client = client(&url, addresses, builder)?;
    // Read again just before its use: the resolution may have taken a while.
    let secret = account::access(store, declared).await?.token;
    let mut session = Session::new(client, url, &declared.delivery, &secret)?;
    drop(secret);
    let tools = match session.open(declared.protocol).await {
        Ok(()) => session.tools().await,
        Err(error) => Err(error),
    };
    session.close().await;
    tools
}

async fn read_secret(store: &SpaceStore, declared: &McpServer) -> Result<SecretValue, McpError> {
    let current = find(&mut *store.pool().acquire().await?, &declared.connection_id)
        .await?
        .ok_or(SpaceError::ReauthRequired)?;
    let connection = declared.connection(current.generation);
    // Checks the state, the class, the binding and the generation.
    Ok(store.read_secret(&connection).await?)
}

async fn resolve(url: &Url) -> Result<Vec<SocketAddr>, McpError> {
    resolve_with(url, system_names).await
}

/// Addresses of a host and port. Blocking.
pub(super) type Names = fn(&str, u16) -> std::io::Result<Vec<SocketAddr>>;

pub(super) fn system_names(host: &str, port: u16) -> std::io::Result<Vec<SocketAddr>> {
    Ok((host, port).to_socket_addrs()?.collect())
}

/// Every address of the name, all of them public.
pub(super) async fn resolve_with(url: &Url, names: Names) -> Result<Vec<SocketAddr>, McpError> {
    let host = url
        .host_str()
        .ok_or(McpError::InvalidDeclaration)?
        .to_owned();
    let port = url
        .port_or_known_default()
        .ok_or(McpError::InvalidDeclaration)?;
    let addresses = tokio::task::spawn_blocking(move || names(&host, port))
        .await
        .map_err(|_| McpError::Unavailable)?
        .map_err(|_| McpError::Unavailable)?;
    only_public(addresses)
}

/// One private address is enough to refuse the name.
fn only_public(addresses: Vec<SocketAddr>) -> Result<Vec<SocketAddr>, McpError> {
    if addresses.is_empty() {
        return Err(McpError::Unavailable);
    }
    addresses
        .iter()
        .all(|address| is_public(address.ip()))
        .then_some(addresses)
        .ok_or(McpError::DestinationForbidden)
}

/// Same ranges as `ip_is_public` in Desktop.
fn is_public(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => ipv4_is_public(address),
        IpAddr::V6(address) => ipv6_is_public(address),
    }
}

fn ipv4_is_public(address: Ipv4Addr) -> bool {
    !matches!(
        address.octets(),
        [0 | 10 | 127 | 224.., ..]
            | [100, 64..=127, ..]
            | [169, 254, ..]
            | [172, 16..=31, ..]
            | [192, 0, 0 | 2, _]
            | [192, 88, 99, _]
            | [192, 168, ..]
            | [198, 18 | 19, ..]
            | [198, 51, 100, _]
            | [203, 0, 113, _]
    )
}

fn ipv6_is_public(address: Ipv6Addr) -> bool {
    if let Some(mapped) = address.to_ipv4_mapped() {
        return ipv4_is_public(mapped);
    }
    let segments = address.segments();
    segments[0] & 0xe000 == 0x2000
        && !matches!(
            segments,
            [0x2002, ..] | [0x2001, 0 | 0x10..=0x2f | 0xdb8, ..]
        )
}

fn client(url: &Url, addresses: &[SocketAddr], builder: ClientBuilder) -> Result<Client, McpError> {
    let host = url.host_str().ok_or(McpError::InvalidDeclaration)?;
    // Port 0 keeps the port of the address.
    let pinned: Vec<_> = addresses
        .iter()
        .map(|address| SocketAddr::new(address.ip(), 0))
        .collect();
    pinned_client(host, &pinned, builder)
}

fn pinned_client(
    host: &str,
    addresses: &[SocketAddr],
    builder: ClientBuilder,
) -> Result<Client, McpError> {
    builder
        .use_rustls_tls()
        .https_only(true)
        .no_proxy()
        .redirect(redirect::Policy::none())
        .retry(retry::never())
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
        .connect_timeout(CONNECT_TIMEOUT)
        .user_agent(concat!("Macro-Server/", env!("CARGO_PKG_VERSION")))
        .resolve_to_addrs(host, addresses)
        .build()
        .map_err(|_| McpError::Unavailable)
}

/// Answer to one request.
enum Answer {
    Result(Value),
    /// Code of a JSON-RPC error. Its message is dropped.
    Error(i64),
    /// HTTP 400 that is empty or gives no modern code, the usual refusal of a server
    /// that expects `initialize`.
    Rejected,
}

impl Answer {
    fn result(self) -> Result<Value, McpError> {
        match self {
            Self::Result(result) => Ok(result),
            Self::Error(_) | Self::Rejected => Err(McpError::Refused),
        }
    }
}

struct Session {
    client: Client,
    url: Url,
    secret: Option<(HeaderName, HeaderValue)>,
    /// Version sent with each request. `None` until `initialize` answers.
    version: Option<&'static str>,
    /// Identifier given by a legacy server.
    id: Option<HeaderValue>,
    last_request: u64,
}

impl Session {
    fn new(
        client: Client,
        url: Url,
        delivery: &SecretDelivery,
        secret: &SecretValue,
    ) -> Result<Self, McpError> {
        // A value that no header can carry must be entered again.
        let secret = delivery
            .prepared(secret)
            .ok_or(SpaceError::ReauthRequired)?;
        Ok(Self {
            client,
            url,
            secret,
            version: None,
            id: None,
            last_request: 0,
        })
    }

    async fn open(&mut self, protocol: Protocol) -> Result<(), McpError> {
        if protocol != Protocol::Legacy {
            self.version = Some(MODERN_VERSION);
            match self
                .request("server/discover", Map::new(), MAX_PROBE)
                .await?
            {
                Answer::Result(found) => {
                    let versions = found["supportedVersions"]
                        .as_array()
                        .filter(|_| is_complete(&found))
                        .ok_or(McpError::InvalidResponse)?;
                    return versions
                        .iter()
                        .any(|version| version == MODERN_VERSION)
                        .then_some(())
                        .ok_or(McpError::ProtocolUnsupported);
                }
                Answer::Error(UNSUPPORTED_VERSION) => return Err(McpError::ProtocolUnsupported),
                Answer::Error(METHOD_NOT_FOUND) | Answer::Rejected => {
                    if protocol == Protocol::Modern {
                        return Err(McpError::ProtocolUnsupported);
                    }
                }
                Answer::Error(_) => return Err(McpError::Refused),
            }
        }
        self.version = None;
        self.initialize().await
    }

    async fn initialize(&mut self) -> Result<(), McpError> {
        let mut params = Map::new();
        params.insert("protocolVersion".into(), LEGACY_VERSION.into());
        params.insert("capabilities".into(), json!({}));
        params.insert("clientInfo".into(), client_info());
        let result = self
            .request("initialize", params, MAX_PROBE)
            .await?
            .result()?;
        let chosen = result["protocolVersion"]
            .as_str()
            .ok_or(McpError::InvalidResponse)?;
        let version = LEGACY_VERSIONS.into_iter().find(|known| *known == chosen);
        self.version = Some(version.ok_or(McpError::ProtocolUnsupported)?);
        let ready = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        let response = self.send("notifications/initialized", &ready).await?;
        response
            .status()
            .is_success()
            .then_some(())
            .ok_or(McpError::Refused)
    }

    async fn tools(&mut self) -> Result<Vec<McpTool>, McpError> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Page {
            tools: Vec<McpTool>,
            #[serde(default)]
            next_cursor: Option<String>,
        }
        let (mut tools, mut names) = (Vec::new(), BTreeSet::new());
        let mut size = 0;
        let mut params = Map::new();
        for _ in 0..MAX_PAGES {
            let result = self
                .request("tools/list", params, MAX_RESPONSE)
                .await?
                .result()?;
            if self.is_modern() && !is_complete(&result) {
                return Err(McpError::InvalidResponse);
            }
            let page: Page =
                serde_json::from_value(result).map_err(|_| McpError::InvalidResponse)?;
            size += serde_json::to_vec(&page.tools).map_or(MAX_CATALOG, |bytes| bytes.len());
            // A permission names a tool, so a name must identify only one.
            let distinct = page
                .tools
                .iter()
                .all(|tool| !tool.name.is_empty() && names.insert(tool.name.clone()));
            if size > MAX_CATALOG || !distinct {
                return Err(McpError::InvalidResponse);
            }
            tools.extend(page.tools);
            let Some(cursor) = page.next_cursor else {
                return Ok(tools);
            };
            params = Map::from_iter([("cursor".to_owned(), cursor.into())]);
        }
        Err(McpError::InvalidResponse)
    }

    /// Tell a legacy server that its session is over. It may ignore it.
    async fn close(self) {
        if self.id.is_some() {
            let request = self.client.delete(self.url.clone()).headers(self.headers());
            let _ = tokio::time::timeout(CLOSE_TIMEOUT, request.send()).await;
        }
    }

    fn is_modern(&self) -> bool {
        self.version == Some(MODERN_VERSION)
    }

    async fn request(
        &mut self,
        method: &'static str,
        mut params: Map<String, Value>,
        limit: usize,
    ) -> Result<Answer, McpError> {
        if self.is_modern() {
            let context = json!({
                "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
                "io.modelcontextprotocol/clientInfo": client_info(),
                "io.modelcontextprotocol/clientCapabilities": {},
            });
            params.insert("_meta".into(), context);
        }
        self.last_request += 1;
        let id = self.last_request;
        let message = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        let response = self.send(method, &message).await?;
        let rejected = response.status() == StatusCode::BAD_REQUEST;
        if !rejected && !response.status().is_success() {
            return Err(McpError::Refused);
        }
        if method == "initialize" {
            self.id = response.headers().get("mcp-session-id").cloned();
            if let Some(id) = &mut self.id {
                id.set_sensitive(true);
            }
        }
        if !rejected && has_type(&response, "text/event-stream") {
            return read_stream(response, id, limit).await;
        }
        let is_json = has_type(&response, "application/json");
        let body = read_body(response, limit).await?;
        if rejected && body.iter().all(u8::is_ascii_whitespace) {
            return Ok(Answer::Rejected);
        }
        let message: Value = is_json
            .then(|| serde_json::from_slice(&body).ok())
            .flatten()
            .ok_or(McpError::InvalidResponse)?;
        match answer(&message, id) {
            // A server may refuse a request before it reads its identifier.
            None if rejected => error_code(&message).map(Answer::Error),
            Some(Answer::Result(_)) if rejected => None,
            found => found,
        }
        .map(|found| match found {
            Answer::Error(code) if rejected && !MODERN_REFUSALS.contains(&code) => Answer::Rejected,
            found => found,
        })
        .ok_or(McpError::InvalidResponse)
    }

    /// Send a message and sort out the statuses that never depend on it.
    async fn send(&self, method: &'static str, message: &Value) -> Result<Response, McpError> {
        let mut headers = self.headers();
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        if self.is_modern() {
            headers.insert("mcp-method", HeaderValue::from_static(method));
        }
        let response = self
            .client
            .post(self.url.clone())
            .headers(headers)
            .body(message.to_string())
            .send()
            .await
            .map_err(|_| McpError::Unavailable)?;
        match response.status() {
            StatusCode::UNAUTHORIZED => Err(McpError::Unauthorized),
            StatusCode::TOO_MANY_REQUESTS => Err(McpError::Unavailable),
            status if status.is_server_error() => Err(McpError::Unavailable),
            status if status.is_redirection() => Err(McpError::DestinationForbidden),
            _ => Ok(response),
        }
    }

    fn headers(&self) -> HeaderMap {
        let mut headers = HeaderMap::new();
        if let Some((name, value)) = &self.secret {
            headers.insert(name, value.clone());
        }
        headers.insert(
            header::ACCEPT,
            HeaderValue::from_static("application/json, text/event-stream"),
        );
        if let Some(version) = self.version {
            headers.insert("mcp-protocol-version", HeaderValue::from_static(version));
        }
        if let Some(id) = &self.id {
            headers.insert("mcp-session-id", id.clone());
        }
        headers
    }
}

fn client_info() -> Value {
    json!({ "name": "Macro Server", "version": env!("CARGO_PKG_VERSION") })
}

/// A modern result may also ask for an input or announce a task. A reading
/// accepts neither.
fn is_complete(result: &Value) -> bool {
    result["resultType"] == "complete"
}

fn has_type(response: &Response, expected: &str) -> bool {
    response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|value| value.trim().eq_ignore_ascii_case(expected))
}

/// Answer to the request `id`, or `None` for any other message.
fn answer(message: &Value, id: u64) -> Option<Answer> {
    if message["jsonrpc"] != "2.0" || message["id"] != id {
        return None;
    }
    match (message.get("result"), message.get("error")) {
        (Some(result), None) => Some(Answer::Result(result.clone())),
        (None, Some(_)) => error_code(message).map(Answer::Error),
        _ => None,
    }
}

fn error_code(message: &Value) -> Option<i64> {
    message["error"]["code"].as_i64()
}

async fn read_body(mut response: Response, limit: usize) -> Result<Vec<u8>, McpError> {
    let mut body = Vec::new();
    while let Some(bytes) = response.chunk().await.map_err(|_| McpError::Unavailable)? {
        if bytes.len() > limit - body.len() {
            return Err(McpError::InvalidResponse);
        }
        body.extend_from_slice(&bytes);
    }
    Ok(body)
}

/// Read a stream until the answer. The client announced no capability, so it
/// ignores the notifications and the requests that may come before.
async fn read_stream(mut response: Response, id: u64, limit: usize) -> Result<Answer, McpError> {
    let (mut events, mut size) = (Events::default(), 0);
    while let Some(bytes) = response.chunk().await.map_err(|_| McpError::Unavailable)? {
        size += bytes.len();
        if size > limit {
            return Err(McpError::InvalidResponse);
        }
        for byte in bytes {
            let Some(data) = events.push(byte)? else {
                continue;
            };
            let message = serde_json::from_slice(&data).map_err(|_| McpError::InvalidResponse)?;
            if let Some(answer) = answer(&message, id) {
                return Ok(answer);
            }
        }
    }
    Err(McpError::Unavailable)
}

/// Minimal reader of server-sent events. Only `data` matters here.
#[derive(Default)]
struct Events {
    line: Vec<u8>,
    data: Vec<u8>,
    after_return: bool,
}

impl Events {
    /// Data of the event that this byte completes.
    fn push(&mut self, byte: u8) -> Result<Option<Vec<u8>>, McpError> {
        // A line ends with CR, LF or both.
        if std::mem::replace(&mut self.after_return, byte == b'\r') && byte == b'\n' {
            return Ok(None);
        }
        if !matches!(byte, b'\r' | b'\n') {
            self.line.push(byte);
            return (self.line.len() + self.data.len() <= MAX_EVENT)
                .then_some(None)
                .ok_or(McpError::InvalidResponse);
        }
        let line = std::mem::take(&mut self.line);
        if line.is_empty() {
            let data = std::mem::take(&mut self.data);
            return Ok((!data.is_empty()).then_some(data));
        }
        if let Some(data) = line.strip_prefix(b"data:") {
            if !self.data.is_empty() {
                self.data.push(b'\n');
            }
            self.data
                .extend_from_slice(data.strip_prefix(b" ").unwrap_or(data));
        }
        Ok(None)
    }
}

/// Exchanges with a synthetic HTTPS server on the loopback. Only this module can
/// give such an address to the client. `tests/mcp.rs` covers the public refusals.
#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        connections::{Operation, WriteReason},
        identity::{effective_uid, ServerSpaceId, SpaceContext},
        support::*,
        vault::SpaceKey,
    };
    use argentic_runtime::persistence::dto::EngineSourceRevision;
    use rustls::{pki_types::PrivatePkcs8KeyDer, ServerConfig, ServerConnection, StreamOwned};
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::{Arc, Mutex},
        thread,
    };

    const SECRET: &str = "synthetic-secret";

    #[derive(Debug, Clone)]
    struct Received {
        method: String,
        path: String,
        headers: Vec<(String, String)>,
        body: Value,
    }

    impl Received {
        fn header(&self, name: &str) -> Option<&str> {
            let mut found = self.headers.iter().filter(|(known, _)| known == name);
            let value = found.next().map(|(_, value)| value.as_str());
            assert!(found.next().is_none(), "{name} is repeated");
            value
        }

        /// Method of the protocol, or of HTTP without a body.
        fn called(&self) -> &str {
            self.body["method"].as_str().unwrap_or(&self.method)
        }
    }

    fn receive(stream: &mut impl Read) -> Option<Received> {
        let mut data = Vec::new();
        let mut buffer = [0; 4096];
        loop {
            let head = data.windows(4).position(|bytes| bytes == b"\r\n\r\n");
            if let Some(end) = head {
                let head = std::str::from_utf8(&data[..end]).unwrap();
                let mut lines = head.lines();
                let mut start = lines.next().unwrap().split(' ');
                let headers: Vec<_> = lines
                    .map(|line| line.split_once(": ").unwrap())
                    .map(|(name, value)| (name.to_ascii_lowercase(), value.to_owned()))
                    .collect();
                let length = headers
                    .iter()
                    .find(|(name, _)| name == "content-length")
                    .map_or(0, |(_, value)| value.parse().unwrap());
                let body = &data[end + 4..];
                if body.len() >= length {
                    return Some(Received {
                        method: start.next().unwrap().into(),
                        path: start.next().unwrap().into(),
                        body: serde_json::from_slice(body).unwrap_or_default(),
                        headers,
                    });
                }
            }
            match stream.read(&mut buffer) {
                Ok(count) if count > 0 => data.extend_from_slice(&buffer[..count]),
                _ => return None,
            }
        }
    }

    /// Server that answers each request with the bytes of `reply`.
    struct Server {
        address: SocketAddr,
        certificate: reqwest::Certificate,
        received: Arc<Mutex<Vec<Received>>>,
    }

    impl Server {
        fn start(reply: impl Fn(&Received) -> Vec<u8> + Send + 'static) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let pair = rcgen::generate_simple_self_signed(vec!["mcp.example.test".into()]).unwrap();
            let provider = Arc::new(rustls::crypto::ring::default_provider());
            let config = ServerConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_no_client_auth()
                .with_single_cert(
                    vec![pair.cert.der().clone()],
                    PrivatePkcs8KeyDer::from(pair.signing_key.serialize_der()).into(),
                )
                .unwrap();
            let config = Arc::new(config);
            let received = Arc::new(Mutex::new(Vec::new()));
            let log = received.clone();
            // Each test has its own server, which ends with the process.
            thread::spawn(move || {
                for socket in listener.incoming() {
                    let tls = ServerConnection::new(config.clone()).unwrap();
                    let mut stream = StreamOwned::new(tls, socket.unwrap());
                    let Some(request) = receive(&mut stream) else {
                        continue;
                    };
                    let reply = reply(&request);
                    log.lock().unwrap().push(request);
                    let _ = stream.write_all(&reply);
                    stream.conn.send_close_notify();
                    let _ = stream.flush();
                }
            });
            Self {
                address,
                certificate: reqwest::Certificate::from_der(pair.cert.der()).unwrap(),
                received,
            }
        }

        fn declared(&self, protocol: Protocol) -> McpServer {
            McpServer {
                connection_id: format!("conn_{}", self.address.port()),
                origin: "origin-demo".into(),
                server: "reports".into(),
                secret_name: "DEMO_TOKEN".into(),
                delivery: SecretDelivery::Bearer,
                destination: format!("https://mcp.example.test:{}/mcp", self.address.port()),
                protocol,
                read_tools: vec!["read".into()],
            }
        }

        async fn read(
            &self,
            store: &SpaceStore,
            declared: &McpServer,
        ) -> Result<Vec<McpTool>, McpError> {
            let url = declared.url().unwrap();
            let builder = Client::builder().add_root_certificate(self.certificate.clone());
            read_tools(store, declared, url, &[self.address], builder).await
        }

        fn received(&self) -> Vec<Received> {
            self.received.lock().unwrap().clone()
        }

        fn called(&self) -> Vec<String> {
            let received = self.received();
            received.iter().map(|one| one.called().into()).collect()
        }
    }

    fn http(status: &str, headers: &str, body: &str) -> Vec<u8> {
        let length = body.len();
        format!(
            "HTTP/1.1 {status}\r\nconnection: close\r\ncontent-length: {length}\r\n{headers}\r\n{body}"
        )
        .into_bytes()
    }

    fn reply(request: &Received, outcome: (&str, Value)) -> String {
        let mut message = json!({ "jsonrpc": "2.0", "id": request.body["id"] });
        message[outcome.0] = outcome.1;
        message.to_string()
    }

    fn result(request: &Received, result: Value) -> Vec<u8> {
        let body = reply(request, ("result", result));
        http("200 OK", "content-type: application/json\r\n", &body)
    }

    fn error(status: &str, request: &Received, code: i64) -> Vec<u8> {
        // The text of the server must never come out.
        let error = json!({ "code": code, "message": SECRET });
        let body = reply(request, ("error", error));
        http(status, "content-type: application/json\r\n", &body)
    }

    fn discovery(request: &Received) -> Vec<u8> {
        let found = json!({
            "resultType": "complete", "supportedVersions": [MODERN_VERSION],
            "capabilities": { "tools": {} }, "ttlMs": 0, "cacheScope": "private",
        });
        result(request, found)
    }

    fn tool(name: &str) -> Value {
        json!({ "name": name, "description": "Demo", "inputSchema": { "type": "object" } })
    }

    fn names(tools: &[McpTool]) -> Vec<&str> {
        tools.iter().map(|tool| tool.name.as_str()).collect()
    }

    struct Space {
        store: SpaceStore,
        _spaces: Spaces,
    }

    impl Space {
        async fn new() -> Self {
            let spaces = Spaces::new();
            spaces.create(A);
            create_key(spaces.path());
            Self::open(spaces).await
        }

        async fn restart(self) -> Self {
            self.store.close().await;
            Self::open(self._spaces).await
        }

        async fn open(spaces: Spaces) -> Self {
            let root = spaces.path().join(A);
            let id = ServerSpaceId::parse(A).unwrap();
            let context = SpaceContext::open(id, root, effective_uid()).unwrap();
            let key = SpaceKey::from_credentials(spaces.path()).unwrap();
            let store = SpaceStore::open(context.lock().unwrap(), key)
                .await
                .unwrap();
            Self {
                store,
                _spaces: spaces,
            }
        }

        async fn write(&self, declared: &McpServer, generation: i64, secret: &str) {
            let connection = ConnectionRef {
                id: declared.connection_id.clone(),
                class: ConnectionClass::Mcp,
                binding_sha256: declared.binding_sha256(),
                generation,
            };
            let written = self
                .store
                .write_secret(
                    &operation(&format!("write-{}-{generation}", declared.connection_id)),
                    &connection,
                    WriteReason::Reconnection,
                    secret.as_bytes(),
                )
                .await
                .unwrap();
            assert!(written.succeeded);
        }
    }

    fn operation(id: &str) -> Operation {
        Operation {
            id: id.into(),
            actor: "actor_demo".into(),
            params_sha256: "a".repeat(64),
        }
    }

    /// Code of a reading whose every request gets `reply`.
    async fn refusal(
        space: &Space,
        protocol: Protocol,
        reply: impl Fn(&Received) -> Vec<u8> + Send + 'static,
    ) -> (&'static str, Vec<String>) {
        let server = Server::start(reply);
        let declared = server.declared(protocol);
        space.write(&declared, 0, SECRET).await;
        let error = server.read(&space.store, &declared).await.unwrap_err();
        assert!(!format!("{error} {error:?}").contains(SECRET));
        (error.code(), server.called())
    }

    #[tokio::test]
    async fn restored_declarations_must_match_the_connection() {
        let server = Server::start(discovery);
        let space = Space::new().await;
        let mut declared = server.declared(Protocol::Modern);
        space.write(&declared, 0, SECRET).await;
        declared.save(&space.store, Kind::Owner).await.unwrap();
        let id = &declared.connection_id;
        let raw: String = sqlx::query_scalar("SELECT value_json FROM app_settings WHERE key = ?")
            .bind(McpServer::setting(id))
            .fetch_one(space.store.pool())
            .await
            .unwrap();
        assert!(!raw.contains(SECRET));

        declared.destination.push_str("/changed");
        assert!(declared.save(&space.store, Kind::Owner).await.is_err());
        sqlx::query("UPDATE app_settings SET value_json = ? WHERE key = ?")
            .bind(serde_json::to_string(&declared).unwrap())
            .bind(McpServer::setting(id))
            .execute(space.store.pool())
            .await
            .unwrap();
        let space = space.restart().await;
        assert!(McpServer::load(&space.store, Kind::Owner, id)
            .await
            .is_err());
        assert!(server.called().is_empty());
    }

    #[tokio::test]
    async fn a_run_only_reaches_its_approved_public_address() {
        let space = Space::new().await;
        let declared = McpServer {
            destination: "https://mcp.example.test/mcp".into(),
            ..Server::start(discovery).declared(Protocol::Auto)
        };
        space.write(&declared, 0, SECRET).await;
        declared.save(&space.store, Kind::Owner).await.unwrap();
        let store = Arc::new(space.store);
        let revision = |revision: &str| {
            serde_json::from_value::<EngineSourceRevision>(json!({
                "owner": { "projectId": "project", "planId": "plan", "branch": "main" },
                "revision": revision, "sourceSha256": "a".repeat(64),
            }))
            .unwrap()
        };
        let used = McpUse {
            server: declared.clone(),
            tools: ["read".to_owned()].into(),
        };
        let run = RunMcp::open(store.clone(), revision("1"), vec![used])
            .await
            .unwrap();
        let (url, names) = (declared.url().unwrap(), [declared.secret_name.clone()]);
        let at = |address: &str| address.parse::<SocketAddr>().unwrap();
        let public = [at("8.8.8.8:443")];
        let source = revision("1");
        let granted = run.authorize(&source, "reports", &url, &public, &names);
        assert_eq!(granted.unwrap().len(), 1);
        let other = Url::parse("https://mcp.example.test/other").unwrap();
        assert!(run
            .authorize(&source, "reports", &other, &public, &names)
            .is_none());
        assert!(run
            .authorize(&source, "other", &url, &public, &names)
            .is_none());
        assert!(run
            .authorize(&source, "reports", &url, &public, &[])
            .is_none());
        assert!(run
            .authorize(&source, "reports", &url, &[], &names)
            .is_none());
        let changed = revision("2");
        assert!(run
            .authorize(&changed, "reports", &url, &public, &names)
            .is_none());
        for private in ["127.0.0.1:443", "10.0.0.1:443", "8.8.8.8:80", "[::1]:443"] {
            let addresses = [public[0], at(private)];
            let refused = run.authorize(&source, "reports", &url, &addresses, &names);
            assert!(refused.is_none(), "{private}");
        }

        let secret = || run.secret(&source, "reports", &names);
        assert_eq!(secret().unwrap()[&declared.secret_name], SECRET);
        assert!(run.secret(&source, "reports", &["OTHER".into()]).is_none());
        let approved = json!(run.approved());
        assert_eq!(json!(run.current().await.unwrap()), approved);
        // Any narrower declaration, then the revocation, removes the access.
        let narrower = McpServer {
            read_tools: Vec::new(),
            ..declared.clone()
        };
        narrower.save(&store, Kind::Owner).await.unwrap();
        assert_eq!(json!(run.current().await.unwrap()), json!([]));
        assert!(secret().is_none());
        declared.save(&store, Kind::Owner).await.unwrap();
        assert_eq!(json!(run.current().await.unwrap()), approved);
        // A renewal reaches the sessions that follow the next check.
        let renewal = operation("renewal");
        store
            .write_secret(
                &renewal,
                &declared.connection(1),
                WriteReason::Renewal,
                b"renewed-secret",
            )
            .await
            .unwrap();
        run.current().await.unwrap();
        assert_eq!(secret().unwrap()[&declared.secret_name], "renewed-secret");
        let revoke = operation("revoke");
        store
            .revoke_connection(&revoke, &declared.connection_id)
            .await
            .unwrap();
        // Even before the next check.
        assert!(secret().is_none());
        assert_eq!(json!(run.current().await.unwrap()), json!([]));
        assert!(secret().is_none());
        assert_eq!(json!(run.approved()), approved);

        for tool in ["", "read/all", "read*", "read all"] {
            let invalid = McpServer {
                read_tools: vec![tool.into()],
                ..declared.clone()
            };
            let error = invalid.save(&store, Kind::Owner).await.unwrap_err();
            assert_eq!(error.code(), "validation_failed", "{tool}");
        }
    }

    #[tokio::test]
    async fn a_modern_server_gives_every_page_to_the_connected_user() {
        let server = Server::start(|request| match request.called() {
            "server/discover" => discovery(request),
            "tools/list" if request.body["params"]["cursor"] == "next" => result(
                request,
                json!({ "resultType": "complete", "tools": [tool("write")] }),
            ),
            "tools/list" => result(
                request,
                json!({ "resultType": "complete", "tools": [tool("read")], "nextCursor": "next" }),
            ),
            other => panic!("{other}"),
        });
        let declared = server.declared(Protocol::Auto);
        let space = Space::new().await;
        space.write(&declared, 0, SECRET).await;
        assert!(declared.save(&space.store, Kind::Guest).await.is_err());
        declared.save(&space.store, Kind::Owner).await.unwrap();
        let id = declared.connection_id.clone();
        drop(declared);
        let space = space.restart().await;
        assert!(McpServer::load(&space.store, Kind::Guest, &id)
            .await
            .is_err());
        let declared = McpServer::load(&space.store, Kind::Owner, &id)
            .await
            .unwrap();
        assert_eq!(declared, server.declared(Protocol::Auto));
        let tools = server.read(&space.store, &declared).await.unwrap();
        assert_eq!(names(&tools), ["read", "write"]);
        assert_eq!(tools[0].description.as_deref(), Some("Demo"));
        assert_eq!(tools[0].input_schema["type"], "object");

        assert_eq!(
            server.called(),
            ["server/discover", "tools/list", "tools/list"]
        );
        for request in server.received() {
            assert_eq!((&*request.method, &*request.path), ("POST", "/mcp"));
            assert_eq!(
                request.header("authorization"),
                Some("Bearer synthetic-secret")
            );
            assert_eq!(request.header("mcp-protocol-version"), Some(MODERN_VERSION));
            assert_eq!(request.header("mcp-method"), Some(request.called()));
            assert_eq!(request.header("mcp-session-id"), None);
            let context = &request.body["params"]["_meta"];
            assert_eq!(
                context["io.modelcontextprotocol/protocolVersion"],
                MODERN_VERSION
            );
            assert_eq!(
                context["io.modelcontextprotocol/clientCapabilities"],
                json!({})
            );
        }

        // A renewed secret is used at the next reading, a revoked one never.
        space.write(&declared, 1, "renewed-secret").await;
        let space = space.restart().await;
        let declared = McpServer::load(&space.store, Kind::Owner, &id)
            .await
            .unwrap();
        server.read(&space.store, &declared).await.unwrap();
        let last = server.received().pop().unwrap();
        assert_eq!(last.header("authorization"), Some("Bearer renewed-secret"));
        let count = server.received().len();
        space
            .store
            .revoke_connection(&operation("revoke"), &declared.connection_id)
            .await
            .unwrap();
        let error = server.read(&space.store, &declared).await.unwrap_err();
        assert_eq!(error.code(), "CONNECTION_REAUTH_REQUIRED");
        let space = space.restart().await;
        assert_eq!(
            McpServer::load(&space.store, Kind::Owner, &id)
                .await
                .unwrap_err()
                .code(),
            "CONNECTION_REAUTH_REQUIRED"
        );
        assert_eq!(server.received().len(), count);
    }

    fn legacy(request: &Received) -> Vec<u8> {
        match request.called() {
            "server/discover" => http("400 Bad Request", "", ""),
            "initialize" => {
                let found = json!({ "protocolVersion": "2025-06-18", "capabilities": {} });
                let body = reply(request, ("result", found));
                let headers = "content-type: application/json\r\nmcp-session-id: session-demo\r\n";
                http("200 OK", headers, &body)
            }
            "notifications/initialized" => http("202 Accepted", "", ""),
            "tools/list" => {
                let body = format!(
                    ": wait\r\nid: 1\r\ndata:\r\n\r\nevent: message\r\ndata: {}\r\n\r\ndata: {}\n\n",
                    json!({ "jsonrpc": "2.0", "method": "notifications/message", "params": {} }),
                    reply(request, ("result", json!({ "tools": [tool("read")] }))),
                );
                http(
                    "200 OK",
                    "content-type: text/event-stream; charset=utf-8\r\n",
                    &body,
                )
            }
            "DELETE" => http("204 No Content", "", ""),
            other => panic!("{other}"),
        }
    }

    #[tokio::test]
    async fn a_legacy_server_keeps_one_session_until_its_end() {
        for protocol in [Protocol::Auto, Protocol::Legacy] {
            let server = Server::start(legacy);
            let declared = McpServer {
                delivery: SecretDelivery::Header("X-Demo-Key".into()),
                ..server.declared(protocol)
            };
            let space = Space::new().await;
            space.write(&declared, 0, SECRET).await;
            let tools = server.read(&space.store, &declared).await.unwrap();
            assert_eq!(names(&tools), ["read"]);
            let mut received = server.received();
            if protocol == Protocol::Auto {
                assert_eq!(received.remove(0).called(), "server/discover");
            }
            let called: Vec<_> = received.iter().map(Received::called).collect();
            assert_eq!(
                called,
                [
                    "initialize",
                    "notifications/initialized",
                    "tools/list",
                    "DELETE"
                ]
            );
            assert_eq!(
                received[0].body["params"]["protocolVersion"],
                LEGACY_VERSION
            );
            for (index, request) in received.iter().enumerate() {
                assert_eq!(request.header("x-demo-key"), Some(SECRET));
                assert_eq!(request.header("authorization"), None);
                let later = index > 0;
                assert_eq!(
                    request.header("mcp-session-id"),
                    later.then_some("session-demo")
                );
                assert_eq!(
                    request.header("mcp-protocol-version"),
                    later.then_some("2025-06-18")
                );
            }
        }
    }

    #[tokio::test]
    async fn only_clear_evidence_leads_to_the_older_protocol() {
        let unknown = |request: &Received| match request.called() {
            "server/discover" => error("200 OK", request, METHOD_NOT_FOUND),
            _ => legacy(request),
        };
        // Refusal of the official TypeScript SDK 1.x, without the identifier.
        let sdk = |request: &Received| match request.called() {
            "server/discover" => {
                let error = json!({ "code": -32000, "message": "Bad Request: Unsupported protocol version" });
                let body = json!({ "jsonrpc": "2.0", "id": null, "error": error });
                let headers = "content-type: application/json\r\n";
                http("400 Bad Request", headers, &body.to_string())
            }
            _ => legacy(request),
        };
        let space = Space::new().await;
        for server in [Server::start(unknown), Server::start(sdk)] {
            let declared = server.declared(Protocol::Auto);
            space.write(&declared, 0, SECRET).await;
            assert!(server.read(&space.store, &declared).await.is_ok());
        }

        let only_discovery = ["server/discover"];
        let (code, called) = refusal(&space, Protocol::Modern, unknown).await;
        assert_eq!(code, "mcp_protocol_unsupported");
        assert_eq!(called, only_discovery);
        type Reply = fn(&Received) -> Vec<u8>;
        let cases: [(&str, Reply); 11] = [
            ("mcp_protocol_unsupported", |request| {
                error("400 Bad Request", request, UNSUPPORTED_VERSION)
            }),
            ("mcp_protocol_unsupported", |request| {
                let found =
                    json!({ "resultType": "complete", "supportedVersions": ["2099-01-01"] });
                result(request, found)
            }),
            ("mcp_refused", |request| {
                error("400 Bad Request", request, -32020)
            }),
            ("CONNECTION_REAUTH_REQUIRED", |_| {
                http("401 Unauthorized", "", SECRET)
            }),
            ("mcp_refused", |_| http("403 Forbidden", "", SECRET)),
            ("mcp_refused", |_| http("404 Not Found", "", "")),
            ("mcp_unavailable", |_| http("429 Too Many Requests", "", "")),
            ("mcp_unavailable", |_| {
                http("503 Service Unavailable", "", "")
            }),
            ("mcp_response_invalid", |_| http("200 OK", "", "")),
            ("mcp_response_invalid", |_| {
                http("400 Bad Request", "content-type: text/html\r\n", SECRET)
            }),
            ("mcp_unavailable", |_| {
                http("200 OK", "content-type: text/event-stream\r\n", "")
            }),
        ];
        for (expected, reply) in cases {
            let (code, called) = refusal(&space, Protocol::Auto, reply).await;
            assert_eq!(code, expected);
            assert_eq!(called, only_discovery);
        }
    }

    #[tokio::test]
    async fn a_redirect_never_receives_the_secret() {
        let space = Space::new().await;
        for status in ["302 Found", "307 Temporary Redirect"] {
            // The same origin is refused too, as for a private call in Desktop.
            let (code, called) = refusal(&space, Protocol::Auto, move |_| {
                http(status, "location: /other\r\n", "")
            })
            .await;
            assert_eq!(code, "mcp_destination_forbidden");
            assert_eq!(called.len(), 1);
        }
    }

    #[tokio::test]
    async fn an_untrusted_certificate_stops_before_the_secret() {
        let server = Server::start(discovery);
        let declared = server.declared(Protocol::Auto);
        let space = Space::new().await;
        space.write(&declared, 0, SECRET).await;
        let (url, addresses) = (declared.url().unwrap(), [server.address]);
        let read = read_tools(&space.store, &declared, url, &addresses, Client::builder());
        assert_eq!(read.await.unwrap_err().code(), "mcp_unavailable");
        assert!(server.received().is_empty());
    }

    #[tokio::test]
    async fn an_unusable_catalogue_is_refused() {
        let space = Space::new().await;
        let listing = |page: Value| {
            move |request: &Received| match request.called() {
                "server/discover" => discovery(request),
                _ => result(request, page.clone()),
            }
        };
        let complete = |tools: Value| json!({ "resultType": "complete", "tools": tools });
        let pages = [
            complete(json!([tool("read"), tool("read")])),
            complete(json!([tool("")])),
            complete(json!([{ "name": "read" }])),
            complete(json!([{ "name": "read", "inputSchema": "none" }])),
            json!({ "resultType": "input_required", "tools": [] }),
            json!({ "tools": [] }),
        ];
        for page in pages {
            let (code, _) = refusal(&space, Protocol::Auto, listing(page)).await;
            assert_eq!(code, "mcp_response_invalid");
        }
        // A server that always has another page.
        let endless = json!({ "resultType": "complete", "tools": [], "nextCursor": "again" });
        let (code, called) = refusal(&space, Protocol::Auto, listing(endless)).await;
        assert_eq!(code, "mcp_response_invalid");
        assert_eq!(called.len(), 1 + MAX_PAGES);
        // An answer to another request.
        let (code, _) = refusal(&space, Protocol::Auto, |_| {
            let body = json!({ "jsonrpc": "2.0", "id": 99, "result": {} }).to_string();
            http("200 OK", "content-type: application/json\r\n", &body)
        })
        .await;
        assert_eq!(code, "mcp_response_invalid");
    }

    #[tokio::test]
    async fn a_response_is_limited_with_or_without_a_length() {
        let space = Space::new().await;
        for announced in [true, false] {
            let (code, _) = refusal(&space, Protocol::Auto, move |_| {
                let body = " ".repeat(MAX_PROBE + 1);
                let headers = "content-type: application/json\r\n";
                if announced {
                    return http("200 OK", headers, &body);
                }
                format!("HTTP/1.1 200 OK\r\nconnection: close\r\n{headers}\r\n{body}").into_bytes()
            })
            .await;
            assert_eq!(code, "mcp_response_invalid");
        }
        let mut events = Events::default();
        assert!((0..MAX_EVENT).all(|_| events.push(b':').is_ok()));
        assert!(events.push(b':').is_err());
    }

    #[test]
    fn a_name_must_only_lead_to_public_addresses() {
        let at = |address: &str| SocketAddr::new(address.parse().unwrap(), 443);
        let public = [at("8.8.8.8"), at("2606:4700::1111"), at("::ffff:8.8.8.8")];
        assert_eq!(only_public(public.to_vec()).unwrap(), public);
        for private in [
            "0.0.0.0",
            "10.0.0.1",
            "100.64.0.1",
            "127.0.0.1",
            "169.254.169.254",
            "172.16.0.1",
            "192.0.2.1",
            "192.168.1.1",
            "198.18.0.1",
            "224.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "::ffff:127.0.0.1",
            "64:ff9b::a00:1",
            "fc00::1",
            "fe80::1",
            "2001::1",
            "2001:db8::1",
            "2002:7f00:1::",
        ] {
            let error = only_public(vec![at("8.8.8.8"), at(private)]).unwrap_err();
            assert_eq!(error.code(), "mcp_destination_forbidden", "{private}");
        }
        assert!(only_public(Vec::new()).is_err());
    }
}
