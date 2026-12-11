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
use tauri::{ipc::Channel, State, WebviewWindow};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

#[derive(Default)]
pub(crate) struct PrivateCalls(Mutex<HashMap<String, PendingCall>>);

struct PendingCall {
    id: String,
    answer: Option<oneshot::Sender<http::HeaderValue>>,
    cancel: CancellationToken,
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PrivateCallPrompt {
    id: String,
    destination: String,
    tool_name: String,
}

fn unavailable() -> McpRuntimeError {
    McpRuntimeError::new(
        "MCP_PRIVATE_CALL_UNAVAILABLE",
        "Private authentication is unavailable for this MCP operation.",
    )
}

fn failed() -> McpRuntimeError {
    McpRuntimeError::new(
        "MCP_PRIVATE_CALL_FAILED",
        "The private MCP call could not be confirmed.",
    )
}

fn destination(definition: &McpServerDefinition, tool: &str) -> Option<String> {
    let McpTransport::StreamableHttp { url, headers } = &definition.transport else {
        return None;
    };
    if definition.enabled != Some(true)
        || matches!(
            definition.authorization,
            Some(McpAuthorization::OAuth { .. })
        )
        || headers
            .keys()
            .any(|name| name.eq_ignore_ascii_case("authorization"))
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
    key: &McpRuntimeKey,
    tool_id: &str,
) -> Result<(Value, McpServerDefinition), McpRuntimeError> {
    let snapshot = manager
        .get_snapshot(&key.project_ids)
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
    calls: State<'_, PrivateCalls>,
    admission_runtime: State<'_, crate::db::chat_admission::runtime::ChatAdmissionRuntime>,
    ai_state: State<'_, crate::ai::AiState>,
    window: WebviewWindow,
    selector: McpRuntimeSelector,
    tool_name: String,
    arguments: Value,
    result_selection: Option<PrivateResultSelection>,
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
    {
        return Err(unavailable());
    }
    let key = McpRuntimeKey {
        server_id: selector.server_id,
        project_id: None,
        project_ids: selector.project_ids,
        config_generation: 0,
    };
    let tool_id = build_mcp_tool_id(&key.server_id, &tool_name);
    let (approved_definition, definition) = current_definition(&manager, &key, &tool_id).await?;
    let destination = destination(&definition, &tool_name).ok_or_else(unavailable)?;

    let id = uuid::Uuid::new_v4().to_string();
    let (answer, received) = oneshot::channel();
    let cancel = CancellationToken::new();
    let owner = window.label();
    {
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
                answer: Some(answer),
                cancel: cancel.clone(),
            },
        );
    }
    let _lease = CallLease {
        calls: calls.inner(),
        owner,
    };
    channel
        .send(PrivateCallPrompt {
            id,
            destination,
            tool_name: tool_name.clone(),
        })
        .map_err(|_| unavailable())?;
    let header = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Ok(PrivateCallOutcome::Declined),
        response = tokio::time::timeout(Duration::from_secs(120), received) => match response {
            Ok(Ok(header)) => header,
            Ok(Err(_)) => return Ok(PrivateCallOutcome::Declined),
            Err(_) => return Ok(PrivateCallOutcome::Expired),
        }
    };

    let manager = manager.inner().clone();
    let operation = move |native_cancel: CancellationToken| async move {
        let _authority = tokio::select! {
            guard = manager.lock_mcp_runtime_configuration() => guard,
            _ = cancel.cancelled() => return Err(failed()),
            _ = native_cancel.cancelled() => return Err(failed()),
        };
        let (current_definition, current) = current_definition(&manager, &key, &tool_id).await?;
        if current_definition != approved_definition {
            return Err(unavailable());
        }
        let call_cancel = cancel.child_token();
        let call = private_http_call(
            key,
            current,
            tool_name,
            arguments,
            header,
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

fn bearer_header(value: &str) -> Option<http::HeaderValue> {
    if value.is_empty() || value.len() > 4096 || value.bytes().any(|b| !b.is_ascii_graphic()) {
        return None;
    }
    http::HeaderValue::from_str(&format!("Bearer {value}")).ok()
}

#[tauri::command]
pub(crate) fn mcp_private_reply(
    calls: State<'_, PrivateCalls>,
    window: WebviewWindow,
    id: String,
    value: Option<String>,
) -> Result<(), McpRuntimeError> {
    let mut pending = calls.0.lock().unwrap_or_else(|e| e.into_inner());
    let call = pending
        .get_mut(window.label())
        .filter(|call| call.id == id)
        .ok_or_else(unavailable)?;
    let Some(value) = value else {
        call.cancel.cancel();
        return Ok(());
    };
    let header = bearer_header(&value).ok_or_else(unavailable)?;
    call.answer
        .take()
        .ok_or_else(unavailable)?
        .send(header)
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
        assert_eq!(
            destination(&definition, "allowed").as_deref(),
            Some("https://example.test/mcp")
        );
        assert!(destination(&definition, "blocked").is_none());
        let McpTransport::StreamableHttp { headers, .. } = &mut definition.transport else {
            unreachable!()
        };
        headers.insert("AUTHORIZATION".into(), "already configured".into());
        assert!(destination(&definition, "allowed").is_none());
        let McpTransport::StreamableHttp { url, headers } = &mut definition.transport else {
            unreachable!()
        };
        headers.clear();
        *url = "http://example.test/mcp".into();
        assert!(destination(&definition, "allowed").is_none());
        assert!(bearer_header("synthetic\r\nheader").is_none());
        assert_eq!(bearer_header("synthetic").unwrap(), "Bearer synthetic");
    }
}
