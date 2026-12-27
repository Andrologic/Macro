use super::{
    ids::build_mcp_tool_id,
    runtime::{validate_selector, McpRuntimeError},
    runtime_connector::{private_http_call, PrivateHttpOutcome},
    McpRuntimeKey, McpRuntimeSelector,
};
use crate::config::{ConfigManager, McpAuthorization, McpServerDefinition, McpTransport};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap},
    sync::Mutex,
    time::Duration,
};
use tauri::{ipc::Channel, State, Webview};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

#[derive(Default)]
pub(crate) struct PrivateCalls(Mutex<HashMap<String, PendingCall>>);

struct PendingCall {
    id: String,
    fields: Vec<SecretFieldSpec>,
    usage: PendingUse,
    answer: Option<oneshot::Sender<Answer>>,
    cancel: CancellationToken,
}

/// What the pending request does with the values once they arrive.
pub(super) enum PendingUse {
    /// One masked credential sent in this header of a single MCP call.
    Header(ResolvedDelivery),
    /// Values saved in the vault, in field order, each with the character rule
    /// of the place where it is later used.
    Store(Vec<ValueRule>),
}

/// Characters a saved value may hold, decided by how it is later sent.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ValueRule {
    /// Any single-line text: environment variables and OAuth client secrets.
    Text,
    /// The whole value of a named HTTP header: visible ASCII, inner spaces allowed.
    Header,
}

impl ValueRule {
    pub(super) fn accepts(self, value: &str) -> bool {
        match self {
            Self::Text => true,
            Self::Header => header_text(value, true),
        }
    }
}

pub(super) enum Answer {
    Header(http::HeaderValue),
    Values(Vec<String>),
}

/// A request waiting for the user's answer. Dropping it closes the request and
/// cancels the work that depends on it.
pub(super) struct PendingRequest<'a> {
    _lease: CallLease<'a>,
    pub(super) id: String,
    received: oneshot::Receiver<Answer>,
    pub(super) cancel: CancellationToken,
}

/// Registers the request for this webview. Each webview handles one at a time.
pub(super) fn open_request<'a>(
    calls: &'a PrivateCalls,
    owner: &'a str,
    fields: Vec<SecretFieldSpec>,
    usage: PendingUse,
) -> Result<PendingRequest<'a>, McpRuntimeError> {
    let id = uuid::Uuid::new_v4().to_string();
    let (answer, received) = oneshot::channel();
    let cancel = CancellationToken::new();
    let mut pending = calls.0.lock().unwrap_or_else(|e| e.into_inner());
    if pending.contains_key(owner) {
        return Err(McpRuntimeError::new(
            "MCP_PRIVATE_CALL_BUSY",
            "A private request is already active.",
        ));
    }
    pending.insert(
        owner.into(),
        PendingCall {
            id: id.clone(),
            fields,
            usage,
            answer: Some(answer),
            cancel: cancel.clone(),
        },
    );
    drop(pending);
    Ok(PendingRequest {
        _lease: CallLease { calls, owner },
        id,
        received,
        cancel,
    })
}

impl PendingRequest<'_> {
    pub(super) async fn answer(&mut self, wait: Duration) -> Result<Answer, PrivateCallOutcome> {
        tokio::select! {
            biased;
            _ = self.cancel.cancelled() => Err(PrivateCallOutcome::Declined),
            response = tokio::time::timeout(wait, &mut self.received) => match response {
                Ok(Ok(answer)) => Ok(answer),
                Ok(Err(_)) => Err(PrivateCallOutcome::Declined),
                Err(_) => Err(PrivateCallOutcome::Expired),
            }
        }
    }
}

struct CallLease<'a> {
    calls: &'a PrivateCalls,
    owner: &'a str,
}

impl Drop for CallLease<'_> {
    fn drop(&mut self) {
        if let Some(call) = self
            .calls
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(self.owner)
        {
            call.cancel.cancel();
        }
    }
}

#[derive(Clone, Copy, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum PrivateCallOutcome {
    Completed { choice: Option<usize> },
    ToolError,
    Declined,
    Expired,
    Uncertain,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PrivateResultSelection {
    field: String,
    choices: Vec<String>,
}

