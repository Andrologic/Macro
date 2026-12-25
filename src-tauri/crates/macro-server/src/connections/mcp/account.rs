//! Access given by the account of the user on a remote MCP server, with OAuth 2.1 as
//! the MCP specification uses it.
//!
//! The server of the user does every exchange: Desktop only opens a page and brings
//! back what the browser received. No token ever leaves this machine except towards
//! the addresses discovered here. Every request goes to a public address over HTTPS,
//! without redirect or proxy, like the rest of the parent module.
//!
//! Only public clients with PKCE are supported, registered by the service itself. A
//! service that needs a client created by hand is refused.
use super::{
    client, pinned_client, read_body, resolve, McpError, McpServer, SecretDelivery, SecretValue,
};
use crate::{
    connect::canonical::{canonical_json, encode_key, sha256_hex},
    connect::session::Secret,
    connections::{destination::destination, find, Operation, WriteReason},
    error::SpaceError,
    store::SpaceStore,
};
use reqwest::{header, Client, Method, StatusCode, Url};
use ring::digest::{digest, SHA256};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    net::SocketAddr,
    sync::Mutex as Locked,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex;
use zeroize::{Zeroize, Zeroizing};

/// For all the exchanges of one step.
const STEP_TIMEOUT: Duration = Duration::from_secs(20);
/// Time that a person has to accept in the browser.
const PENDING: Duration = Duration::from_secs(600);
const MAX_PENDING: usize = 16;
const MAX_ANSWER: usize = 256 * 1024;
const MAX_TEXT: usize = 8 * 1024;
/// Renewed this long before the end, so that a session starts with a usable token. A
/// token of less than ten minutes is renewed halfway, not before each action of a run.
const EARLY_MS: i64 = 5 * 60_000;

/// Right to renew an access while the person is away.
const OFFLINE: &str = "offline_access";

/// What the vault keeps for one account. Never shown nor logged.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Tokens {
    access: String,
    refresh: Option<String>,
    expires_at_ms: Option<i64>,
    /// Instead of [`EARLY_MS`], for a token that lives too briefly for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    early_ms: Option<i64>,
    client_id: String,
    token_endpoint: String,
    resource: String,
}

impl Drop for Tokens {
    fn drop(&mut self) {
        self.access.zeroize();
        self.refresh.zeroize();
    }
}

impl Tokens {
    fn read(secret: &SecretValue) -> Result<Self, McpError> {
        // Not tokens: the account must be connected again.
        serde_json::from_slice(secret.expose()).map_err(|_| SpaceError::ReauthRequired.into())
    }

    fn sealed(&self) -> Result<Zeroizing<Vec<u8>>, McpError> {
        let bytes = serde_json::to_vec(self).map_err(|_| McpError::InvalidResponse)?;
        let bytes = Zeroizing::new(bytes);
        (bytes.len() <= crate::vault::MAX_VALUE)
            .then_some(bytes)
            .ok_or(McpError::InvalidResponse)
    }

    /// Read the answer of a token endpoint.
    fn update(&mut self, answer: &Value, now: i64) -> Result<(), McpError> {
        let kind = answer["token_type"].as_str().unwrap_or_default();
        let token = |name: &str| {
            answer[name].as_str().filter(|value| {
                (1..=MAX_TEXT).contains(&value.len())
                    && value.bytes().all(|byte| byte.is_ascii_graphic())
            })
        };
        let access = token("access_token").filter(|_| kind.eq_ignore_ascii_case("bearer"));
        self.access.zeroize();
        self.access = access.ok_or(McpError::InvalidResponse)?.to_owned();
        // A service that rotates nothing keeps the former one valid.
        if let Some(refresh) = token("refresh_token") {
            self.refresh.zeroize();
            self.refresh = Some(refresh.to_owned());
        }
        let seconds = answer["expires_in"].as_i64().filter(|seconds| *seconds > 0);
        let lifetime = seconds.map(|seconds| seconds.saturating_mul(1000));
        self.expires_at_ms = lifetime.map(|lifetime| now.saturating_add(lifetime));
        self.early_ms = lifetime
            .map(|lifetime| lifetime / 2)
            .filter(|half| *half < EARLY_MS);
        Ok(())
    }

    /// When a session should no longer start with this token.
    fn renewal_ms(&self) -> Option<i64> {
        let early = self.early_ms.unwrap_or(EARLY_MS);
        self.expires_at_ms.map(|end| end.saturating_sub(early))
    }
}

