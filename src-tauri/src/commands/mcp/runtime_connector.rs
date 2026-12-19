use super::interaction::McpElicitationPrompt;
use super::modern_adapter::{
    McpModernProbeOutcome, McpModernToolCallOutcome, RmcpModernStdioClient,
};
use super::oauth::load_oauth_token_provider;
use super::rmcp_adapter::{RmcpLegacyStdioClient, RmcpStdioServerConfig};
use super::runtime::{
    McpAuthorityGuard, McpConnectedSession, McpConnectionRequest, McpConnector, McpFuture,
    McpOperationCancellation, McpRuntimeError, McpSession,
};
use super::stdio::resolve_stdio_transport_async;
use super::streamable_http::{
    probe_modern_era, user_header_map, validate_endpoint, GuardedStreamableHttpClient,
    HttpEraProbeOutcome, RmcpLegacyHttpClient, RmcpModernHttpClient, ValidatedEndpoint,
};
use super::types::{
    McpCallToolResponse, McpProtocolEra, McpProtocolMode, McpRuntimeKey, McpRuntimeSelector,
    McpServerDto, McpToolDto, McpTransportDto,
};
use crate::config::{
    self, ConfigDocumentKind, McpAuthorization, McpProtocolMode as ConfigProtocolMode,
    McpServerDefinition, McpTransport,
};
use crate::secrets;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use url::Url;

use super::ids::{
    build_mcp_env_secret_id, build_mcp_oauth_client_secret_id, parse_mcp_env_secret_ref,
    parse_mcp_oauth_client_secret_ref,
};

const MAX_TOOLS_LIST_PAGES: usize = 100;
const MAX_TOOLS_CATALOG_BYTES: usize = 16 * 1024 * 1024;
const MAX_REQUEST_STATE_BYTES: usize = 128 * 1024;
const MIN_STARTUP_TIMEOUT_MS: u32 = 1_000;
const MAX_STARTUP_TIMEOUT_MS: u32 = 300_000;
const MIN_OPERATION_TIMEOUT_MS: u32 = 1_000;
const MAX_OPERATION_TIMEOUT_MS: u32 = 600_000;
const MIN_PROBE_TIMEOUT_MS: u32 = 500;
const MAX_PROBE_TIMEOUT_MS: u32 = 15_000;

#[derive(Default)]
pub(crate) struct ConfiguredMcpConnector {
    manager: Option<config::ConfigManager>,
}

impl ConfiguredMcpConnector {
    fn manager(&self) -> Result<&config::ConfigManager, McpRuntimeError> {
        self.manager
            .as_ref()
            .or_else(|| config::runtime_config_manager())
            .ok_or_else(|| {
                runtime_error(
                    "MCP_RUNTIME_CONFIG_UNAVAILABLE",
                    "The Macro configuration manager is unavailable.",
                )
            })
    }

    #[cfg(test)]
    pub(super) fn with_config_manager(manager: config::ConfigManager) -> Self {
        Self {
            manager: Some(manager),
        }
    }
}

impl McpConnector for ConfiguredMcpConnector {
    fn configuration_changes(&self) -> Option<tokio::sync::watch::Receiver<u64>> {
        self.manager()
            .ok()
            .map(|manager| manager.subscribe_mcp_configuration_changes())
    }

    fn acquire_authority<'a>(&'a self) -> McpFuture<'a, Option<McpAuthorityGuard>> {
        Box::pin(async move {
            let manager = self.manager()?;
            let guard = manager.lock_mcp_runtime_configuration().await;
            Ok(Some(Box::new(guard) as McpAuthorityGuard))
        })
    }

    fn config_fingerprint<'a>(&'a self, selector: &'a McpRuntimeSelector) -> McpFuture<'a, String> {
        Box::pin(async move {
            let key = McpRuntimeKey {
                server_id: selector.server_id.clone(),
                project_id: None,
                project_ids: selector.project_ids.clone(),
                config_generation: 0,
            };
            let definition = resolve_server_definition_with_manager(self.manager()?, &key).await?;
            if definition.enabled != Some(true) {
                return Err(runtime_error(
                    "MCP_RUNTIME_SERVER_DISABLED",
                    format!("MCP server '{}' is disabled.", key.server_id),
                ));
            }
            match &definition.transport {
                McpTransport::StreamableHttp { .. } => {
                    // Fingerprints stay DNS-free: they cover the normalized
                    // URL, its origin and hashed resolved header values.
                    let server_id = key.server_id.clone();
                    let secrets_definition = definition.clone();
                    let input = secret_work(move || {
                        http_transport_fingerprint_input(&server_id, &secrets_definition)
                    })
                    .await?;
                    Ok(http_config_fingerprint(&definition, &input))
                }
                _ => {
                    let server = definition_to_dto(&key.server_id, &definition);
                    let (command, args, env) = resolve_stdio_transport_async(&server)
                        .await
                        .map_err(|error| {
                            runtime_error("MCP_RUNTIME_CONFIG_INVALID", error.message)
                        })?;
                    stdio_config_fingerprint(&definition, &command, &args, &env)
                }
            }
        })
    }

    fn connect<'a>(
        &'a self,
        request: &'a McpConnectionRequest,
    ) -> McpFuture<'a, McpConnectedSession> {
        Box::pin(async move {
            let definition =
                resolve_server_definition_with_manager(self.manager()?, &request.key).await?;
            if definition.enabled != Some(true) {
                return Err(runtime_error(
                    "MCP_RUNTIME_SERVER_DISABLED",
                    format!("MCP server '{}' is disabled.", request.key.server_id),
                ));
            }

            // Imported configurations predate the protocol field and must stay
            // legacy. Once a protocol object exists, an omitted mode means auto.
            let requested_mode = definition
                .protocol
                .as_ref()
                .map(|protocol| protocol.mode.unwrap_or(ConfigProtocolMode::Auto))
                .unwrap_or(ConfigProtocolMode::Legacy);

            let startup_timeout = validated_timeout(
                "startupTimeoutMs",
                definition.startup_timeout_ms,
                MIN_STARTUP_TIMEOUT_MS,
                MAX_STARTUP_TIMEOUT_MS,
            )?;
            let operation_timeout = validated_timeout(
                "operationTimeoutMs",
                definition.operation_timeout_ms,
                MIN_OPERATION_TIMEOUT_MS,
                MAX_OPERATION_TIMEOUT_MS,
            )?;
            let disabled_tools = definition.disabled_tools.clone().unwrap_or_default();

            let (session, negotiated_era, negotiated_protocol_version, decision_reason) =
                match &definition.transport {
                    McpTransport::StreamableHttp { .. } => {
                        let transport = resolve_http_transport(&request.key, &definition).await?;
                        let actual_fingerprint =
                            http_config_fingerprint(&definition, &transport.fingerprint_input());
                        if actual_fingerprint != request.config_fingerprint {
                            return Err(runtime_error(
                                "MCP_RUNTIME_CONFIG_CHANGED",
                                format!(
                                    "MCP server '{}' changed while its connection was being prepared; retry the connection.",
                                    request.key.server_id
                                ),
                            ));
                        }
                        connect_http_transport(
                            &request.key.server_id,
                            &definition,
                            transport,
                            requested_mode,
                            startup_timeout,
                            operation_timeout,
                            disabled_tools,
                        )
                        .await?
                    }
                    _ => {
                        let server = definition_to_dto(&request.key.server_id, &definition);
                        let (command, args, env) = resolve_stdio_transport_async(&server)
                            .await
                            .map_err(|error| {
                                runtime_error("MCP_RUNTIME_CONFIG_INVALID", error.message)
                            })?;
                        let actual_fingerprint =
                            stdio_config_fingerprint(&definition, &command, &args, &env)?;
                        if actual_fingerprint != request.config_fingerprint {
                            return Err(runtime_error(
                                "MCP_RUNTIME_CONFIG_CHANGED",
                                format!(
                                    "MCP server '{}' changed while its connection was being prepared; retry the connection.",
                                    request.key.server_id
                                ),
                            ));
                        }
                        let base_config = RmcpStdioServerConfig {
                            server_id: request.key.server_id.clone(),
                            server_name: server.name,
                            command,
                            args,
                            env,
                            startup_timeout,
                            operation_timeout,
                        };
                        connect_stdio_transport(
                            &base_config,
                            requested_mode,
                            &definition,
                            disabled_tools,
                        )
                        .await?
                    }
                };

            Ok(McpConnectedSession {
                session,
                requested_protocol_mode: Some(map_protocol_mode(requested_mode)),
                negotiated_era: Some(negotiated_era),
                negotiated_protocol_version: Some(negotiated_protocol_version),
                protocol_decision_reason: Some(decision_reason),
                max_concurrent_operations: definition
                    .max_concurrent_operations
                    .unwrap_or(1)
                    .clamp(1, 16) as usize,
            })
        })
    }
}

