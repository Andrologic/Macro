use super::{
    runtime::{validate_selector, McpRuntimeError},
    runtime_connector::{private_http_call, resolve_server_definition_with_manager},
    McpRuntimeKey, McpRuntimeSelector,
};
use crate::config::{ConfigManager, McpAuthorization, McpServerDefinition, McpTransport};
use serde::Serialize;
use serde_json::Value;
use std::{collections::HashMap, sync::Mutex, time::Duration};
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
#[serde(rename_all = "camelCase")]
pub(crate) enum PrivateCallOutcome {
    Completed,
    ToolError,
    Declined,
    Expired,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PrivateCallPrompt {
    id: String,
    destination: String,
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
    chat_admission: Option<crate::db::chat_admission::runtime::ChatToolAdmission>,
    channel: Channel<PrivateCallPrompt>,
) -> Result<PrivateCallOutcome, McpRuntimeError> {
    validate_selector(&selector).map_err(|_| unavailable())?;
    if tool_name.trim().is_empty()
        || tool_name.len() > 256
        || !arguments.is_object()
        || arguments.to_string().len() > 16 * 1024
    {
        return Err(unavailable());
    }
    let key = McpRuntimeKey {
        server_id: selector.server_id,
        project_id: None,
        project_ids: selector.project_ids,
        config_generation: 0,
    };
    let definition = resolve_server_definition_with_manager(&manager, &key)
        .await
        .map_err(|_| unavailable())?;
    let destination = destination(&definition, &tool_name).ok_or_else(unavailable)?;
    let approved_definition = serde_json::to_value(&definition).map_err(|_| unavailable())?;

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
        .send(PrivateCallPrompt { id, destination })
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
        let current = resolve_server_definition_with_manager(&manager, &key)
            .await
            .map_err(|_| unavailable())?;
        if serde_json::to_value(&current).ok().as_ref() != Some(&approved_definition) {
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
        result.map(|is_error| {
            if is_error {
                PrivateCallOutcome::ToolError
            } else {
                PrivateCallOutcome::Completed
            }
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