/// One authorization that waits for its person. It is lost with the process.
struct Pending {
    binding: String,
    state: String,
    verifier: Zeroizing<String>,
    redirect: String,
    issuer: String,
    until: Instant,
    /// Filled once with the answer of the browser, then with the tokens. A command
    /// repeated after a slow exchange finds them instead of using the code twice.
    exchanged: Option<([u8; 32], Zeroizing<Vec<u8>>)>,
    tokens: Tokens,
}

/// Page to open, and the end of its validity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Page {
    pub url: String,
    pub expires_at_ms: i64,
}

/// Authorizations in progress of one space, by connection.
#[derive(Default)]
pub(crate) struct Accounts {
    pending: Mutex<BTreeMap<String, Pending>>,
    web: Web,
}

impl Accounts {
    /// Find how the service authorizes an account, and prepare the page to open.
    /// Nothing is stored. A new page replaces the former one of this connection.
    pub async fn begin(&self, server: &McpServer, redirect: &str) -> Result<Page, McpError> {
        if server.delivery != SecretDelivery::Account || !server.is_valid() {
            return Err(McpError::InvalidDeclaration);
        }
        let mut pending = self.pending.lock().await;
        pending.retain(|_, waiting| waiting.until > Instant::now());
        if pending.len() >= MAX_PENDING && !pending.contains_key(&server.connection_id) {
            return Err(McpError::Unavailable);
        }
        let found = tokio::time::timeout(STEP_TIMEOUT, self.discover(server, redirect));
        let (found, client_id) = found.await.map_err(|_| McpError::Unavailable)??;
        let random = || Secret::generate().map_err(|_| McpError::Unavailable);
        let (state, verifier) = (random()?, random()?);
        let challenge = encode_key(digest(&SHA256, verifier.expose().as_bytes()).as_ref());
        let mut url = found.authorization;
        {
            let mut query = url.query_pairs_mut();
            query
                .append_pair("response_type", "code")
                .append_pair("client_id", &client_id)
                .append_pair("redirect_uri", redirect)
                .append_pair("state", state.expose())
                .append_pair("code_challenge", &challenge)
                .append_pair("code_challenge_method", "S256")
                .append_pair("resource", &found.resource);
            // Only what the service itself asked for, never all it could give.
            if let Some(scope) = &found.scope {
                query.append_pair("scope", scope);
                // Required to be renewed without the person (OpenID Connect Core, 11).
                if named(scope, OFFLINE) {
                    query.append_pair("prompt", "consent");
                }
            }
        }
        if url.as_str().len() > MAX_TEXT {
            return Err(McpError::InvalidResponse);
        }
        let waiting = Pending {
            binding: server.binding_sha256(),
            state: state.expose().to_owned(),
            verifier: Zeroizing::new(verifier.expose().to_owned()),
            redirect: redirect.to_owned(),
            issuer: found.issuer,
            until: Instant::now() + PENDING,
            exchanged: None,
            tokens: Tokens {
                access: String::new(),
                refresh: None,
                expires_at_ms: None,
                early_ms: None,
                client_id,
                token_endpoint: found.token,
                resource: found.resource,
            },
        };
        pending.insert(server.connection_id.clone(), waiting);
        Ok(Page {
            url: url.into(),
            expires_at_ms: now_ms() + PENDING.as_millis() as i64,
        })
    }