/// Resolves one remote header value, accepting server-scoped secret
/// references (`macro-secret://mcp-env/<server>/<KEY>`) that the previous
/// build refused outright (plan Lot E).
fn resolve_remote_header_value(
    server_id: &str,
    name: &str,
    value: &str,
) -> Result<String, McpRuntimeError> {
    if let Some((secret_server_id, secret_key)) = parse_mcp_env_secret_ref(value) {
        if secret_server_id != server_id || !secret_key.eq_ignore_ascii_case(name.trim()) {
            return Err(runtime_error(
                "MCP_RUNTIME_CONFIG_INVALID",
                format!(
                    "MCP header '{name}' must reference a secret scoped to the same server and header name."
                ),
            ));
        }
        let secret_id = build_mcp_env_secret_id(secret_server_id, secret_key);
        let secret = secrets::get_api_key(&secret_id).map_err(|error| {
            runtime_error(
                "MCP_RUNTIME_SECRETS_UNAVAILABLE",
                format!("Failed to read MCP header secret '{secret_id}': {error}"),
            )
        })?;
        secret.ok_or_else(|| {
            runtime_error(
                "MCP_RUNTIME_CONFIG_INVALID",
                format!("MCP header secret '{secret_id}' is missing."),
            )
        })
    } else if value.starts_with("macro-secret://") {
        Err(runtime_error(
            "MCP_RUNTIME_CONFIG_INVALID",
            format!("MCP header reference for '{name}' is malformed."),
        ))
    } else {
        Ok(value.to_string())
    }
}

async fn secret_work<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T, McpRuntimeError> + Send + 'static,
) -> Result<T, McpRuntimeError> {
    secrets::blocking::run(operation).await.map_err(|_| {
        runtime_error(
            "MCP_RUNTIME_SECRETS_UNAVAILABLE",
            "The MCP secret operation owner is unavailable.",
        )
    })?
}

pub(crate) async fn resolve_oauth_settings_async(
    server_id: &str,
    definition: &McpServerDefinition,
) -> Result<Option<ResolvedOAuthSettings>, McpRuntimeError> {
    let (server_id, definition) = (server_id.to_owned(), definition.clone());
    secret_work(move || resolve_oauth_settings(&server_id, &definition)).await
}

pub(crate) struct ResolvedOAuthSettings {
    pub(crate) client_id: Option<String>,
    pub(crate) client_secret: Option<String>,
    pub(crate) client_metadata_url: Option<String>,
    pub(crate) scopes: Vec<String>,
}

pub(crate) fn resolve_oauth_settings(
    server_id: &str,
    definition: &McpServerDefinition,
) -> Result<Option<ResolvedOAuthSettings>, McpRuntimeError> {
    let Some(McpAuthorization::OAuth {
        client_id,
        client_secret_ref,
        client_metadata_url,
        scopes,
        ..
    }) = &definition.authorization
    else {
        return Ok(None);
    };
    let client_secret = match client_secret_ref {
        Some(reference) => {
            let reference_server =
                parse_mcp_oauth_client_secret_ref(reference).ok_or_else(|| {
                    runtime_error(
                        "MCP_RUNTIME_CONFIG_INVALID",
                        "The MCP OAuth client secret reference is malformed.",
                    )
                })?;
            if reference_server != server_id || client_id.is_none() {
                return Err(runtime_error(
                    "MCP_RUNTIME_CONFIG_INVALID",
                    "The MCP OAuth client secret must target this server and a pre-registered client.",
                ));
            }
            secrets::get_api_key(&build_mcp_oauth_client_secret_id(reference_server))
                .map_err(|_| {
                    runtime_error(
                        "MCP_RUNTIME_SECRETS_UNAVAILABLE",
                        "The MCP OAuth client secret store is unavailable.",
                    )
                })?
                .ok_or_else(|| {
                    runtime_error(
                        "MCP_RUNTIME_CONFIG_INVALID",
                        "The MCP OAuth client secret is missing.",
                    )
                })?
                .into()
        }
        None => None,
    };
    Ok(Some(ResolvedOAuthSettings {
        client_id: client_id.clone(),
        client_secret,
        client_metadata_url: client_metadata_url.clone(),
        scopes: scopes.clone(),
    }))
}

/// Fully resolved Streamable HTTP transport: validated endpoint (URL policy,
/// DNS pinning) plus user headers with every secret reference resolved.
struct ResolvedHttpTransport {
    endpoint: ValidatedEndpoint,
    resolved_headers: BTreeMap<String, String>,
    client: GuardedStreamableHttpClient,
    oauth_client_secret: Option<String>,
}

impl ResolvedHttpTransport {
    fn fingerprint_input(&self) -> HttpFingerprintInput {
        HttpFingerprintInput {
            url: self.endpoint.url.as_str().to_owned(),
            origin: self.endpoint.origin_ascii(),
            headers: self.resolved_headers.clone(),
            oauth_client_secret: self.oauth_client_secret.clone(),
        }
    }
}

struct HttpFingerprintInput {
    url: String,
    origin: String,
    headers: BTreeMap<String, String>,
    oauth_client_secret: Option<String>,
}

/// DNS-free identity input for the HTTP transport: normalized URL, ASCII
/// origin and every header value with secret references resolved.
fn http_transport_fingerprint_input(
    server_id: &str,
    definition: &McpServerDefinition,
) -> Result<HttpFingerprintInput, McpRuntimeError> {
    let McpTransport::StreamableHttp { url, headers } = &definition.transport else {
        return Err(runtime_error(
            "MCP_RUNTIME_CONFIG_INVALID",
            "The MCP server transport is not streamable HTTP.",
        ));
    };
    let parsed = Url::parse(url.trim()).map_err(|error| {
        runtime_error(
            "MCP_RUNTIME_CONFIG_INVALID",
            format!("MCP endpoint URL is invalid: {error}"),
        )
    })?;
    let mut normalized = parsed.clone();
    normalized.set_fragment(None);
    let mut resolved_headers = BTreeMap::new();
    for (name, value) in headers {
        resolved_headers.insert(
            name.clone(),
            resolve_remote_header_value(server_id, name, value)?,
        );
    }
    Ok(HttpFingerprintInput {
        url: normalized.as_str().to_owned(),
        origin: normalized.origin().ascii_serialization(),
        headers: resolved_headers,
        oauth_client_secret: resolve_oauth_settings(server_id, definition)?
            .and_then(|settings| settings.client_secret),
    })
}

async fn resolve_http_transport(
    key: &McpRuntimeKey,
    definition: &McpServerDefinition,
) -> Result<ResolvedHttpTransport, McpRuntimeError> {
    let McpTransport::StreamableHttp { url, headers } = &definition.transport else {
        return Err(runtime_error(
            "MCP_RUNTIME_CONFIG_INVALID",
            "The MCP server transport is not streamable HTTP.",
        ));
    };
    let endpoint = validate_endpoint(url)
        .await
        .map_err(|error| runtime_error("MCP_RUNTIME_CONFIG_INVALID", error.message))?;
    let server_id = key.server_id.clone();
    let secret_headers = headers.clone();
    let resolved_headers = secret_work(move || {
        secret_headers
            .iter()
            .map(|(name, value)| {
                resolve_remote_header_value(&server_id, name, value)
                    .map(|value| (name.clone(), value))
            })
            .collect::<Result<BTreeMap<_, _>, _>>()
    })
    .await?;
    let user_headers = user_header_map(&resolved_headers)
        .map_err(|error| runtime_error("MCP_RUNTIME_CONFIG_INVALID", error.message))?;
    let mut client = GuardedStreamableHttpClient::new(endpoint.clone(), user_headers, None)
        .map_err(|error| runtime_error("MCP_RUNTIME_CONNECT_FAILED", error.message))?;
    let oauth = resolve_oauth_settings_async(&key.server_id, definition).await?;
    let oauth_client_secret = oauth
        .as_ref()
        .and_then(|settings| settings.client_secret.clone());
    if let Some(oauth) = oauth {
        let preregistered = oauth
            .client_id
            .as_deref()
            .map(|client_id| (client_id, oauth.client_secret.as_deref()));
        let provider =
            load_oauth_token_provider(key, endpoint.url.as_str(), preregistered, &oauth.scopes)
                .await
                .map_err(|error| {
                    runtime_error("MCP_RUNTIME_OAUTH_DISCOVERY_FAILED", error.message)
                })?
                .ok_or_else(|| {
                    runtime_error(
                        "MCP_RUNTIME_AUTH_REQUIRED",
                        format!(
                            "MCP server '{}' requires OAuth authorization.",
                            key.server_id
                        ),
                    )
                })?;
        client = client.with_bearer_token_provider(provider);
    }
    Ok(ResolvedHttpTransport {
        endpoint,
        resolved_headers,
        client,
        oauth_client_secret,
    })
}