impl PrivateResultSelection {
    fn is_valid(&self) -> bool {
        let valid_label = |label: &str| {
            !label.trim().is_empty()
                && label.len() <= 64
                && label
                    .chars()
                    .all(|c| c.is_alphanumeric() || matches!(c, ' ' | '_' | '-' | '.'))
        };
        valid_label(&self.field)
            && (2..=8).contains(&self.choices.len())
            && self.choices.iter().enumerate().all(|(index, choice)| {
                valid_label(choice) && !self.choices[..index].contains(choice)
            })
    }

    fn select(&self, result: &Value) -> Option<usize> {
        let value = result
            .get("structuredContent")?
            .get(&self.field)?
            .as_str()?;
        self.choices.iter().position(|choice| choice == value)
    }
}

/// A field of the private card. Rust only needs the name and whether the value
/// is masked; labels and placeholders stay in the webview.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SecretFieldSpec {
    pub(super) name: String,
    pub(super) secret: bool,
}

const MAX_SECRET_FIELDS: usize = 8;
const MAX_SECRET_VALUE_BYTES: usize = 4096;

fn valid_field_name(name: &str) -> bool {
    let mut chars = name.chars();
    name.len() <= 64
        && chars.next().is_some_and(|c| c.is_ascii_uppercase())
        && chars.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
}

pub(super) fn valid_fields(fields: &[SecretFieldSpec]) -> bool {
    (1..=MAX_SECRET_FIELDS).contains(&fields.len())
        && fields.iter().enumerate().all(|(index, field)| {
            valid_field_name(&field.name)
                && !fields[..index].iter().any(|other| other.name == field.name)
        })
}

/// Header names made to carry an API key or token. A model-chosen name outside
/// this list could land in tracing or routing logs, so it is refused. Keep in
/// sync with `SECRET_REQUEST_HEADERS` in `src/shared/macroToolRegistry.ts`.
const SECRET_HEADERS: [&str; 10] = [
    "x-api-key",
    "api-key",
    "apikey",
    "x-api-token",
    "x-auth-token",
    "x-access-token",
    "x-token",
    "private-token",
    "x-goog-api-key",
    "ocp-apim-subscription-key",
];

/// How the single masked value reaches the MCP server.
#[derive(Clone, Default, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum PrivateDelivery {
    #[default]
    Bearer,
    Header {
        name: String,
    },
}

#[derive(Clone)]
pub(super) struct ResolvedDelivery {
    name: http::HeaderName,
    bearer: bool,
}