    /// Exchange what the browser received for the value to keep in the vault.
    pub async fn finish(
        &self,
        server: &McpServer,
        returned: &[u8],
    ) -> Result<Zeroizing<Vec<u8>>, McpError> {
        let mut pending = self.pending.lock().await;
        let waiting = pending
            .get_mut(&server.connection_id)
            .filter(|it| it.until > Instant::now() && it.binding == server.binding_sha256())
            .ok_or(McpError::Unauthorized)?;
        let mut seen = [0; 32];
        seen.copy_from_slice(digest(&SHA256, returned).as_ref());
        if let Some((known, tokens)) = &waiting.exchanged {
            let same = *known == seen;
            return same.then(|| tokens.clone()).ok_or(McpError::Unauthorized);
        }
        let answer = pairs(returned).ok_or(McpError::Unauthorized)?;
        let one = |name: &str| {
            let mut values = answer.iter().filter(|(key, _)| key == name);
            let value = values.next().map(|(_, value)| value.as_str());
            value.filter(|_| values.next().is_none())
        };
        // Another page, or another service, cannot answer for this one (RFC 9207).
        let issued = !answer.iter().any(|(key, _)| key == "iss")
            || one("iss") == Some(waiting.issuer.as_str());
        if one("state") != Some(waiting.state.as_str()) || !issued {
            return Err(McpError::Unauthorized);
        }
        // Refused by the person, or already used: a new page is needed.
        let mut waiting = pending
            .remove(&server.connection_id)
            .ok_or(McpError::Unauthorized)?;
        let code = one("code").ok_or(McpError::Unauthorized)?;
        let tokens = &mut waiting.tokens;
        let form = [
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", waiting.redirect.as_str()),
            ("client_id", tokens.client_id.as_str()),
            ("code_verifier", waiting.verifier.as_str()),
            ("resource", tokens.resource.as_str()),
        ];
        let answer = self.web.token(&tokens.token_endpoint, &form).await?;
        tokens.update(&answer, now_ms())?;
        let sealed = tokens.sealed()?;
        waiting.exchanged = Some((seen, sealed.clone()));
        pending.insert(server.connection_id.clone(), waiting);
        Ok(sealed)
    }

    /// Forget the tokens once the vault has them.
    pub async fn forget(&self, connection: &str) {
        self.pending.lock().await.remove(connection);
    }

    /// Read what the service and its login publish. Nothing is registered.
    async fn login(&self, server: &McpServer) -> Result<Login, McpError> {
        let service = server.url().ok_or(McpError::InvalidDeclaration)?;
        let challenge = self.web.challenge(&service).await?;
        let mut described = Vec::new();
        if let Some(named) = challenge.metadata {
            let same = Url::parse(&named).is_ok_and(|url| url.origin() == service.origin());
            if !same {
                return Err(McpError::InvalidResponse);
            }
            described.push(named);
        } else {
            described.push(well_known(&service, "oauth-protected-resource"));
            described.push(well_known(&at_root(&service), "oauth-protected-resource"));
        }
        let resource = self.web.first(&described).await?;
        let name = resource["resource"].as_str().unwrap_or_default();
        let issuer = resource["authorization_servers"][0]
            .as_str()
            .unwrap_or_default();
        if !covers(name, &service) || !destination(issuer, false) {
            return Err(McpError::InvalidResponse);
        }
        let parsed = Url::parse(issuer).map_err(|_| McpError::InvalidResponse)?;
        let direct = issuer.trim_end_matches('/');
        let login = self
            .web
            .first(&[
                well_known(&parsed, "oauth-authorization-server"),
                well_known(&parsed, "openid-configuration"),
                format!("{direct}/.well-known/openid-configuration"),
            ])
            .await?;
        let field = |name: &str| login[name].as_str().unwrap_or_default();
        let listed = |name: &str, value: &str| {
            let list = login[name].as_array();
            list.is_some_and(|list| list.iter().any(|item| item == value))
        };
        if field("issuer") != issuer {
            return Err(McpError::InvalidResponse);
        }
        // Without PKCE, another program of the computer could use the code.
        let public_client = login["token_endpoint_auth_methods_supported"].is_null()
            || listed("token_endpoint_auth_methods_supported", "none");
        if !listed("code_challenge_methods_supported", "S256")
            || !public_client
            || field("registration_endpoint").is_empty()
        {
            return Err(McpError::ProtocolUnsupported);
        }
        let token = field("token_endpoint");
        let page = Url::parse(field("authorization_endpoint"))
            .ok()
            .filter(|url| {
                url.scheme() == "https"
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.fragment().is_none()
            });
        let authorization = page.ok_or(McpError::InvalidResponse)?;
        if !destination(token, false) {
            return Err(McpError::InvalidResponse);
        }
        // Some authorities only give a renewable access when asked for it. Without a
        // scope from the service, naming this one would replace its default ones.
        let scope = challenge.scope.map(|scope| {
            if listed("scopes_supported", OFFLINE) && !named(&scope, OFFLINE) {
                format!("{scope} {OFFLINE}")
            } else {
                scope
            }
        });
        Ok(Login {
            issuer: issuer.to_owned(),
            authorization,
            token: token.to_owned(),
            registration: field("registration_endpoint").to_owned(),
            resource: name.to_owned(),
            scope,
        })
    }