/// Hashes the definition, normalized URL, origin and resolved header values.
/// Values are individually hashed so fingerprints never contain secrets
/// (plan §6.2) and any rotation invalidates the runtime identity.
fn http_config_fingerprint(
    definition: &McpServerDefinition,
    input: &HttpFingerprintInput,
) -> String {
    let mut hashed_headers = BTreeMap::new();
    for (name, value) in &input.headers {
        hashed_headers.insert(name.clone(), format!("sha256:{:x}", Sha256::digest(value)));
    }
    let oauth_client_secret = input
        .oauth_client_secret
        .as_ref()
        .map(|value| format!("sha256:{:x}", Sha256::digest(value)));
    let payload = json!({
        "definition": definition_without_transport(definition),
        "transport": {
            "kind": "streamable_http",
            "url": input.url,
            "origin": input.origin,
            "headers": hashed_headers,
            "oauthClientSecret": oauth_client_secret,
        },
    });
    let bytes = serde_json::to_vec(&payload).unwrap_or_else(|_| payload.to_string().into_bytes());
    format!("sha256:{:x}", Sha256::digest(bytes))
}

fn definition_without_transport(definition: &McpServerDefinition) -> serde_json::Value {
    let mut value = serde_json::to_value(definition).unwrap_or(Value::Null);
    if let Value::Object(fields) = &mut value {
        fields.remove("transport");
    }
    value
}

pub(super) enum PrivateHttpOutcome {
    Returned(McpCallToolResponse),
    Uncertain,
}

pub(super) async fn private_http_call(
    key: McpRuntimeKey,
    definition: McpServerDefinition,
    tool: String,
    arguments: Value,
    header: (http::HeaderName, http::HeaderValue),
    cancel: tokio_util::sync::CancellationToken,
) -> Result<PrivateHttpOutcome, McpRuntimeError> {
    let cancellation = Arc::new(McpOperationCancellation::for_native_token(cancel));
    let session = tokio::select! {
        biased;
        _ = cancellation.cancelled() => return Err(runtime_error("MCP_PRIVATE_CANCELLED", "The private MCP call was cancelled.")),
        session = async {
            let mut transport = resolve_http_transport(&key, &definition).await?;
            transport.client = transport.client.with_private_header(header.0, header.1);
            let mode = definition.protocol.as_ref()
                .map(|protocol| protocol.mode.unwrap_or(ConfigProtocolMode::Auto))
                .unwrap_or(ConfigProtocolMode::Legacy);
            connect_http_transport(
                &key.server_id,
                &definition,
                transport,
                mode,
                validated_timeout("startupTimeoutMs", definition.startup_timeout_ms, MIN_STARTUP_TIMEOUT_MS, MAX_STARTUP_TIMEOUT_MS)?,
                validated_timeout("operationTimeoutMs", definition.operation_timeout_ms, MIN_OPERATION_TIMEOUT_MS, MAX_OPERATION_TIMEOUT_MS)?,
                definition.disabled_tools.clone().unwrap_or_default(),
            ).await.map(|(session, _, _, _)| session)
        } => session?,
    };
    call_in_private_session(session.as_ref(), &tool, arguments, cancellation).await
}

async fn call_in_private_session(
    session: &dyn McpSession,
    tool: &str,
    arguments: Value,
    cancellation: Arc<McpOperationCancellation>,
) -> Result<PrivateHttpOutcome, McpRuntimeError> {
    let result = async {
        let cancelled = || {
            runtime_error(
                "MCP_PRIVATE_CANCELLED",
                "The private MCP call was cancelled.",
            )
        };
        let tools = tokio::select! {
            biased;
            _ = cancellation.cancelled() => return Err(cancelled()),
            tools = session.list_tools(cancellation.clone()) => tools?,
        };
        if cancellation.is_cancelled() {
            return Err(cancelled());
        }
        if !tools
            .iter()
            .any(|entry| entry.enabled && entry.name == tool)
        {
            return Err(runtime_error(
                "MCP_PRIVATE_TOOL_UNAVAILABLE",
                "The requested MCP tool is unavailable.",
            ));
        }
        Ok(
            match session.call_tool(tool, arguments, cancellation).await {
                Ok(result) => PrivateHttpOutcome::Returned(result),
                Err(_) => PrivateHttpOutcome::Uncertain,
            },
        )
    }
    .await;
    // Closing the isolated session cannot change an already confirmed tool result.
    let _ = session.close().await;
    result
}

#[expect(
    clippy::too_many_lines,
    reason = "one branch per requested protocol mode keeps the decision table readable"
)]
async fn connect_http_transport(
    server_id: &str,
    definition: &McpServerDefinition,
    transport: ResolvedHttpTransport,
    requested_mode: ConfigProtocolMode,
    startup_timeout: Option<Duration>,
    operation_timeout: Option<Duration>,
    disabled_tools: Vec<String>,
) -> Result<(Arc<dyn McpSession>, McpProtocolEra, String, String), McpRuntimeError> {
    let server_name = definition
        .name
        .clone()
        .unwrap_or_else(|| server_id.to_owned());
    let server_id = server_id.to_owned();
    match requested_mode {
        ConfigProtocolMode::Legacy => {
            let (session, era, version) = connect_legacy_http(
                transport.client,
                server_id,
                server_name,
                startup_timeout,
                operation_timeout,
                disabled_tools,
            )
            .await?;
            Ok((
                session,
                era,
                version,
                "Strict legacy mode was configured.".to_string(),
            ))
        }
        ConfigProtocolMode::Modern => {
            let (session, era, version) = connect_modern_http(
                transport.client,
                server_id,
                server_name,
                startup_timeout,
                operation_timeout,
                disabled_tools,
            )
            .await?;
            Ok((
                session,
                era,
                version,
                "Strict modern mode was configured.".to_string(),
            ))
        }
        ConfigProtocolMode::Auto => {
            let probe_timeout = validated_timeout(
                "protocol.probeTimeoutMs",
                definition
                    .protocol
                    .as_ref()
                    .and_then(|protocol| protocol.probe_timeout_ms),
                MIN_PROBE_TIMEOUT_MS,
                MAX_PROBE_TIMEOUT_MS,
            )?
            .unwrap_or(Duration::from_secs(5));
            match probe_modern_era(&transport.client, probe_timeout).await {
                Ok(HttpEraProbeOutcome::Modern) => {
                    let (session, era, version) = connect_modern_http(
                        transport.client,
                        server_id,
                        server_name,
                        startup_timeout,
                        operation_timeout,
                        disabled_tools,
                    )
                    .await?;
                    Ok((
                        session,
                        era,
                        version,
                        "The streamable HTTP probe completed server/discover.".to_string(),
                    ))
                }
                Ok(HttpEraProbeOutcome::LegacySafe { reason }) => {
                    let decision_reason =
                        format!("The streamable HTTP probe showed legacy compatibility: {reason}");
                    let (session, era, version) = connect_legacy_http(
                        transport.client,
                        server_id,
                        server_name,
                        startup_timeout,
                        operation_timeout,
                        disabled_tools,
                    )
                    .await?;
                    Ok((session, era, version, decision_reason))
                }
                Err(failure) => Err(runtime_error(
                    "MCP_RUNTIME_PROTOCOL_PROBE_FAILED",
                    format!(
                        "MCP modern probe failed without safe legacy fallback: {}",
                        failure.reason
                    ),
                )),
            }
        }
    }
}