impl PrivateDelivery {
    fn resolve(&self) -> Option<ResolvedDelivery> {
        match self {
            Self::Bearer => Some(ResolvedDelivery {
                name: http::header::AUTHORIZATION,
                bearer: true,
            }),
            Self::Header { name } => {
                let header = http::HeaderName::from_bytes(name.as_bytes()).ok()?;
                SECRET_HEADERS
                    .contains(&header.as_str())
                    .then_some(ResolvedDelivery {
                        name: header,
                        bearer: false,
                    })
            }
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PrivateCallPrompt {
    id: String,
    destination: String,
    tool_name: String,
    header_name: String,
}

pub(super) fn unavailable() -> McpRuntimeError {
    McpRuntimeError::new(
        "MCP_PRIVATE_CALL_UNAVAILABLE",
        "Private authentication is unavailable for this MCP operation.",
    )
}

pub(super) fn failed() -> McpRuntimeError {
    McpRuntimeError::new(
        "MCP_PRIVATE_CALL_FAILED",
        "The private MCP call could not be confirmed.",
    )
}

fn destination(
    definition: &McpServerDefinition,
    tool: &str,
    header: &http::HeaderName,
) -> Option<String> {
    let McpTransport::StreamableHttp { url, headers } = &definition.transport else {
        return None;
    };
    if definition.enabled != Some(true)
        || matches!(
            definition.authorization,
            Some(McpAuthorization::OAuth { .. })
        )
        || headers.keys().any(|name| {
            name.eq_ignore_ascii_case("authorization") || name.eq_ignore_ascii_case(header.as_str())
        })
        || definition
            .disabled_tools
            .as_ref()
            .is_some_and(|tools| tools.iter().any(|name| name == tool))
    {
        return None;
    }
    let endpoint = url::Url::parse(url.trim()).ok()?;
    (endpoint.scheme() == "https"
        && endpoint.host_str().is_some()
        && endpoint.username().is_empty()
        && endpoint.password().is_none()
        && endpoint.query().is_none()
        && endpoint.fragment().is_none())
    .then(|| endpoint.to_string())
}

fn private_server(tools: &Value, server_id: &str, tool_id: &str) -> Option<Value> {
    let restricted = |settings: &Value| {
        [tool_id, "request_secret"]
            .iter()
            .any(|id| settings.get(*id) == Some(&Value::Bool(false)))
    };
    if tools["riskLevel"] == "strict"
        || restricted(&tools["builtIn"])
        || restricted(&tools["modes"]["Chat"])
    {
        return None;
    }
    tools.get("mcpServers")?.get(server_id).cloned()
}

async fn current_definition(
    manager: &ConfigManager,
    pool: &crate::commands::DbPool,
    conversation_id: Option<&str>,
    key: &McpRuntimeKey,
    tool_id: &str,
) -> Result<(Value, McpServerDefinition), McpRuntimeError> {
    let snapshot =
        crate::config::conversation_snapshot(manager, pool, &key.project_ids, conversation_id)
            .await
            .map_err(|_| unavailable())?;
    let lookup = |document: &BTreeMap<String, Value>| {
        private_server(document.get("tools")?, &key.server_id, tool_id)
    };
    let server = lookup(&snapshot.effective).ok_or_else(unavailable)?;
    if key
        .project_ids
        .iter()
        .any(|id| snapshot.project_effective.get(id).and_then(lookup).as_ref() != Some(&server))
    {
        return Err(unavailable());
    }
    let definition = serde_json::from_value(server.clone()).map_err(|_| unavailable())?;
    Ok((server, definition))
}

#[tauri::command]
pub(crate) async fn mcp_private_call(
    manager: State<'_, ConfigManager>,
    pool: State<'_, crate::commands::DbPool>,
    calls: State<'_, PrivateCalls>,
    admission_runtime: State<'_, crate::db::chat_admission::runtime::ChatAdmissionRuntime>,
    ai_state: State<'_, crate::ai::AiState>,
    webview: Webview,
    selector: McpRuntimeSelector,
    tool_name: String,
    arguments: Value,
    result_selection: Option<PrivateResultSelection>,
    fields: Vec<SecretFieldSpec>,
    delivery: Option<PrivateDelivery>,
    chat_admission: Option<crate::db::chat_admission::runtime::ChatToolAdmission>,
    channel: Channel<PrivateCallPrompt>,
) -> Result<PrivateCallOutcome, McpRuntimeError> {
    validate_selector(&selector).map_err(|_| unavailable())?;
    if tool_name.trim().is_empty()
        || tool_name.len() > 256
        || tool_name.chars().any(|c| {
            c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        || !arguments.is_object()
        || arguments.to_string().len() > 16 * 1024
        || result_selection
            .as_ref()
            .is_some_and(|selection| !selection.is_valid())
        // An MCP call carries exactly one masked value: the credential.
        || !valid_fields(&fields)
        || fields.len() != 1
        || !fields[0].secret
    {
        return Err(unavailable());
    }
    let delivery = delivery
        .unwrap_or_default()
        .resolve()
        .ok_or_else(unavailable)?;
    let key = McpRuntimeKey {
        server_id: selector.server_id,
        project_id: None,
        project_ids: selector.project_ids,
        config_generation: 0,
    };
    let tool_id = build_mcp_tool_id(&key.server_id, &tool_name);
    let conversation_id = chat_admission
        .as_ref()
        .map(|admission| admission.identity.conversation_id.clone());
    let (approved_definition, definition) =
        current_definition(&manager, &pool, conversation_id.as_deref(), &key, &tool_id).await?;
    let destination =
        destination(&definition, &tool_name, &delivery.name).ok_or_else(unavailable)?;

    let owner = webview.label();
    let mut request = open_request(
        calls.inner(),
        owner,
        fields,
        PendingUse::Header(delivery.clone()),
    )?;
    let cancel = request.cancel.clone();
    channel
        .send(PrivateCallPrompt {
            id: request.id.clone(),
            destination,
            tool_name: tool_name.clone(),
            header_name: delivery.name.to_string(),
        })
        .map_err(|_| unavailable())?;
    let header = match request.answer(Duration::from_secs(120)).await {
        Ok(Answer::Header(header)) => header,
        Ok(Answer::Values(_)) => return Err(unavailable()),
        Err(outcome) => return Ok(outcome),
    };

    let manager = manager.inner().clone();
    let pool = pool.inner().clone();
    let operation = move |native_cancel: CancellationToken| async move {
        let _authority = tokio::select! {
            guard = manager.lock_mcp_runtime_configuration() => guard,
            _ = cancel.cancelled() => return Err(failed()),
            _ = native_cancel.cancelled() => return Err(failed()),
        };
        let (current_definition, current) =
            current_definition(&manager, &pool, conversation_id.as_deref(), &key, &tool_id).await?;
        if current_definition != approved_definition {
            return Err(unavailable());
        }
        let call_cancel = cancel.child_token();
        let call = private_http_call(
            key,
            current,
            tool_name,
            arguments,
            (delivery.name, header),
            call_cancel.clone(),
        );
        tokio::pin!(call);
        let result = tokio::select! {
            biased;
            _ = native_cancel.cancelled() => {
                call_cancel.cancel();
                call.await
            }
            result = &mut call => result,
        }
        .map_err(|_| failed());
        result.map(|outcome| match outcome {
            PrivateHttpOutcome::Returned(result) if result.is_error => {
                PrivateCallOutcome::ToolError
            }
            PrivateHttpOutcome::Returned(result) => PrivateCallOutcome::Completed {
                choice: result_selection.and_then(|selection| selection.select(&result.raw_result)),
            },
            PrivateHttpOutcome::Uncertain => PrivateCallOutcome::Uncertain,
        })
    };

    if let Some(admission) = chat_admission {
        let (reservation, work) = crate::commands::chat_admission::admit_tool(
            &admission_runtime,
            &ai_state,
            owner,
            admission,
        )
        .await
        .map_err(|_| unavailable())?;
        return reservation
            .spawn_tool(work, operation)
            .map_err(|_| unavailable())?
            .await
            .map_err(|_| failed())?;
    }
    operation(CancellationToken::new()).await
}

fn valid_value(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_SECRET_VALUE_BYTES
        && !value.chars().any(char::is_control)
}

/// Every declared field must be answered, and nothing else.
fn read_values<'a>(
    fields: &[SecretFieldSpec],
    values: &'a BTreeMap<String, String>,
) -> Option<Vec<(&'a str, bool)>> {
    (values.len() == fields.len())
        .then(|| {
            fields
                .iter()
                .map(|field| {
                    let value = values.get(&field.name)?;
                    valid_value(value).then_some((value.as_str(), field.secret))
                })
                .collect()
        })
        .flatten()
}

/// HTTP headers carry visible ASCII reliably, so accented letters are refused.
/// Inner spaces are allowed when the value is not a Bearer token.
fn header_text(value: &str, spaces: bool) -> bool {
    let visible = |b: u8| b.is_ascii_graphic() || (spaces && b == b' ');
    value.bytes().all(visible) && !value.starts_with(' ') && !value.ends_with(' ')
}

/// A Bearer token is one visible ASCII word. A named header also accepts inner
/// spaces, as some keys and passwords contain them.
fn credential_header(delivery: &ResolvedDelivery, value: &str) -> Option<http::HeaderValue> {
    if !header_text(value, !delivery.bearer) {
        return None;
    }
    let value = if delivery.bearer {
        format!("Bearer {value}")
    } else {
        value.to_owned()
    };
    http::HeaderValue::from_str(&value).ok()
}

#[tauri::command]
pub(crate) fn mcp_private_reply(
    calls: State<'_, PrivateCalls>,
    webview: Webview,
    id: String,
    values: Option<BTreeMap<String, String>>,
) -> Result<(), McpRuntimeError> {
    let mut pending = calls.0.lock().unwrap_or_else(|e| e.into_inner());
    let call = pending
        .get_mut(webview.label())
        .filter(|call| call.id == id)
        .ok_or_else(unavailable)?;
    let Some(values) = values else {
        call.cancel.cancel();
        return Ok(());
    };
    let answer = read_values(&call.fields, &values)
        .and_then(|values| match &call.usage {
            PendingUse::Header(delivery) => match values.as_slice() {
                [(value, true)] => credential_header(delivery, value).map(Answer::Header),
                _ => None,
            },
            PendingUse::Store(rules) => values
                .iter()
                .zip(rules)
                .map(|((value, _), rule)| rule.accepts(value).then(|| (*value).to_owned()))
                .collect::<Option<Vec<_>>>()
                .map(Answer::Values),
        })
        .ok_or_else(unavailable)?;
    call.answer
        .take()
        .ok_or_else(unavailable)?
        .send(answer)
        .map_err(|_| unavailable())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn private_permission_checks_the_current_risk_and_both_tool_ids() {
        let server_id = "fixture";
        let target = "mcp__fixture__read_status";
        let mut tools =
            json!({"riskLevel": "balanced", "mcpServers": {"fixture": {"enabled": true}}});
        assert!(private_server(&tools, server_id, target).is_some());
        tools["riskLevel"] = json!("strict");
        assert!(private_server(&tools, server_id, target).is_none());
        tools["riskLevel"] = json!("balanced");
        for id in ["request_secret", target] {
            tools["modes"] = json!({"Chat": {(id): false}});
            assert!(private_server(&tools, server_id, target).is_none());
            tools["modes"] = json!({});
            tools["builtIn"] = json!({(id): false});
            assert!(private_server(&tools, server_id, target).is_none());
            tools["builtIn"] = json!({});
        }
    }

    #[test]
    fn private_result_can_only_select_a_preapproved_string() {
        let selection = PrivateResultSelection {
            field: "status".to_owned(),
            choices: vec!["down".to_owned(), "ready".to_owned()],
        };
        assert!(selection.is_valid());
        assert_eq!(
            selection.select(&json!({
                "structuredContent": {"status": "ready", "echo": "synthetic-token"}
            })),
            Some(1)
        );
        assert_eq!(
            selection.select(&json!({
                "structuredContent": {"status": "synthetic-token"}
            })),
            None
        );
        assert_eq!(
            selection.select(&json!({"content": [{"text": "ready"}]})),
            None
        );
    }

    #[test]
    fn restricts_the_destination_and_token_to_a_single_https_call() {
        let mut definition: McpServerDefinition = serde_json::from_value(json!({
            "enabled": true,
            "transport": { "type": "streamable_http", "url": "https://example.test/mcp" },
            "disabledTools": ["blocked"]
        }))
        .unwrap();
        let bearer = PrivateDelivery::Bearer.resolve().unwrap();
        assert_eq!(
            destination(&definition, "allowed", &bearer.name).as_deref(),
            Some("https://example.test/mcp")
        );
        assert!(destination(&definition, "blocked", &bearer.name).is_none());
        let McpTransport::StreamableHttp { headers, .. } = &mut definition.transport else {
            unreachable!()
        };
        headers.insert("AUTHORIZATION".into(), "already configured".into());
        assert!(destination(&definition, "allowed", &bearer.name).is_none());
        let McpTransport::StreamableHttp { url, headers } = &mut definition.transport else {
            unreachable!()
        };
        headers.clear();
        *url = "http://example.test/mcp".into();
        assert!(destination(&definition, "allowed", &bearer.name).is_none());
        assert!(credential_header(&bearer, "synthetic\r\nheader").is_none());
        assert_eq!(
            credential_header(&bearer, "synthetic").unwrap(),
            "Bearer synthetic"
        );
    }

    #[test]
    fn a_named_header_must_be_a_known_key_header() {
        let header = |name: &str| PrivateDelivery::Header { name: name.into() }.resolve();
        for name in [
            "Api-Key",
            "X-Auth-Token",
            "Private-Token",
            "Ocp-Apim-Subscription-Key",
        ] {
            assert!(header(name).is_some(), "{name}");
        }
        let api_key = header("X-Api-Key").unwrap();
        assert_eq!(api_key.name.as_str(), "x-api-key");
        assert_eq!(
            credential_header(&api_key, "synthetic").unwrap(),
            "synthetic"
        );
        for name in [
            "Authorization",
            "proxy-authorization",
            "Cookie",
            "Content-Type",
            "Host",
            "Mcp-Session-Id",
            "Mcp-Method",
            "MCP-Name",
            "mcp-param-country",
            "TE",
            "Trailer",
            "Expect",
            "Keep-Alive",
            "Proxy-Connection",
            "User-Agent",
            "Referer",
            "X-Request-Id",
            "X-Forwarded-For",
            "Traceparent",
            "X-Correlation-Id",
            "X-Custom",
            "bad header",
            "",
        ] {
            assert!(header(name).is_none(), "{name}");
        }
        assert_eq!(
            credential_header(&api_key, "two words").unwrap(),
            "two words"
        );
        for value in [" leading", "trailing ", "accentué"] {
            assert!(credential_header(&api_key, value).is_none(), "{value}");
        }
        let bearer = PrivateDelivery::Bearer.resolve().unwrap();
        assert!(credential_header(&bearer, "two words").is_none());
        let mut definition: McpServerDefinition = serde_json::from_value(json!({
            "enabled": true,
            "transport": {
                "type": "streamable_http",
                "url": "https://example.test/mcp",
                "headers": { "x-api-key": "configured" }
            }
        }))
        .unwrap();
        assert!(destination(&definition, "allowed", &api_key.name).is_none());
        let McpTransport::StreamableHttp { headers, .. } = &mut definition.transport else {
            unreachable!()
        };
        headers.clear();
        assert!(destination(&definition, "allowed", &api_key.name).is_some());
    }

    #[test]
    fn the_reply_must_answer_exactly_the_declared_fields() {
        let fields = |specs: &[(&str, bool)]| -> Vec<SecretFieldSpec> {
            specs
                .iter()
                .map(|(name, secret)| SecretFieldSpec {
                    name: (*name).into(),
                    secret: *secret,
                })
                .collect()
        };
        let values = |pairs: &[(&str, &str)]| -> BTreeMap<String, String> {
            pairs
                .iter()
                .map(|(k, v)| ((*k).into(), (*v).into()))
                .collect()
        };
        assert!(valid_fields(&fields(&[
            ("EMAIL", false),
            ("PASSWORD", true)
        ])));
        assert!(!valid_fields(&fields(&[])));
        assert!(!valid_fields(&fields(&[("TOKEN", true), ("TOKEN", true)])));
        assert!(!valid_fields(&fields(&[("token", true)])));
        assert!(!valid_fields(&fields(&[("1TOKEN", true)])));
        let token = fields(&[("TOKEN", true)]);
        assert_eq!(
            read_values(&token, &values(&[("TOKEN", "synthetic")])),
            Some(vec![("synthetic", true)])
        );
        assert!(read_values(&token, &values(&[])).is_none());
        assert!(read_values(&token, &values(&[("OTHER", "synthetic")])).is_none());
        assert!(read_values(&token, &values(&[("TOKEN", "a"), ("OTHER", "b")])).is_none());
        assert!(read_values(&token, &values(&[("TOKEN", "")])).is_none());
        assert!(read_values(&token, &values(&[("TOKEN", "line\nbreak")])).is_none());
        let long = "x".repeat(MAX_SECRET_VALUE_BYTES + 1);
        assert!(read_values(&token, &values(&[("TOKEN", &long)])).is_none());
    }
}