    async fn discover(
        &self,
        server: &McpServer,
        redirect: &str,
    ) -> Result<(Login, String), McpError> {
        let login = self.login(server).await?;
        let client = json!({
            "client_name": "Macro Server", "redirect_uris": [redirect],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"], "token_endpoint_auth_method": "none",
            // The browser returns to the loopback of a computer, not to a website.
            "application_type": "native",
        });
        let registered = self.web.register(&login.registration, &client).await?;
        let method = &registered["token_endpoint_auth_method"];
        let client_id = registered["client_id"]
            .as_str()
            .filter(|id| (1..=2048).contains(&id.len()) && !id.chars().any(char::is_control))
            .ok_or(McpError::InvalidResponse)?;
        if !method.is_null() && method != "none" {
            return Err(McpError::ProtocolUnsupported);
        }
        Ok((login, client_id.to_owned()))
    }
}

/// Login of a service, as its metadata describe it.
struct Login {
    issuer: String,
    authorization: Url,
    token: String,
    registration: String,
    resource: String,
    scope: Option<String>,
}

fn named(scope: &str, name: &str) -> bool {
    scope.split(' ').any(|known| known == name)
}

/// The resource is the service, or a parent path on the same origin.
fn covers(resource: &str, service: &Url) -> bool {
    let Ok(url) = Url::parse(resource) else {
        return false;
    };
    let parent = url.path().trim_end_matches('/');
    let rest = service.path().strip_prefix(parent);
    destination(resource, false)
        && url.origin() == service.origin()
        && rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

fn at_root(url: &Url) -> Url {
    let mut root = url.clone();
    root.set_path("/");
    root
}

/// Metadata of an address, placed before its path (RFC 8414 and RFC 9728).
fn well_known(url: &Url, name: &str) -> String {
    let mut place = url.clone();
    let path = url.path().trim_end_matches('/');
    place.set_path(&format!("/.well-known/{name}{path}"));
    place.into()
}

/// One renewal at a time: a service that rotates its tokens accepts each one once.
static RENEWING: Mutex<()> = Mutex::const_new(());

/// Token of a session, with the instant before which it must be read again.
pub(super) struct Access {
    pub generation: i64,
    pub token: SecretValue,
    pub until_ms: Option<i64>,
}

/// Secret to present now. For an account, renew the token first if it ends soon.
pub(super) async fn access(store: &SpaceStore, server: &McpServer) -> Result<Access, McpError> {
    access_with(store, server, &Web::default(), now_ms()).await
}

async fn access_with(
    store: &SpaceStore,
    server: &McpServer,
    web: &Web,
    now: i64,
) -> Result<Access, McpError> {
    let (generation, secret) = current(store, server).await?;
    if server.delivery != SecretDelivery::Account {
        return Ok(Access {
            generation,
            token: secret,
            until_ms: None,
        });
    }
    let ready = |generation, tokens: &Tokens| Access {
        generation,
        token: SecretValue::from_adapter(tokens.access.as_bytes()),
        until_ms: tokens.renewal_ms(),
    };
    let fresh = |tokens: &Tokens| tokens.renewal_ms().is_none_or(|end| now < end);
    let tokens = Tokens::read(&secret)?;
    if fresh(&tokens) {
        return Ok(ready(generation, &tokens));
    }
    let _one = RENEWING.lock().await;
    // Another run may have renewed it, or the user revoked it.
    let (generation, secret) = current(store, server).await?;
    let mut tokens = Tokens::read(&secret)?;
    if fresh(&tokens) {
        return Ok(ready(generation, &tokens));
    }
    match renew(store, server, web, generation, &mut tokens, now).await {
        Ok(()) => Ok(ready(generation + 1, &tokens)),
        // The service does not answer, but the token still has a few minutes.
        Err(McpError::Unavailable) if tokens.expires_at_ms.is_some_and(|end| now < end) => {
            Ok(Access {
                // Tried again soon, but not at each action of the run.
                until_ms: Some(now + 30_000),
                ..ready(generation, &tokens)
            })
        }
        Err(error) => Err(error),
    }
}

async fn renew(
    store: &SpaceStore,
    server: &McpServer,
    web: &Web,
    generation: i64,
    tokens: &mut Tokens,
    now: i64,
) -> Result<(), McpError> {
    let answer = {
        let Some(refresh) = &tokens.refresh else {
            return expired(store, server, generation).await;
        };
        let form = [
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh.as_str()),
            ("client_id", tokens.client_id.as_str()),
            ("resource", tokens.resource.as_str()),
        ];
        web.token(&tokens.token_endpoint, &form).await
    };
    let answer = match answer {
        Err(McpError::Unauthorized) => return expired(store, server, generation).await,
        answer => answer?,
    };
    tokens.update(&answer, now)?;
    let id = Secret::generate().map_err(|_| McpError::Unavailable)?;
    let params = json!(["connections.account/1", server.connection_id, generation]);
    let params = canonical_json(&params).map_err(|_| McpError::InvalidDeclaration)?;
    let operation = Operation {
        id: format!("account/{}", id.expose()),
        actor: "space".into(),
        params_sha256: sha256_hex(params.as_bytes()),
    };
    // Refused if the connection was revoked or replaced meanwhile.
    let connection = server.connection(generation);
    let written = store
        .write_secret(
            &operation,
            &connection,
            WriteReason::Renewal,
            &tokens.sealed()?,
        )
        .await?;
    written
        .succeeded
        .then_some(())
        .ok_or_else(|| SpaceError::VaultUnavailable.into())
}