async fn connect_legacy_http(
    client: GuardedStreamableHttpClient,
    server_id: String,
    server_name: String,
    startup_timeout: Option<Duration>,
    operation_timeout: Option<Duration>,
    disabled_tools: Vec<String>,
) -> Result<(Arc<dyn McpSession>, McpProtocolEra, String), McpRuntimeError> {
    let http_client = RmcpLegacyHttpClient::connect(
        client,
        server_id.clone(),
        server_name,
        startup_timeout,
        operation_timeout,
    )
    .await
    .map_err(|error| runtime_error("MCP_RUNTIME_CONNECT_FAILED", error.message))?;
    let version = http_client.negotiated_protocol_version().to_string();
    Ok((
        Arc::new(LegacyHttpSession {
            client: Mutex::new(Some(Arc::new(http_client))),
            disabled_tools,
        }),
        McpProtocolEra::Legacy,
        version,
    ))
}

async fn connect_modern_http(
    client: GuardedStreamableHttpClient,
    server_id: String,
    server_name: String,
    startup_timeout: Option<Duration>,
    operation_timeout: Option<Duration>,
    disabled_tools: Vec<String>,
) -> Result<(Arc<dyn McpSession>, McpProtocolEra, String), McpRuntimeError> {
    let http_client = RmcpModernHttpClient::connect(
        client,
        server_id.clone(),
        server_name,
        startup_timeout,
        operation_timeout,
    )
    .await
    .map_err(|error| runtime_error("MCP_RUNTIME_CONNECT_FAILED", error.message))?;
    let version = http_client
        .server_metadata()
        .negotiated_protocol_version
        .clone();
    Ok((
        Arc::new(ModernHttpSession {
            client: Mutex::new(Some(Arc::new(http_client))),
            disabled_tools,
        }),
        McpProtocolEra::Modern,
        version,
    ))
}

struct ModernHttpSession {
    client: Mutex<Option<Arc<RmcpModernHttpClient>>>,
    disabled_tools: Vec<String>,
}

impl ModernHttpSession {
    fn client(&self) -> Result<Arc<RmcpModernHttpClient>, McpRuntimeError> {
        self.client
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
            .ok_or_else(|| {
                runtime_error(
                    "MCP_RUNTIME_NOT_CONNECTED",
                    "The MCP session is already closed.",
                )
            })
    }

    fn tool_disabled(&self, tool_name: &str) -> bool {
        self.disabled_tools.iter().any(|name| name == tool_name)
    }
}

impl McpSession for ModernHttpSession {
    fn is_closed(&self) -> bool {
        self.client()
            .map(|client| client.is_closed())
            .unwrap_or(true)
    }

    fn list_tools<'a>(
        &'a self,
        _cancellation: Arc<McpOperationCancellation>,
    ) -> McpFuture<'a, Vec<McpToolDto>> {
        Box::pin(async move {
            paginate_tools(
                |cursor| {
                    let client = self.client()?;
                    Ok(async move { client.list_tools_page(cursor).await })
                },
                &self.disabled_tools,
            )
            .await
        })
    }

    fn call_tool<'a>(
        &'a self,
        tool_name: &'a str,
        arguments: Value,
        cancellation: Arc<McpOperationCancellation>,
    ) -> McpFuture<'a, McpCallToolResponse> {
        Box::pin(async move {
            if self.tool_disabled(tool_name) {
                return Err(runtime_error(
                    "MCP_RUNTIME_TOOL_DISABLED",
                    format!("MCP tool '{tool_name}' is disabled."),
                ));
            }
            let client = self.client()?;
            run_modern_tool_call(cancellation.clone(), |state, answers| {
                client.call_tool_round(
                    tool_name,
                    arguments.clone(),
                    state,
                    answers,
                    cancellation.clone(),
                )
            })
            .await
        })
    }

    fn close<'a>(&'a self) -> McpFuture<'a, ()> {
        Box::pin(async move {
            let client = self
                .client
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take();
            let Some(mut client) = client else {
                return Ok(());
            };
            for _ in 0..100 {
                match Arc::try_unwrap(client) {
                    Ok(client) => {
                        return client.shutdown().await;
                    }
                    Err(shared) => {
                        client = shared;
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                }
            }
            drop(client);
            Err(runtime_error(
                "MCP_RUNTIME_CLOSE_TIMEOUT",
                "MCP operations did not release the modern HTTP session before shutdown.",
            ))
        })
    }
}

struct LegacyHttpSession {
    client: Mutex<Option<Arc<RmcpLegacyHttpClient>>>,
    disabled_tools: Vec<String>,
}

impl LegacyHttpSession {
    fn client(&self) -> Result<Arc<RmcpLegacyHttpClient>, McpRuntimeError> {
        self.client
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
            .ok_or_else(|| {
                runtime_error(
                    "MCP_RUNTIME_NOT_CONNECTED",
                    "The MCP session is already closed.",
                )
            })
    }
}

impl McpSession for LegacyHttpSession {
    fn is_closed(&self) -> bool {
        self.client()
            .map(|client| client.is_closed())
            .unwrap_or(true)
    }

    fn list_tools<'a>(
        &'a self,
        _cancellation: Arc<McpOperationCancellation>,
    ) -> McpFuture<'a, Vec<McpToolDto>> {
        Box::pin(async move {
            paginate_tools(
                |cursor| {
                    let client = self.client()?;
                    Ok(async move { client.list_tools_page(cursor).await })
                },
                &self.disabled_tools,
            )
            .await
        })
    }

    fn call_tool<'a>(
        &'a self,
        tool_name: &'a str,
        arguments: Value,
        cancellation: Arc<McpOperationCancellation>,
    ) -> McpFuture<'a, McpCallToolResponse> {
        Box::pin(async move {
            if self.disabled_tools.iter().any(|name| name == tool_name) {
                return Err(runtime_error(
                    "MCP_RUNTIME_TOOL_DISABLED",
                    format!("MCP tool '{tool_name}' is disabled."),
                ));
            }
            self.client()?
                .call_tool(tool_name, arguments, cancellation)
                .await
                .map_err(|error| runtime_error("MCP_RUNTIME_CALL_TOOL_FAILED", error.message))
        })
    }

    fn close<'a>(&'a self) -> McpFuture<'a, ()> {
        Box::pin(async move {
            let client = self
                .client
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take();
            let Some(mut client) = client else {
                return Ok(());
            };
            for _ in 0..100 {
                match Arc::try_unwrap(client) {
                    Ok(client) => {
                        return client.shutdown().await;
                    }
                    Err(shared) => {
                        client = shared;
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                }
            }
            drop(client);
            Err(runtime_error(
                "MCP_RUNTIME_CLOSE_TIMEOUT",
                "MCP operations did not release the legacy HTTP session before shutdown.",
            ))
        })
    }
}

/// Shared pagination loop: page count and cumulative catalog budgets apply to
/// every transport identically.
async fn paginate_tools<F, Fut>(
    mut page: F,
    disabled_tools: &[String],
) -> Result<Vec<McpToolDto>, McpRuntimeError>
where
    F: FnMut(Option<String>) -> Result<Fut, McpRuntimeError>,
    Fut:
        Future<Output = Result<super::rmcp_adapter::McpToolPageDto, crate::commands::CommandError>>,
{
    let mut cursor = None;
    let mut tools = Vec::new();
    let mut total_bytes = 0usize;
    for _ in 0..MAX_TOOLS_LIST_PAGES {
        let fetched = page(cursor)?
            .await
            .map_err(|error| runtime_error("MCP_RUNTIME_LIST_TOOLS_FAILED", error.message))?;
        total_bytes = add_page_budget(total_bytes, &fetched.tools)?;
        tools.extend(fetched.tools.into_iter().map(|mut tool| {
            if disabled_tools.iter().any(|name| name == &tool.name) {
                tool.enabled = false;
            }
            tool
        }));
        cursor = fetched.next_cursor;
        if cursor.is_none() {
            return Ok(tools);
        }
    }
    Err(runtime_error(
        "MCP_RUNTIME_CATALOG_PAGE_LIMIT",
        format!("MCP tools/list exceeded {MAX_TOOLS_LIST_PAGES} pages."),
    ))
}