/// The service ended this access: show it, so that the user connects again.
async fn expired(store: &SpaceStore, server: &McpServer, generation: i64) -> Result<(), McpError> {
    sqlx::query(
        "UPDATE server_connections SET state = 'reauth_required'
         WHERE connection_id = ? AND generation = ? AND state = 'active'
           AND pending_generation IS NULL",
    )
    .bind(&server.connection_id)
    .bind(generation)
    .execute(store.pool())
    .await?;
    Err(SpaceError::ReauthRequired.into())
}

async fn current(store: &SpaceStore, server: &McpServer) -> Result<(i64, SecretValue), McpError> {
    let found = find(&mut *store.pool().acquire().await?, &server.connection_id)
        .await?
        .ok_or(SpaceError::ReauthRequired)?;
    // Checks the state, the class, the binding and the generation.
    let secret = store
        .read_secret(&server.connection(found.generation))
        .await?;
    Ok((found.generation, secret))
}

struct Challenge {
    metadata: Option<String>,
    scope: Option<String>,
}

/// Exchanges with one address at a time, which nothing else can choose.
#[derive(Default)]
struct Web {
    /// Local service and its certificate, only for the tests of this module.
    local: Locked<Option<(SocketAddr, Vec<u8>)>>,
}

impl Web {
    async fn client(&self, url: &Url) -> Result<Client, McpError> {
        let local = self
            .local
            .lock()
            .map_err(|_| McpError::Unavailable)?
            .clone();
        #[cfg(test)]
        let local = local.or_else(super::live::services);
        if let Some((address, authority)) = local.filter(|_| cfg!(test)) {
            let authority = reqwest::Certificate::from_pem(&authority);
            let authority = authority.map_err(|_| McpError::Unavailable)?;
            let builder = Client::builder().add_root_certificate(authority);
            let host = url.host_str().ok_or(McpError::InvalidDeclaration)?;
            return pinned_client(host, &[address], builder);
        }
        client(url, &resolve(url).await?, Client::builder())
    }

    async fn send(
        &self,
        method: Method,
        address: &str,
        body: Option<(&'static str, String)>,
    ) -> Result<reqwest::Response, McpError> {
        if !destination(address, false) {
            return Err(McpError::InvalidResponse);
        }
        let url = Url::parse(address).map_err(|_| McpError::InvalidResponse)?;
        let request = self
            .client(&url)
            .await?
            .request(method, url)
            .timeout(STEP_TIMEOUT)
            .header(header::ACCEPT, "application/json, text/event-stream");
        let request = match body {
            Some((kind, body)) => request.header(header::CONTENT_TYPE, kind).body(body),
            None => request,
        };
        let answer = request.send().await.map_err(|_| McpError::Unavailable)?;
        match answer.status() {
            StatusCode::TOO_MANY_REQUESTS => Err(McpError::Unavailable),
            status if status.is_server_error() => Err(McpError::Unavailable),
            status if status.is_redirection() => Err(McpError::DestinationForbidden),
            _ => Ok(answer),
        }
    }

    /// What the service asks for when nobody is identified. It must refuse: another
    /// answer means that it needs no account.
    async fn challenge(&self, service: &Url) -> Result<Challenge, McpError> {
        let hello = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": super::LEGACY_VERSION, "capabilities": {},
            "clientInfo": super::client_info(),
        }});
        let body = Some(("application/json", hello.to_string()));
        let answer = self.send(Method::POST, service.as_str(), body).await?;
        if answer.status() != StatusCode::UNAUTHORIZED {
            return Err(McpError::ProtocolUnsupported);
        }
        let values = answer.headers().get_all(header::WWW_AUTHENTICATE);
        let bearer = values
            .iter()
            .filter_map(|value| value.to_str().ok())
            .find(|value| value.len() > 6 && value[..6].eq_ignore_ascii_case("bearer"));
        let named = |name| bearer.and_then(|value| parameter(value, name));
        Ok(Challenge {
            metadata: named("resource_metadata"),
            scope: named("scope").filter(|scope| {
                scope.len() <= 1024
                    && !scope.trim().is_empty()
                    && scope.bytes().all(|b| b == b' ' || b.is_ascii_graphic())
            }),
        })
    }

    /// First of these documents that exists.
    async fn first(&self, addresses: &[String]) -> Result<Value, McpError> {
        for address in addresses {
            let answer = self.send(Method::GET, address, None).await?;
            if answer.status().is_success() {
                return document(answer).await;
            }
        }
        Err(McpError::ProtocolUnsupported)
    }

    async fn register(&self, address: &str, client: &Value) -> Result<Value, McpError> {
        let body = Some(("application/json", client.to_string()));
        let answer = self.send(Method::POST, address, body).await?;
        if !answer.status().is_success() {
            return Err(McpError::Refused);
        }
        document(answer).await
    }

    /// `Unauthorized` when the service will never accept this code or token.
    async fn token(&self, address: &str, form: &[(&str, &str)]) -> Result<Value, McpError> {
        let body = Some(("application/x-www-form-urlencoded", encoded(form)?));
        let answer = self.send(Method::POST, address, body).await?;
        let accepted = answer.status().is_success();
        let answer = document(answer).await;
        if accepted {
            return answer;
        }
        let ended = answer.is_ok_and(|answer| {
            ["invalid_grant", "invalid_client", "unauthorized_client"]
                .iter()
                .any(|code| answer["error"] == *code)
        });
        Err(if ended {
            McpError::Unauthorized
        } else {
            McpError::Refused
        })
    }
}

/// Fields of a query, as a browser received them.
fn pairs(query: &[u8]) -> Option<Vec<(String, String)>> {
    let mut url = Url::parse("https://macro.invalid/").ok()?;
    url.set_query(Some(std::str::from_utf8(query).ok()?));
    Some(url.query_pairs().into_owned().collect())
}

fn encoded(form: &[(&str, &str)]) -> Result<String, McpError> {
    let mut url = Url::parse("https://macro.invalid/").map_err(|_| McpError::InvalidDeclaration)?;
    url.query_pairs_mut().extend_pairs(form);
    Ok(url.query().unwrap_or_default().to_owned())
}

async fn document(answer: reqwest::Response) -> Result<Value, McpError> {
    let body = Zeroizing::new(read_body(answer, MAX_ANSWER).await?);
    serde_json::from_slice(&body)
        .ok()
        .filter(Value::is_object)
        .ok_or(McpError::InvalidResponse)
}

/// Quoted parameter of a challenge. An escaped or repeated one is not understood.
fn parameter(challenge: &str, name: &str) -> Option<String> {
    let start = format!("{name}=\"");
    let mut parts = challenge.split(&start);
    let before = parts.next()?;
    let value = parts.next()?.split('"').next()?;
    let alone = before.ends_with([' ', ',']) && parts.next().is_none() && !value.contains('\\');
    alone.then(|| value.to_owned())
}

pub(super) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}

#[cfg(test)]
pub(super) async fn access_at(
    store: &SpaceStore,
    server: &McpServer,
    now: i64,
) -> Result<Access, McpError> {
    access_with(store, server, &Web::default(), now).await
}

/// The person withdraws the access in their account, on the side of the service.
#[cfg(test)]
pub(crate) async fn end_at_authority(tokens: &Value) {
    let text = |name: &str| tokens[name].as_str().unwrap();
    let form = [
        ("token", text("refresh")),
        ("client_id", text("client_id")),
        ("token_type_hint", "refresh_token"),
    ];
    let body = Some(("application/x-www-form-urlencoded", encoded(&form).unwrap()));
    let address = format!("{}/revocation", text("token_endpoint"));
    let answer = Web::default().send(Method::POST, &address, body).await;
    assert!(answer.unwrap().status().is_success());
}

#[cfg(test)]
mod tests;