async fn connect_stdio_transport(
    base_config: &RmcpStdioServerConfig,
    requested_mode: ConfigProtocolMode,
    definition: &McpServerDefinition,
    disabled_tools: Vec<String>,
) -> Result<(Arc<dyn McpSession>, McpProtocolEra, String, String), McpRuntimeError> {
    let mut disabled_tools = disabled_tools;
    match requested_mode {
        ConfigProtocolMode::Legacy => {
            let (session, era, version) =
                connect_legacy(base_config, std::mem::take(&mut disabled_tools)).await?;
            Ok((
                session,
                era,
                version,
                "Strict legacy mode was configured.".to_string(),
            ))
        }
        ConfigProtocolMode::Modern => {
            let (session, era, version) =
                connect_modern(base_config, std::mem::take(&mut disabled_tools)).await?;
            Ok((
                session,
                era,
                version,
                "Strict modern mode was configured.".to_string(),
            ))
        }
        ConfigProtocolMode::Auto => {
            let mut probe_config = base_config.clone();
            probe_config.startup_timeout = validated_timeout(
                "protocol.probeTimeoutMs",
                definition
                    .protocol
                    .as_ref()
                    .and_then(|protocol| protocol.probe_timeout_ms),
                MIN_PROBE_TIMEOUT_MS,
                MAX_PROBE_TIMEOUT_MS,
            )?
            .or(Some(Duration::from_secs(5)));
            match RmcpModernStdioClient::probe(&probe_config).await {
                Ok(McpModernProbeOutcome::Modern(probe)) => {
                    probe.shutdown().await?;
                    let reason =
                        "The disposable sibling probe completed server/discover.".to_string();
                    let (session, era, version) =
                        connect_modern(base_config, disabled_tools).await?;
                    Ok((session, era, version, reason))
                }
                Ok(McpModernProbeOutcome::Legacy {
                    reason: probe_reason,
                }) => {
                    let reason = format!(
                        "The disposable sibling probe showed legacy compatibility: {probe_reason}"
                    );
                    let (session, era, version) =
                        connect_legacy(base_config, disabled_tools).await?;
                    Ok((session, era, version, reason))
                }
                Err(error) => Err(runtime_error(
                    "MCP_RUNTIME_PROTOCOL_PROBE_FAILED",
                    format!(
                        "MCP modern probe failed without safe legacy fallback: {}",
                        error.message
                    ),
                )),
            }
        }
    }
}

async fn connect_legacy(
    config: &RmcpStdioServerConfig,
    disabled_tools: Vec<String>,
) -> Result<(Arc<dyn McpSession>, McpProtocolEra, String), McpRuntimeError> {
    let client = RmcpLegacyStdioClient::connect(config)
        .await
        .map_err(|error| runtime_error("MCP_RUNTIME_CONNECT_FAILED", error.message))?;
    let version = client.negotiated_protocol_version().to_string();
    Ok((
        Arc::new(LegacyRmcpSession {
            client: Mutex::new(Some(Arc::new(client))),
            disabled_tools,
        }),
        McpProtocolEra::Legacy,
        version,
    ))
}

async fn connect_modern(
    config: &RmcpStdioServerConfig,
    disabled_tools: Vec<String>,
) -> Result<(Arc<dyn McpSession>, McpProtocolEra, String), McpRuntimeError> {
    let client = RmcpModernStdioClient::connect(config)
        .await
        .map_err(|error| runtime_error("MCP_RUNTIME_CONNECT_FAILED", error.message))?;
    let version = client.server_metadata().negotiated_protocol_version.clone();
    Ok((
        Arc::new(ModernRmcpSession {
            client: Mutex::new(Some(Arc::new(client))),
            disabled_tools,
        }),
        McpProtocolEra::Modern,
        version,
    ))
}

struct ModernRmcpSession {
    client: Mutex<Option<Arc<RmcpModernStdioClient>>>,
    disabled_tools: Vec<String>,
}

impl ModernRmcpSession {
    fn client(&self) -> Result<Arc<RmcpModernStdioClient>, McpRuntimeError> {
        self.client
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
            .ok_or_else(|| {
                runtime_error(
                    "MCP_RUNTIME_NOT_CONNECTED",
                    "The MCP session is already closed.",
                )
            })
    }
}

impl McpSession for ModernRmcpSession {
    fn is_closed(&self) -> bool {
        self.client()
            .map(|client| client.is_closed())
            .unwrap_or(true)
    }

    fn list_tools<'a>(
        &'a self,
        _cancellation: Arc<McpOperationCancellation>,
    ) -> McpFuture<'a, Vec<McpToolDto>> {
        Box::pin(async move {
            let client = self.client()?;
            let mut cursor = None;
            let mut tools = Vec::new();
            let mut total_bytes = 0usize;
            for _ in 0..MAX_TOOLS_LIST_PAGES {
                let page = client.list_tools_page(cursor).await.map_err(|error| {
                    runtime_error("MCP_RUNTIME_LIST_TOOLS_FAILED", error.message)
                })?;
                total_bytes = add_page_budget(total_bytes, &page.tools)?;
                tools.extend(page.tools.into_iter().map(|mut tool| {
                    if self.disabled_tools.iter().any(|name| name == &tool.name) {
                        tool.enabled = false;
                    }
                    tool
                }));
                cursor = page.next_cursor;
                if cursor.is_none() {
                    return Ok(tools);
                }
            }
            Err(runtime_error(
                "MCP_RUNTIME_CATALOG_PAGE_LIMIT",
                format!("MCP tools/list exceeded {MAX_TOOLS_LIST_PAGES} pages."),
            ))
        })
    }

    fn call_tool<'a>(
        &'a self,
        tool_name: &'a str,
        arguments: Value,
        cancellation: Arc<McpOperationCancellation>,
    ) -> McpFuture<'a, McpCallToolResponse> {
        Box::pin(async move {
            if self.disabled_tools.iter().any(|name| name == tool_name) {
                return Err(runtime_error(
                    "MCP_RUNTIME_TOOL_DISABLED",
                    format!("MCP tool '{tool_name}' is disabled."),
                ));
            }
            let client = self.client()?;
            run_modern_tool_call(cancellation.clone(), |state, answers| {
                client.continue_tool(
                    tool_name,
                    arguments.clone(),
                    state,
                    answers,
                    cancellation.clone(),
                )
            })
            .await
        })
    }

    fn close<'a>(&'a self) -> McpFuture<'a, ()> {
        Box::pin(async move {
            let client = self
                .client
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take();
            let Some(client) = client else {
                return Ok(());
            };
            close_modern_client(client).await
        })
    }
}

// Both modern transports use the same bounded broker and opaque continuation state.
pub(super) async fn run_modern_tool_call<F, Fut>(
    cancellation: Arc<McpOperationCancellation>,
    mut send_round: F,
) -> Result<McpCallToolResponse, McpRuntimeError>
where
    F: FnMut(Option<String>, Option<BTreeMap<String, Value>>) -> Fut,
    Fut: Future<Output = crate::commands::CommandResult<McpModernToolCallOutcome>>,
{
    let mut outcome = send_round(None, None)
        .await
        .map_err(|error| runtime_error("MCP_RUNTIME_CALL_TOOL_FAILED", error.message))?;
    for round in 0..=4 {
        // A transport may deliver its response as cancellation becomes ready.
        // Do not publish that result or start another interaction round.
        if cancellation.is_cancelled() {
            return Err(runtime_error(
                "MCP_RUNTIME_OPERATION_CANCELLED",
                "MCP tool call was cancelled.",
            ));
        }
        match outcome {
            McpModernToolCallOutcome::Complete(result) => return Ok(result),
            McpModernToolCallOutcome::Task { raw_result } => {
                drop(raw_result);
                return Err(runtime_error(
                    "MCP_RUNTIME_TASK_RESULT_UNSUPPORTED",
                    "The MCP tool returned an unsupported task result.",
                ));
            }
            McpModernToolCallOutcome::InputRequired { raw_result } => {
                if round == 4 {
                    return Err(runtime_error(
                        "MCP_INTERACTION_ROUND_LIMIT",
                        "The MCP tool exceeded four interaction continuations.",
                    ));
                }
                let context = cancellation.interaction().ok_or_else(|| {
                    runtime_error(
                        "MCP_INTERACTION_NO_HOST",
                        "No MCP interaction context is attached to this operation.",
                    )
                })?;
                let (request_state, prompts) = parse_form_input_required(&raw_result)?;
                let answers = if prompts.is_empty() {
                    None
                } else {
                    Some(
                        context
                            .broker
                            .request(
                                context.key,
                                context.operation_id,
                                prompts,
                                cancellation.clone(),
                            )
                            .await?,
                    )
                };
                if cancellation.is_cancelled() {
                    return Err(runtime_error(
                        "MCP_RUNTIME_OPERATION_CANCELLED",
                        "MCP tool call was cancelled.",
                    ));
                }
                outcome = send_round(request_state, answers).await.map_err(|error| {
                    runtime_error("MCP_RUNTIME_CALL_TOOL_FAILED", error.message)
                })?;
            }
        }
    }
    Err(runtime_error(
        "MCP_INTERACTION_ROUND_LIMIT",
        "The MCP tool exceeded four interaction rounds.",
    ))
}

async fn close_modern_client(
    mut client: Arc<RmcpModernStdioClient>,
) -> Result<(), McpRuntimeError> {
    for _ in 0..100 {
        match Arc::try_unwrap(client) {
            Ok(client) => {
                return client.shutdown().await;
            }
            Err(shared) => {
                client = shared;
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }
    }
    drop(client);
    Err(runtime_error(
        "MCP_RUNTIME_CLOSE_TIMEOUT",
        "MCP operations did not release the modern session before shutdown.",
    ))
}

struct LegacyRmcpSession {
    client: Mutex<Option<Arc<RmcpLegacyStdioClient>>>,
    disabled_tools: Vec<String>,
}

impl LegacyRmcpSession {
    fn client(&self) -> Result<Arc<RmcpLegacyStdioClient>, McpRuntimeError> {
        self.client
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
            .ok_or_else(|| {
                runtime_error(
                    "MCP_RUNTIME_NOT_CONNECTED",
                    "The MCP session is already closed.",
                )
            })
    }
}

impl McpSession for LegacyRmcpSession {
    fn is_closed(&self) -> bool {
        self.client()
            .map(|client| client.is_closed())
            .unwrap_or(true)
    }

    fn list_tools<'a>(
        &'a self,
        _cancellation: Arc<McpOperationCancellation>,
    ) -> McpFuture<'a, Vec<McpToolDto>> {
        Box::pin(async move {
            let client = self.client()?;
            let mut cursor = None;
            let mut tools = Vec::new();
            let mut total_bytes = 0usize;
            for _ in 0..MAX_TOOLS_LIST_PAGES {
                let page = client.list_tools_page(cursor).await.map_err(|error| {
                    runtime_error("MCP_RUNTIME_LIST_TOOLS_FAILED", error.message)
                })?;
                total_bytes = add_page_budget(total_bytes, &page.tools)?;
                tools.extend(page.tools.into_iter().map(|mut tool| {
                    if self.disabled_tools.iter().any(|name| name == &tool.name) {
                        tool.enabled = false;
                    }
                    tool
                }));
                cursor = page.next_cursor;
                if cursor.is_none() {
                    return Ok(tools);
                }
            }
            Err(runtime_error(
                "MCP_RUNTIME_CATALOG_PAGE_LIMIT",
                format!("MCP tools/list exceeded {MAX_TOOLS_LIST_PAGES} pages."),
            ))
        })
    }

    fn call_tool<'a>(
        &'a self,
        tool_name: &'a str,
        arguments: Value,
        cancellation: Arc<McpOperationCancellation>,
    ) -> McpFuture<'a, McpCallToolResponse> {
        Box::pin(async move {
            if self.disabled_tools.iter().any(|name| name == tool_name) {
                return Err(runtime_error(
                    "MCP_RUNTIME_TOOL_DISABLED",
                    format!("MCP tool '{tool_name}' is disabled."),
                ));
            }
            self.client()?
                .call_tool(tool_name, arguments, cancellation)
                .await
                .map_err(|error| runtime_error("MCP_RUNTIME_CALL_TOOL_FAILED", error.message))
        })
    }

    fn close<'a>(&'a self) -> McpFuture<'a, ()> {
        Box::pin(async move {
            let client = self
                .client
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take();
            let Some(mut client) = client else {
                return Ok(());
            };
            for _ in 0..100 {
                match Arc::try_unwrap(client) {
                    Ok(client) => {
                        return client.shutdown().await;
                    }
                    Err(shared) => {
                        client = shared;
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                }
            }
            drop(client);
            Err(runtime_error(
                "MCP_RUNTIME_CLOSE_TIMEOUT",
                "MCP operations did not release the session before shutdown.",
            ))
        })
    }
}

pub(crate) async fn resolve_server_definition(
    key: &McpRuntimeKey,
) -> Result<McpServerDefinition, McpRuntimeError> {
    let manager = config::runtime_config_manager().ok_or_else(|| {
        runtime_error(
            "MCP_RUNTIME_CONFIG_UNAVAILABLE",
            "The Macro configuration manager is unavailable.",
        )
    })?;
    resolve_server_definition_with_manager(manager, key).await
}

pub(super) async fn resolve_server_definition_with_manager(
    manager: &config::ConfigManager,
    key: &McpRuntimeKey,
) -> Result<McpServerDefinition, McpRuntimeError> {
    let project_ids = if key.project_ids.is_empty() {
        key.project_id.iter().cloned().collect::<Vec<_>>()
    } else {
        key.project_ids.clone()
    };
    let tools = if !project_ids.is_empty() {
        let snapshot = manager
            .get_snapshot(&project_ids)
            .await
            .map_err(|error| runtime_error("MCP_RUNTIME_CONFIG_INVALID", error.message))?;
        snapshot
            .effective
            .get("tools")
            .cloned()
            .unwrap_or(Value::Null)
    } else {
        manager
            .effective_user_document(ConfigDocumentKind::Tools)
            .await
    };
    let value = tools
        .get("mcpServers")
        .and_then(|servers| servers.get(&key.server_id))
        .cloned()
        .ok_or_else(|| {
            runtime_error(
                "MCP_RUNTIME_SERVER_NOT_FOUND",
                format!(
                    "MCP server '{}' is absent from the effective configuration.",
                    key.server_id
                ),
            )
        })?;
    serde_json::from_value(value)
        .map_err(|error| runtime_error("MCP_RUNTIME_CONFIG_INVALID", error.to_string()))
}

fn stdio_config_fingerprint(
    definition: &McpServerDefinition,
    command: &str,
    args: &[String],
    env: &HashMap<String, String>,
) -> Result<String, McpRuntimeError> {
    let sorted_env = env
        .iter()
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect::<BTreeMap<_, _>>();
    let payload = json!({
        "definition": definition,
        "resolvedStdio": {
            "command": command,
            "args": args,
            "env": sorted_env,
        },
    });
    let bytes = serde_json::to_vec(&payload).map_err(|error| {
        runtime_error(
            "MCP_RUNTIME_CONFIG_INVALID",
            format!("Failed to fingerprint MCP configuration: {error}"),
        )
    })?;
    Ok(format!("sha256:{:x}", Sha256::digest(bytes)))
}

fn definition_to_dto(server_id: &str, definition: &McpServerDefinition) -> McpServerDto {
    let transport = match &definition.transport {
        McpTransport::Stdio { command, args, env } => McpTransportDto::Stdio {
            command: command.clone(),
            args: args.clone(),
            env: env.clone().into_iter().collect::<HashMap<_, _>>(),
        },
        McpTransport::Sse { url, headers } => McpTransportDto::Sse {
            url: url.clone(),
            headers: headers.clone().into_iter().collect::<HashMap<_, _>>(),
        },
        McpTransport::StreamableHttp { url, headers } => McpTransportDto::StreamableHttp {
            url: url.clone(),
            headers: headers.clone().into_iter().collect::<HashMap<_, _>>(),
        },
    };
    McpServerDto {
        id: server_id.to_string(),
        name: definition
            .name
            .clone()
            .unwrap_or_else(|| server_id.to_string()),
        transport: Some(transport),
        config: Some(json!({ "enabled": definition.enabled.unwrap_or(false) })),
    }
}

fn map_protocol_mode(mode: ConfigProtocolMode) -> McpProtocolMode {
    match mode {
        ConfigProtocolMode::Auto => McpProtocolMode::Auto,
        ConfigProtocolMode::Legacy => McpProtocolMode::Legacy,
        ConfigProtocolMode::Modern => McpProtocolMode::Modern,
    }
}

fn parse_form_input_required(
    raw_result: &Value,
) -> Result<(Option<String>, Vec<McpElicitationPrompt>), McpRuntimeError> {
    let object = raw_result.as_object().ok_or_else(|| {
        runtime_error(
            "MCP_INTERACTION_INVALID_REQUEST",
            "The MCP server returned an invalid interaction request.",
        )
    })?;
    let request_state = read_opaque_request_state(object.get("requestState"))?;
    let requests = match object.get("inputRequests") {
        None => None,
        Some(Value::Object(requests)) => Some(requests),
        Some(_) => {
            return Err(runtime_error(
                "MCP_INTERACTION_INVALID_REQUEST",
                "The MCP server returned malformed interaction prompts.",
            ));
        }
    };
    let prompts = requests
        .into_iter()
        .flat_map(|requests| requests.iter())
        .map(|(id, request)| {
            if request.get("method").and_then(Value::as_str) != Some("elicitation/create")
                || request
                    .pointer("/params/mode")
                    .is_some_and(|mode| mode.as_str() != Some("form"))
                || request.pointer("/params/requestedSchema").is_none()
            {
                return Err(runtime_error(
                    "MCP_INTERACTION_UNSUPPORTED",
                    "Only form elicitation is supported for this MCP call.",
                ));
            }
            Ok(McpElicitationPrompt {
                id: id.clone(),
                request: request.clone(),
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    if prompts.is_empty() && request_state.is_none() {
        return Err(runtime_error(
            "MCP_INTERACTION_INVALID_REQUEST",
            "The MCP server returned neither requestState nor interaction prompts.",
        ));
    }
    Ok((request_state, prompts))
}

fn read_opaque_request_state(value: Option<&Value>) -> Result<Option<String>, McpRuntimeError> {
    match value {
        None => Ok(None),
        Some(Value::String(state)) if state.len() <= MAX_REQUEST_STATE_BYTES => {
            Ok(Some(state.clone()))
        }
        Some(Value::String(_)) => Err(runtime_error(
            "MCP_INTERACTION_LIMIT",
            "The MCP server returned an oversized requestState.",
        )),
        Some(_) => Err(runtime_error(
            "MCP_INTERACTION_INVALID_REQUEST",
            "The MCP server returned a non-string requestState.",
        )),
    }
}

fn runtime_error(code: &'static str, message: impl Into<String>) -> McpRuntimeError {
    McpRuntimeError::new(code, message)
}

fn validated_timeout(
    field: &str,
    value: Option<u32>,
    minimum_ms: u32,
    maximum_ms: u32,
) -> Result<Option<Duration>, McpRuntimeError> {
    let Some(value) = value else {
        return Ok(None);
    };
    if !(minimum_ms..=maximum_ms).contains(&value) {
        return Err(runtime_error(
            "MCP_RUNTIME_CONFIG_INVALID",
            format!(
                "MCP field '{field}' must be between {minimum_ms} and {maximum_ms} milliseconds."
            ),
        ));
    }
    Ok(Some(Duration::from_millis(u64::from(value))))
}

fn add_page_budget(current: usize, tools: &[McpToolDto]) -> Result<usize, McpRuntimeError> {
    let page_bytes = serde_json::to_vec(tools).map_or(0, |value| value.len());
    let total = current.checked_add(page_bytes).ok_or_else(|| {
        runtime_error(
            "MCP_RUNTIME_CATALOG_TOO_LARGE",
            "MCP tools catalog size overflowed its budget.",
        )
    })?;
    if total > MAX_TOOLS_CATALOG_BYTES {
        return Err(runtime_error(
            "MCP_RUNTIME_CATALOG_TOO_LARGE",
            format!(
                "MCP tools catalog exceeds {} bytes.",
                MAX_TOOLS_CATALOG_BYTES
            ),
        ));
    }
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_oauth_client_secret_written_by_the_settings_reaches_the_runtime() {
        let _store = crate::secrets::lock_test_store();
        let dir = tempfile::tempdir().unwrap();
        crate::secrets::init(dir.path()).unwrap();
        secrets::set_api_key(
            &build_mcp_oauth_client_secret_id("billing"),
            "synthetic-secret",
        )
        .unwrap();
        for authorization in [
            // The MCP settings write camelCase; older documents use snake_case.
            serde_json::json!({ "type": "oauth", "clientId": "synthetic-client",
                "clientSecretRef": "macro-secret://mcp-oauth-client/billing" }),
            serde_json::json!({ "type": "oauth", "client_id": "synthetic-client",
                "client_secret_ref": "macro-secret://mcp-oauth-client/billing" }),
        ] {
            let definition: McpServerDefinition = serde_json::from_value(serde_json::json!({
                "transport": { "type": "streamable_http", "url": "https://billing.example.test/mcp" },
                "authorization": authorization,
            }))
            .unwrap();
            let resolved = resolve_oauth_settings("billing", &definition)
                .unwrap()
                .unwrap();
            assert_eq!(resolved.client_id.as_deref(), Some("synthetic-client"));
            assert_eq!(resolved.client_secret.as_deref(), Some("synthetic-secret"));
        }
    }

    #[tokio::test]
    async fn private_call_cancellation_closes_session_during_discovery() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use tokio_util::sync::CancellationToken;

        struct PendingDiscovery {
            started: tokio::sync::Notify,
            closed: AtomicBool,
        }

        impl McpSession for PendingDiscovery {
            fn is_closed(&self) -> bool {
                self.closed.load(Ordering::Relaxed)
            }

            fn list_tools(
                &self,
                _: Arc<McpOperationCancellation>,
            ) -> McpFuture<'_, Vec<McpToolDto>> {
                Box::pin(async {
                    self.started.notify_one();
                    std::future::pending().await
                })
            }

            fn call_tool<'a>(
                &'a self,
                _: &'a str,
                _: Value,
                _: Arc<McpOperationCancellation>,
            ) -> McpFuture<'a, McpCallToolResponse> {
                panic!("private tool calls must wait for discovery")
            }

            fn close(&self) -> McpFuture<'_, ()> {
                Box::pin(async {
                    self.closed.store(true, Ordering::Relaxed);
                    Ok(())
                })
            }
        }

        let session = PendingDiscovery {
            started: tokio::sync::Notify::new(),
            closed: AtomicBool::new(false),
        };
        let token = CancellationToken::new();
        let cancellation = Arc::new(McpOperationCancellation::for_native_token(token.clone()));
        let (result, ()) = tokio::time::timeout(Duration::from_secs(2), async {
            tokio::join!(
                call_in_private_session(&session, "read", json!({}), cancellation),
                async {
                    session.started.notified().await;
                    token.cancel();
                }
            )
        })
        .await
        .expect("cancellation must interrupt pending discovery");
        assert!(matches!(result, Err(error) if error.code == "MCP_PRIVATE_CANCELLED"));
        assert!(session.is_closed());
    }

    #[test]
    fn catalog_budget_accepts_exact_limit_and_rejects_excess_or_overflow() {
        let tools = vec![McpToolDto {
            id: "mcp__fixture__read".into(),
            server_id: "fixture".into(),
            name: "read".into(),
            description: None,
            input_schema: json!({"type": "object"}),
            enabled: true,
        }];
        let page_bytes = serde_json::to_vec(&tools).unwrap().len();

        assert_eq!(
            add_page_budget(MAX_TOOLS_CATALOG_BYTES - page_bytes, &tools).unwrap(),
            MAX_TOOLS_CATALOG_BYTES
        );
        for current in [MAX_TOOLS_CATALOG_BYTES - page_bytes + 1, usize::MAX] {
            assert_eq!(
                add_page_budget(current, &tools).unwrap_err().code,
                "MCP_RUNTIME_CATALOG_TOO_LARGE"
            );
        }
    }

    #[tokio::test]
    async fn catalog_pagination_rejects_a_cursor_after_the_page_limit() {
        let mut fetched = 0;
        let error = paginate_tools(
            |_| {
                fetched += 1;
                Ok(async {
                    Ok(super::super::rmcp_adapter::McpToolPageDto {
                        tools: Vec::new(),
                        next_cursor: Some("next".into()),
                    })
                })
            },
            &[],
        )
        .await
        .unwrap_err();

        assert_eq!(fetched, MAX_TOOLS_LIST_PAGES);
        assert_eq!(error.code, "MCP_RUNTIME_CATALOG_PAGE_LIMIT");
    }

    #[test]
    fn state_only_round_needs_no_host_but_requires_opaque_state() {
        let result =
            serde_json::json!({ "resultType": "input_required", "requestState": " état " });
        let (state, prompts) = super::parse_form_input_required(&result).unwrap();
        assert_eq!(state.as_deref(), Some(" état "));
        assert!(prompts.is_empty());
        for result in [
            serde_json::json!({ "resultType": "input_required" }),
            serde_json::json!({ "resultType": "input_required", "inputRequests": {} }),
        ] {
            assert_eq!(
                super::parse_form_input_required(&result).unwrap_err().code,
                "MCP_INTERACTION_INVALID_REQUEST"
            );
        }
    }

    #[test]
    fn opaque_request_state_is_exact_or_rejected() {
        let value = serde_json::json!(" opaque\nétat:α ");
        assert_eq!(
            super::read_opaque_request_state(Some(&value)).unwrap(),
            Some(" opaque\nétat:α ".into())
        );
        assert_eq!(super::read_opaque_request_state(None).unwrap(), None);
        let oversized = serde_json::json!("x".repeat(super::MAX_REQUEST_STATE_BYTES + 1));
        assert_eq!(
            super::read_opaque_request_state(Some(&oversized))
                .unwrap_err()
                .code,
            "MCP_INTERACTION_LIMIT"
        );
        let invalid = serde_json::json!({ "token": "hidden" });
        assert_eq!(
            super::read_opaque_request_state(Some(&invalid))
                .unwrap_err()
                .code,
            "MCP_INTERACTION_INVALID_REQUEST"
        );
    }
    #[test]
    fn validates_timeout_bounds_without_silent_clamping() {
        assert_eq!(validated_timeout("probe", None, 500, 15_000).unwrap(), None);
        assert_eq!(
            validated_timeout("probe", Some(500), 500, 15_000).unwrap(),
            Some(Duration::from_millis(500))
        );
        assert_eq!(
            validated_timeout("probe", Some(15_000), 500, 15_000).unwrap(),
            Some(Duration::from_millis(15_000))
        );
        assert_eq!(
            validated_timeout("probe", Some(499), 500, 15_000)
                .unwrap_err()
                .code,
            "MCP_RUNTIME_CONFIG_INVALID"
        );
        assert_eq!(
            validated_timeout("probe", Some(15_001), 500, 15_000)
                .unwrap_err()
                .code,
            "MCP_RUNTIME_CONFIG_INVALID"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn cancelled_real_mcp_fingerprint_retains_configuration_authority() {
        use fs2::FileExt;
        let _serial = crate::secrets::lock_test_store();
        let directory = tempfile::tempdir().unwrap();
        crate::secrets::init(directory.path()).unwrap();
        let manager = config::ConfigManager::initialize(directory.path().join("config"))
            .await
            .unwrap();
        let document = manager
            .get_document(ConfigDocumentKind::Tools, config::ConfigScope::User)
            .await
            .unwrap();
        let result = manager
            .apply_patch(config::ConfigPatchRequest {
                kind: ConfigDocumentKind::Tools,
                scope: config::ConfigScope::User,
                expected_etag: document.etag,
                patch: vec![config::JsonPatchOperation {
                    op: "add".into(),
                    path: "/mcpServers".into(),
                    from: None,
                    value: Some(json!({"synthetic-guard":{"enabled":true,"transport":{
                        "type":"stdio","command":"synthetic-never-executed","args":[],
                        "env":{"TOKEN":"macro-secret://mcp-env/synthetic-guard/TOKEN"}
                    }}})),
                }],
                source: config::ConfigChangeSource::UserInterface,
            })
            .await
            .unwrap();
        assert!(result.pending_change.is_none());
        let id = "mcp-env:synthetic-guard:TOKEN";
        crate::secrets::set_api_key(id, "synthetic-token").unwrap();
        crate::secrets::init(directory.path()).unwrap(); // exercise the real disk miss
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(directory.path().join("provider-secrets.lock"))
            .unwrap();
        file.lock_exclusive().unwrap();
        let runtime = super::super::runtime::McpRuntimeManager::with_connector(Arc::new(
            ConfiguredMcpConnector::with_config_manager(manager.clone()),
        ));
        let caller = {
            let runtime = runtime.clone();
            tokio::spawn(async move {
                runtime
                    .connect(McpRuntimeSelector {
                        server_id: "synthetic-guard".into(),
                        project_ids: Vec::new(),
                    })
                    .await
            })
        };
        tokio::time::timeout(Duration::from_secs(3), async {
            while crate::secrets::policy::POLICY.pending_for_test() == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        caller.abort();
        assert!(caller.await.unwrap_err().is_cancelled());
        let mut mutation = Box::pin(manager.lock_secret_references());
        assert!(
            tokio::time::timeout(Duration::from_millis(30), &mut mutation)
                .await
                .is_err()
        );
        FileExt::unlock(&file).unwrap();
        let guard = tokio::time::timeout(Duration::from_secs(3), mutation)
            .await
            .unwrap();
        assert_eq!(
            crate::secrets::get_api_key(id).unwrap().as_deref(),
            Some("synthetic-token")
        );
        assert!(runtime.snapshot().await.servers.is_empty());
        drop(guard);
        runtime.shutdown_all().await;
        crate::secrets::blocking::join_test_jobs().await;
    }

    #[test]
    fn fingerprints_resolved_secrets_deterministically() {
        let definition: McpServerDefinition = serde_json::from_value(json!({
            "enabled": true,
            "transport": {
                "type": "stdio",
                "command": "fixture",
                "args": []
            }
        }))
        .unwrap();
        let mut first_env = HashMap::new();
        first_env.insert("TOKEN".to_string(), "secret-one".to_string());
        first_env.insert("MODE".to_string(), "test".to_string());
        let mut reordered_env = HashMap::new();
        reordered_env.insert("MODE".to_string(), "test".to_string());
        reordered_env.insert("TOKEN".to_string(), "secret-one".to_string());
        let mut rotated_env = reordered_env.clone();
        rotated_env.insert("TOKEN".to_string(), "secret-two".to_string());

        let first = stdio_config_fingerprint(&definition, "fixture", &[], &first_env).unwrap();
        let reordered =
            stdio_config_fingerprint(&definition, "fixture", &[], &reordered_env).unwrap();
        let rotated = stdio_config_fingerprint(&definition, "fixture", &[], &rotated_env).unwrap();

        assert_eq!(first, reordered);
        assert_ne!(first, rotated);
        assert!(first.starts_with("sha256:"));
        assert!(!first.contains("secret-one"));
    }
}

#[cfg(test)]
pub(super) async fn cleanup_fixture_session(
    adapter: &str,
    behavior: super::service_shutdown::fixture::CloseBehavior,
) -> (
    Arc<dyn McpSession>,
    super::service_shutdown::fixture::CloseControl,
) {
    macro_rules! session {
        ($client:ty, $session:ident) => {{
            let (client, control) = <$client>::cleanup_fixture(behavior).await;
            (
                Arc::new($session {
                    client: Mutex::new(Some(Arc::new(client))),
                    disabled_tools: vec![],
                }) as Arc<dyn McpSession>,
                control,
            )
        }};
    }
    match adapter {
        "legacy-stdio" => session!(RmcpLegacyStdioClient, LegacyRmcpSession),
        "modern-stdio" => session!(RmcpModernStdioClient, ModernRmcpSession),
        "legacy-http" => session!(RmcpLegacyHttpClient, LegacyHttpSession),
        "modern-http" => session!(RmcpModernHttpClient, ModernHttpSession),
        _ => panic!("unknown adapter"),
    }
}

#[cfg(test)]
pub(crate) fn qualification_header(
    server_id: &str,
    name: &str,
    value: &str,
) -> Result<String, McpRuntimeError> {
    resolve_remote_header_value(server_id, name, value)
}
