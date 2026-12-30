use super::session::{ensure_fresh_secret, force_refresh_secret};
use super::types::{
    extract_response_error, read_error_response, AiChatMessageContent, AiChatRequest,
    AiStreamChunkEvent, AiStreamDoneEvent, AiStreamErrorEvent, AiToolCall, AiToolCallFunction,
    ChatGptResponsesRequest, ResponsesContentItem, ResponsesMessageItem, DEFAULT_ORIGINATOR,
};
use crate::ai::{emit_timeline, ProviderTimeline};
use crate::db::models::ProviderConfig;
use crate::db::repository;
use crate::secrets::ChatGptSecret;
use futures::StreamExt;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use reqwest::StatusCode;
use serde_json::{json, Value};
use sqlx::SqlitePool;
use std::str;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const RESPONSE_HEADERS_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_SSE_BUFFER_BYTES: usize = 1_048_576;

#[derive(Debug, Default, Clone)]
struct StreamingCompletionAccumulator {
    output_text: String,
    output_items: Vec<Value>,
    response_id: Option<String>,
    reasoning_summary: String,
}

impl StreamingCompletionAccumulator {
    fn finish(self, request_id: String, terminal: &Value) -> Result<AiStreamDoneEvent, String> {
        let items = canonical_output_items(
            extract_completed_items(terminal)
                .map(Vec::as_slice)
                .unwrap_or_default(),
            self.output_items,
        );
        let tool_calls = extract_completed_tool_calls(&items)?;
        let provider_input_items =
            optional_output_items(normalize_provider_input_items_for_replay(&items)?);
        let reason = if terminal["type"] == "response.completed" {
            "completed"
        } else {
            extract_incomplete_reason(terminal)
        };

        Ok(AiStreamDoneEvent {
            usage: crate::ai::types::AiTokenUsage::from_provider(&terminal["response"]["usage"]),
            request_id,
            output_text: select_best_output_text(
                extract_completed_output_text(terminal),
                &self.output_text,
            ),
            visible_text: None,
            tool_calls,
            response_id: extract_response_id(terminal).or(self.response_id),
            output_items: optional_output_items(items),
            provider_input_items,
            provider_turn_state: None,
            reasoning_summary: select_best_optional_text(
                extract_completed_reasoning_summary(terminal),
                &self.reasoning_summary,
            ),
            tool_traces: None,
            hidden_context: None,
            accepted_submission_ids: None,
            completion_reason: Some(reason.to_string()),
        })
    }
}

pub(crate) async fn stream_chat(
    app_handle: AppHandle,
    pool: SqlitePool,
    request: AiChatRequest,
    reservation: crate::ai::stream_tasks::StreamReservation,
    work: std::sync::Arc<crate::ai::provider_work::ProviderWork>,
) -> Result<(), String> {
    let task_request_id = request.request_id.clone();
    let task_provider_id = request.provider_id.clone();
    let app_for_task = app_handle.clone();
    let task_started_at = Instant::now();

    reservation.spawn_with_work(work.clone(), move |cancel| async move {
        let result = tokio::select! {
            biased;
            _ = cancel.cancelled() => Err("AI stream cancelled.".to_string()),
            result = stream_chat_inner(app_for_task.clone(), pool, request, &work) => result,
        };
        if let Err(message) = &result {
            emit_timeline(
                &app_for_task,
                &task_request_id,
                &task_provider_id,
                "chatgpt",
                task_started_at,
                "error",
            );
            let _ = app_for_task.emit(
                "ai:error",
                AiStreamErrorEvent {
                    request_id: task_request_id.clone(),
                    message: message.clone(),
                    status: None,
                },
            );
        }
        result
    })
}

async fn stream_chat_inner(
    app_handle: AppHandle,
    pool: SqlitePool,
    request: AiChatRequest,
    work: &crate::ai::provider_work::ProviderWork,
) -> Result<(), String> {
    let started_at = Instant::now();
    let timeline = ProviderTimeline::new(
        &app_handle,
        &request.request_id,
        &request.provider_id,
        "chatgpt",
        started_at,
    );
    timeline.emit("backend_task_started");
    let provider = repository::get_provider_config(&pool, &request.provider_id)
        .await
        .map_err(|error| error.to_string())?
        .ok_or_else(|| format!("Provider {} not found.", request.provider_id))?;
    crate::core::provider_endpoint::validate_provider_endpoint(
        &provider.base_url,
        provider.is_local,
    )
    .map_err(str::to_string)?;
    let body = build_responses_request(&request)?;
    let client = work
        .configure_http_client(reqwest::Client::builder())
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| error.to_string())?;

    let secret_started_at = Instant::now();
    let secret = ensure_fresh_secret(&pool, &request.provider_id).await?;
    if secret_started_at.elapsed().as_millis() > 50 {
        timeline.emit("auth_ready");
    }
    timeline.emit("provider_request_sent");
    let (response, attempt) = send_chatgpt_request_with_refresh(
        &client,
        &provider,
        &request,
        &secret,
        body,
        work,
        || async {
            let refreshed = force_refresh_secret(&pool, &request.provider_id, &secret).await?;
            timeline.emit("auth_refreshed");
            timeline.emit("provider_request_sent");
            Ok(refreshed)
        },
    )
    .await?;

    let mut stream = response.bytes_stream();
    let mut parser = SseParser::default();
    let mut saw_completed = false;
    let mut saw_terminal = false;
    let mut completion_accumulator = StreamingCompletionAccumulator::default();
    let mut emitted_first_provider_event = false;
    let mut emitted_first_token = false;

    'stream: loop {
        let chunk = match tokio::time::timeout(STREAM_IDLE_TIMEOUT, stream.next()).await {
            Ok(Some(chunk)) => chunk,
            Ok(None) => break,
            Err(_) => {
                return Err(format!(
                    "ChatGPT stream was idle for more than {} seconds.",
                    STREAM_IDLE_TIMEOUT.as_secs()
                ));
            }
        };
        let chunk = chunk.map_err(|error| format!("Failed to read ChatGPT stream: {}", error))?;
        let mut completed = false;
        let events = parser.push(&chunk)?;
        if !emitted_first_provider_event && !events.is_empty() {
            emitted_first_provider_event = true;
            timeline.emit("first_provider_event");
        }
        let terminal = process_sse_events_until_terminal(events, |event| {
            completed = process_sse_event(
                &app_handle,
                &request,
                event,
                &mut completion_accumulator,
                started_at,
                &mut emitted_first_token,
            )?;
            Ok(completed)
        })?;
        saw_completed |= completed;
        saw_terminal |= terminal;
        if terminal {
            break 'stream;
        }
    }
    drop(stream);

    if !saw_terminal {
        let mut completed = false;
        let events = parser.finish()?;
        if !emitted_first_provider_event && !events.is_empty() {
            timeline.emit("first_provider_event");
        }
        let _terminal = process_sse_events_until_terminal(events, |event| {
            completed = process_sse_event(
                &app_handle,
                &request,
                event,
                &mut completion_accumulator,
                started_at,
                &mut emitted_first_token,
            )?;
            Ok(completed)
        })?;
        saw_completed |= completed;
    }

    if !saw_completed {
        attempt.uncertain().await?;
        timeline.emit("done");
        let done = completion_accumulator.finish(request.request_id, &Value::Null)?;
        app_handle
            .emit("ai:done", done)
            .map_err(|error| error.to_string())?;
    }

    Ok(())
}

// A rejected field is safe to omit only before a stream has started.
// Invalid values, auth errors and ambiguous transport failures are distinct.
fn unsupported_output_limit(body: &str) -> bool {
    let payload = serde_json::from_str::<Value>(body).unwrap_or(Value::Null);
    let error = payload.get("error").unwrap_or(&payload);
    let message = error
        .get("message")
        .or_else(|| payload.get("detail"))
        .and_then(Value::as_str)
        .or_else(|| error.as_str())
        .unwrap_or(body)
        .to_ascii_lowercase();
    let parameter = error.get("param").and_then(Value::as_str);
    if parameter.is_some_and(|p| p != "max_output_tokens") {
        return false;
    }
    let named = parameter.is_some()
        || message
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .any(|word| word == "max_output_tokens");
    named
        && (matches!(
            error["code"].as_str(),
            Some("unsupported_parameter" | "unknown_parameter")
        ) || [
            "unsupported parameter",
            "unknown parameter",
            "not supported",
            "unrecognized request argument",
        ]
        .iter()
        .any(|phrase| message.contains(phrase)))
}

async fn send_chatgpt_request_with_refresh<F, Fut>(
    client: &reqwest::Client,
    provider: &ProviderConfig,
    request: &AiChatRequest,
    secret: &ChatGptSecret,
    mut body: ChatGptResponsesRequest,
    work: &crate::ai::provider_work::ProviderWork,
    refresh: F,
) -> Result<(reqwest::Response, crate::ai::provider_work::ProviderAttempt), String>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<ChatGptSecret, String>>,
{
    let mut refresh = Some(refresh);
    let mut refreshed = None;
    loop {
        let (response, attempt) = send_chatgpt_request(
            client,
            provider,
            request,
            refreshed.as_ref().unwrap_or(secret),
            &body,
            work,
        )
        .await?;
        let status = response.status();
        if status.is_success() {
            return Ok((response, attempt));
        }
        attempt.http_rejection(status).await?;
        if status == StatusCode::UNAUTHORIZED {
            if let Some(refresh) = refresh.take() {
                drop(response);
                refreshed = Some(refresh().await?);
                continue;
            }
        }
        let error = read_error_response(response).await.map_err(|error| {
            format!(
                "Failed to read ChatGPT error {} response body: {}",
                status.as_u16(),
                error
            )
        })?;
        if status == StatusCode::BAD_REQUEST
            && body.max_output_tokens.is_some()
            && unsupported_output_limit(&error)
        {
            body.max_output_tokens = None;
            continue;
        }
        return Err(extract_response_error(status.as_u16(), &error));
    }
}

async fn send_chatgpt_request(
    client: &reqwest::Client,
    provider: &ProviderConfig,
    request: &AiChatRequest,
    secret: &ChatGptSecret,
    body: &ChatGptResponsesRequest,
    work: &crate::ai::provider_work::ProviderWork,
) -> Result<(reqwest::Response, crate::ai::provider_work::ProviderAttempt), String> {
    let account_id = secret
        .account_id
        .clone()
        .ok_or_else(|| "ChatGPT account ID is missing. Reconnect with ChatGPT.".to_string())?;
    let url = format!(
        "{}/codex/responses",
        provider.base_url.trim_end_matches('/')
    );
    let stable_conversation_id = request
        .conversation_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(request.request_id.as_str());

    let url = reqwest::Url::parse(&url).map_err(|error| error.to_string())?;
    let attempt = work
        .independent_request_attempt(&provider.id, url.as_str())
        .await?;
    let outgoing = client
        .post(url)
        .header(CONTENT_TYPE, "application/json")
        .header(ACCEPT, "text/event-stream")
        .header(AUTHORIZATION, format!("Bearer {}", secret.access_token))
        .header("ChatGPT-Account-Id", account_id)
        .header("originator", DEFAULT_ORIGINATOR)
        .header("conversation_id", stable_conversation_id)
        .header("session_id", stable_conversation_id)
        .header("x-client-request-id", request.request_id.to_string())
        .json(body)
        .build()
        .map_err(|error| error.to_string())?;
    attempt.dispatched().await?;
    tokio::time::timeout(RESPONSE_HEADERS_TIMEOUT, client.execute(outgoing))
        .await
        .map_err(|_| {
            format!(
                "ChatGPT response headers timed out after {} seconds.",
                RESPONSE_HEADERS_TIMEOUT.as_secs()
            )
        })?
        .map_err(|error| format!("Failed to send ChatGPT request: {}", error))
        .map(|response| (response, attempt))
}

#[derive(Debug, Default)]
pub(super) struct SseParser {
    input: String,
    event: String,
    utf8_tail: Vec<u8>,
}

impl SseParser {
    pub(super) fn push(&mut self, chunk: &[u8]) -> Result<Vec<String>, String> {
        self.append_utf8(chunk)?;
        Ok(self.drain_events(false))
    }

    pub(super) fn finish(&mut self) -> Result<Vec<String>, String> {
        if !self.utf8_tail.is_empty() {
            return Err("ChatGPT stream ended with invalid UTF-8.".to_string());
        }

        Ok(self.drain_events(true))
    }

    fn append_utf8(&mut self, chunk: &[u8]) -> Result<(), String> {
        let mut bytes = std::mem::take(&mut self.utf8_tail);
        bytes.extend_from_slice(chunk);

        match str::from_utf8(&bytes) {
            Ok(text) => self.input.push_str(text),
            Err(error) => {
                let valid_up_to = error.valid_up_to();
                self.input.push_str(
                    str::from_utf8(&bytes[..valid_up_to])
                        .expect("valid UTF-8 prefix should decode"),
                );
                if error.error_len().is_some() {
                    return Err("ChatGPT stream contained invalid UTF-8.".to_string());
                }
                self.utf8_tail.extend_from_slice(&bytes[valid_up_to..]);
            }
        }

        if self.input.len() + self.event.len() + self.utf8_tail.len() > MAX_SSE_BUFFER_BYTES {
            return Err("ChatGPT SSE buffer exceeded the 1048576-byte limit.".to_string());
        }

        Ok(())
    }

    fn drain_events(&mut self, flush: bool) -> Vec<String> {
        let mut events = Vec::new();
        loop {
            let Some((line_end, terminator_len)) = self.find_line_end(flush) else {
                break;
            };
            let line = self.input[..line_end].to_string();
            self.input.drain(..line_end + terminator_len);
            if line.is_empty() {
                self.dispatch_event(&mut events);
            } else {
                self.append_line(&line);
            }
        }

        if flush {
            if !self.input.is_empty() {
                let line = std::mem::take(&mut self.input);
                self.append_line(&line);
            }
            self.dispatch_event(&mut events);
        }

        events
    }

    fn find_line_end(&self, flush: bool) -> Option<(usize, usize)> {
        let bytes = self.input.as_bytes();
        for index in 0..bytes.len() {
            match bytes[index] {
                b'\n' => return Some((index, 1)),
                b'\r' => {
                    if index + 1 == bytes.len() && !flush {
                        return None;
                    }
                    let terminator_len =
                        usize::from(index + 1 < bytes.len() && bytes[index + 1] == b'\n') + 1;
                    return Some((index, terminator_len));
                }
                _ => {}
            }
        }
        None
    }

    fn append_line(&mut self, line: &str) {
        if !self.event.is_empty() {
            self.event.push('\n');
        }
        self.event.push_str(line);
    }

    fn dispatch_event(&mut self, events: &mut Vec<String>) {
        if !self.event.is_empty() {
            events.push(std::mem::take(&mut self.event));
        }
    }
}

fn process_sse_event(
    app_handle: &AppHandle,
    request: &AiChatRequest,
    value: Value,
    completion_accumulator: &mut StreamingCompletionAccumulator,
    started_at: Instant,
    emitted_first_token: &mut bool,
) -> Result<bool, String> {
    if let Some(response_id) = extract_response_id(&value) {
        completion_accumulator.response_id = Some(response_id);
    }
    let event_type = value
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();

    match event_type {
        "response.output_text.delta" => {
            if let Some(delta) = value.get("delta").and_then(Value::as_str) {
                if !*emitted_first_token {
                    *emitted_first_token = true;
                    emit_timeline(
                        app_handle,
                        &request.request_id,
                        &request.provider_id,
                        "chatgpt",
                        started_at,
                        "first_token",
                    );
                }
                app_handle
                    .emit(
                        "ai:stream",
                        AiStreamChunkEvent {
                            request_id: request.request_id.to_string(),
                            delta: delta.to_string(),
                        },
                    )
                    .map_err(|error| error.to_string())?;
            }
            Ok(false)
        }
        "response.output_text.done" => {
            if let Some(text) = value.get("text").and_then(Value::as_str) {
                merge_output_text(&mut completion_accumulator.output_text, text);
            }
            Ok(false)
        }
        "response.content_part.done" => {
            if let Some(part) = value.get("part").or_else(|| value.get("content_part")) {
                merge_output_text(
                    &mut completion_accumulator.output_text,
                    &extract_output_text_from_content_part(part),
                );
            }
            Ok(false)
        }
        "response.output_item.done" => {
            if let Some(item) = value.get("item") {
                upsert_output_item(&mut completion_accumulator.output_items, item.clone());
                merge_output_text(
                    &mut completion_accumulator.output_text,
                    &extract_output_text_from_output_item(item),
                );
                merge_output_text(
                    &mut completion_accumulator.reasoning_summary,
                    &extract_reasoning_summary_from_output_item(item),
                );
            }
            Ok(false)
        }
        "response.function_call_arguments.done" => {
            accumulate_arguments_done(&mut completion_accumulator.output_items, &value)?;
            Ok(false)
        }
        "response.completed" | "response.incomplete" => {
            let done = std::mem::take(completion_accumulator)
                .finish(request.request_id.clone(), &value)?;
            emit_timeline(
                app_handle,
                &request.request_id,
                &request.provider_id,
                "chatgpt",
                started_at,
                "done",
            );
            app_handle
                .emit("ai:done", done)
                .map_err(|error| error.to_string())?;
            Ok(true)
        }
        _ => Ok(false),
    }
}

fn process_sse_events_until_terminal<F>(events: Vec<String>, mut process: F) -> Result<bool, String>
where
    F: FnMut(Value) -> Result<bool, String>,
{
    for event in events {
        let Some(payload) = extract_sse_data(&event) else {
            continue;
        };
        if payload == "[DONE]" {
            return Ok(true);
        }
        let value: Value = serde_json::from_str(&payload)
            .map_err(|error| format!("Invalid SSE payload: {}", error))?;
        if matches!(value["type"].as_str(), Some("error" | "response.failed")) {
            return Err(extract_stream_error(&value));
        }
        if process(value)? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn extract_incomplete_reason(value: &Value) -> &str {
    let reason = value
        .pointer("/response/incomplete_details/reason")
        .or_else(|| value.pointer("/incomplete_details/reason"))
        .and_then(Value::as_str);
    match reason {
        Some("max_output_tokens" | "max_tokens" | "length") => "length",
        Some(reason) if !reason.trim().is_empty() => reason,
        _ => "incomplete",
    }
}

pub(super) fn extract_sse_data(raw_event: &str) -> Option<String> {
    let data_lines = raw_event
        .split('\n')
        .filter_map(|line| {
            let line = line.strip_suffix('\r').unwrap_or(line);
            let data = line.strip_prefix("data:")?;
            Some(data.strip_prefix(' ').unwrap_or(data).to_string())
        })
        .collect::<Vec<_>>();

    (!data_lines.is_empty()).then(|| data_lines.join("\n"))
}

fn normalize_tool_definition(raw_tool: &Value) -> Result<Value, String> {
    if !raw_tool.is_object() {
        return Err("Tool definitions must be JSON objects.".to_string());
    }

    if raw_tool.get("function").is_some() {
        let function = raw_tool
            .get("function")
            .and_then(Value::as_object)
            .ok_or_else(|| "Invalid function tool definition.".to_string())?;
        let name = function
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| "Tool definition is missing function.name.".to_string())?;
        let description = function
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let parameters = function
            .get("parameters")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({ "type": "object", "properties": {} }));

        return Ok(serde_json::json!({
            "type": "function",
            "name": name,
            "description": description,
            "parameters": parameters,
        }));
    }

    Ok(raw_tool.clone())
}

pub(super) fn build_responses_request(
    request: &AiChatRequest,
) -> Result<ChatGptResponsesRequest, String> {
    let mut instructions = Vec::new();
    let mut input = Vec::new();

    for message in &request.messages {
        match message.role.as_str() {
            "system" => instructions.push(content_to_plain_text(&message.content)),
            "assistant" => {
                if let Some(provider_input_items) = extract_message_provider_input_items(message)? {
                    input.extend(provider_input_items);
                    continue;
                }

                let text = content_to_plain_text(&message.content);
                if !text.trim().is_empty() {
                    input.push(serialize_response_input_item(
                        ResponsesMessageItem::Message {
                            role: "assistant".to_string(),
                            content: build_response_content_items(&message.content, true)?,
                        },
                    )?);
                }
                for tool_call in &message.tool_calls {
                    if tool_call.kind != "function" {
                        continue;
                    }
                    input.push(serialize_response_input_item(
                        ResponsesMessageItem::FunctionCall {
                            call_id: tool_call.id.clone(),
                            name: tool_call.function.name.clone(),
                            arguments: tool_call.function.arguments.clone(),
                        },
                    )?);
                }
            }
            "user" => {
                if let Some(provider_input_items) = extract_message_provider_input_items(message)? {
                    input.extend(provider_input_items);
                    continue;
                }

                input.push(serialize_response_input_item(
                    ResponsesMessageItem::Message {
                        role: "user".to_string(),
                        content: build_response_content_items(&message.content, false)?,
                    },
                )?);
            }
            "tool" => {
                if let Some(provider_input_items) = extract_message_provider_input_items(message)? {
                    input.extend(provider_input_items);
                    continue;
                }

                let call_id = message
                    .tool_call_id
                    .clone()
                    .ok_or_else(|| "Tool message is missing tool_call_id.".to_string())?;
                input.push(serialize_response_input_item(
                    ResponsesMessageItem::FunctionCallOutput {
                        call_id,
                        output: content_to_plain_text(&message.content),
                    },
                )?);
            }
            _ => input.push(serialize_response_input_item(
                ResponsesMessageItem::Message {
                    role: "user".to_string(),
                    content: vec![ResponsesContentItem::InputText {
                        text: content_to_plain_text(&message.content),
                    }],
                },
            )?),
        }
    }

    if input.is_empty() {
        return Err("No chat messages were provided.".to_string());
    }

    let tools = request
        .tools
        .iter()
        .map(normalize_tool_definition)
        .collect::<Result<Vec<_>, _>>()?;

    Ok(ChatGptResponsesRequest {
        max_output_tokens: request.output_limit.filter(|n| *n > 0),
        model: request.model_id.clone(),
        instructions: instructions.join("\n\n").trim().to_string(),
        input,
        tools,
        tool_choice: request
            .tool_choice
            .clone()
            .unwrap_or_else(|| "auto".to_string()),
        parallel_tool_calls: request.parallel_tool_calls.unwrap_or(false),
        reasoning: default_reasoning_config(&request.model_id, request.reasoning_effort.as_deref()),
        prompt_cache_key: request
            .conversation_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string),
        store: false,
        stream: true,
        include: vec!["reasoning.encrypted_content".to_string()],
    })
}

fn serialize_response_input_item(item: ResponsesMessageItem) -> Result<Value, String> {
    serde_json::to_value(item)
        .map_err(|error| format!("Failed to serialize response input item: {}", error))
}

fn extract_message_provider_input_items(
    message: &super::types::AiChatMessage,
) -> Result<Option<Vec<Value>>, String> {
    if let Some(provider_input_items) = message
        .provider_input_items
        .as_ref()
        .filter(|items| !items.is_empty())
    {
        let normalized = normalize_provider_input_items_for_replay(provider_input_items)?;
        if !normalized.is_empty() {
            return Ok(Some(normalized));
        }
    }

    extract_provider_turn_output_items(message.provider_turn_state.as_ref())
}

fn extract_provider_turn_output_items(
    provider_turn_state: Option<&Value>,
) -> Result<Option<Vec<Value>>, String> {
    let Some(provider_turn_state) = provider_turn_state else {
        return Ok(None);
    };

    if provider_turn_state.get("provider").and_then(Value::as_str) != Some("chatgpt") {
        return Ok(None);
    }

    let output_items = provider_turn_state
        .get("output_items")
        .and_then(Value::as_array)
        .ok_or_else(|| "ChatGPT provider_turn_state is missing output_items.".to_string())?
        .clone();

    if output_items.is_empty() {
        return Ok(None);
    }

    let normalized = normalize_provider_input_items_for_replay(&output_items)?;
    if normalized.is_empty() {
        return Ok(None);
    }

    Ok(Some(normalized))
}

pub(super) fn normalize_provider_input_items_for_replay(
    output_items: &[Value],
) -> Result<Vec<Value>, String> {
    let mut normalized = Vec::new();

    for item in output_items {
        if item.get("type").and_then(Value::as_str) == Some("chat_completion_message") {
            if item.get("role").and_then(Value::as_str) == Some("tool") {
                let converted = json!({"type":"function_call_output", "call_id":item.get("tool_call_id"),
                    "output":item.get("content"), "macro_tool_result":item.get("macro_tool_result")});
                if let Some(replay) = normalize_provider_input_item_for_replay(&converted)? {
                    normalized.push(replay);
                }
            } else {
                let content = item.get("content").cloned().unwrap_or(Value::Null);
                let content = if let Some(text) = content.as_str() {
                    json!([{"type":"output_text", "text":text}])
                } else {
                    content
                };
                let converted = json!({"type":"message", "role":"assistant", "content":content});
                if let Some(replay) = normalize_message_item_for_replay(&converted)? {
                    normalized.push(replay);
                }
                if let Some(calls) = item.get("tool_calls").and_then(Value::as_array) {
                    for call in calls {
                        let converted = json!({"type":"function_call", "call_id":call.get("id"),
                            "name":call.get("function").and_then(|v| v.get("name")),
                            "arguments":call.get("function").and_then(|v| v.get("arguments"))});
                        if let Some(replay) = normalize_provider_input_item_for_replay(&converted)?
                        {
                            normalized.push(replay);
                        }
                    }
                }
            }
            continue;
        }
        if let Some(replay_item) = normalize_provider_input_item_for_replay(item)? {
            normalized.push(replay_item);
        }
    }

    Ok(normalized)
}

fn normalize_provider_input_item_for_replay(item: &Value) -> Result<Option<Value>, String> {
    let kind = item.get("type").and_then(Value::as_str).unwrap_or_default();

    match kind {
        "message" => normalize_message_item_for_replay(item),
        "reasoning" => {
            let encrypted_content = item
                .get("encrypted_content")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty());
            let Some(encrypted_content) = encrypted_content else {
                return Ok(None);
            };

            let summary = item
                .get("summary")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();

            Ok(Some(json!({
                "type": "reasoning",
                "summary": summary,
                "encrypted_content": encrypted_content,
            })))
        }
        "function_call" => {
            let Some(tool_call) = extract_function_call_from_output_item(item)? else {
                return Ok(None);
            };

            Ok(Some(json!({
                "type": "function_call",
                "call_id": tool_call.id,
                "name": tool_call.function.name,
                "arguments": tool_call.function.arguments,
            })))
        }
        "function_call_output" => {
            let call_id = item
                .get("call_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "Function call output item is missing call_id.".to_string())?;
            let output = if let Some(typed) = item
                .get("macro_tool_result")
                .filter(|v| v.get("version").and_then(Value::as_u64) == Some(1))
            {
                let normalized =
                    crate::commands::mcp::result_format::normalize_tool_call_result(json!({
                        "content": typed.get("blocks"), "isError": typed.get("isError")
                    }));
                use crate::commands::mcp::McpResultBlock;
                let mut parts: Vec<Value> = normalized.blocks.iter().map(|block| match block {
                    McpResultBlock::Text { text } => json!({"type":"input_text", "text":text}),
                    McpResultBlock::Image { data, mime_type } => json!({"type":"input_image", "image_url":format!("data:{mime_type};base64,{data}"), "detail":"auto"}),
                    McpResultBlock::Audio { mime_type, .. } => json!({"type":"input_text", "text":format!("[MCP audio {mime_type} retained in history; ChatGPT Responses tool outputs do not support audio. The model cannot hear this block.]")}),
                    McpResultBlock::Unavailable { reason } => json!({"type":"input_text", "text":format!("[MCP content unavailable: {reason}]")}),
                }).collect();
                if normalized.is_error {
                    parts.insert(
                        0,
                        json!({"type":"input_text", "text":"[MCP tool reported an error]"}),
                    );
                }
                Value::Array(parts)
            } else {
                Value::String(
                    item.get("output")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                )
            };

            Ok(Some(json!({
                "type": "function_call_output",
                "call_id": call_id,
                "output": output,
            })))
        }
        "output_text" => {
            let text = extract_output_text_from_output_item(item);
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }

            Ok(Some(json!({
                "type": "message",
                "role": "assistant",
                "content": [
                    {
                        "type": "output_text",
                        "text": trimmed,
                    }
                ],
            })))
        }
        _ => {
            let text = extract_output_text_from_output_item(item);
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }

            Ok(Some(json!({
                "type": "message",
                "role": item.get("role").and_then(Value::as_str).unwrap_or("assistant"),
                "content": [
                    {
                        "type": "output_text",
                        "text": trimmed,
                    }
                ],
            })))
        }
    }
}

fn normalize_message_item_for_replay(item: &Value) -> Result<Option<Value>, String> {
    let role = item
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or("assistant");
    let mut normalized_content = Vec::new();

    if let Some(parts) = item.get("content").and_then(Value::as_array) {
        for part in parts {
            if let Some(normalized_part) = normalize_message_content_part_for_replay(role, part)? {
                normalized_content.push(normalized_part);
            }
        }
    }

    if normalized_content.is_empty() {
        let text = extract_output_text_from_output_item(item);
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }

        normalized_content.push(json!({
            "type": if role == "user" { "input_text" } else { "output_text" },
            "text": trimmed,
        }));
    }

    Ok(Some(json!({
        "type": "message",
        "role": role,
        "content": normalized_content,
    })))
}

fn normalize_message_content_part_for_replay(
    role: &str,
    part: &Value,
) -> Result<Option<Value>, String> {
    let kind = part.get("type").and_then(Value::as_str).unwrap_or_default();

    match kind {
        "input_text" | "output_text" | "text" => {
            let text = part
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_string();
            if text.is_empty() {
                return Ok(None);
            }

            Ok(Some(json!({
                "type": if role == "user" { "input_text" } else { "output_text" },
                "text": text,
            })))
        }
        "input_image" | "image_url" => {
            let image_url =
                part.get("image_url")
                    .and_then(|value| {
                        value.as_str().map(str::to_string).or_else(|| {
                            value.get("url").and_then(Value::as_str).map(str::to_string)
                        })
                    })
                    .ok_or_else(|| "Message image content is missing image_url.".to_string())?;

            Ok(Some(json!({
                "type": "input_image",
                "image_url": image_url,
            })))
        }
        _ => Ok(None),
    }
}

fn extract_completed_items(payload: &Value) -> Option<&Vec<Value>> {
    payload
        .get("response")
        .and_then(|response| response.get("output"))
        .and_then(Value::as_array)
        .or_else(|| payload.get("output").and_then(Value::as_array))
}

pub(super) fn extract_completed_output_text(payload: &Value) -> String {
    let direct_output_text = payload
        .get("response")
        .and_then(|response| response.get("output_text"))
        .or_else(|| payload.get("output_text"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    let item_output_text = extract_completed_items(payload)
        .into_iter()
        .flatten()
        .map(extract_output_text_from_output_item)
        .collect::<Vec<_>>()
        .join("");

    select_best_output_text(direct_output_text, &item_output_text)
}

pub(super) fn extract_completed_reasoning_summary(payload: &Value) -> Option<String> {
    optional_text(
        extract_completed_items(payload)
            .into_iter()
            .flatten()
            .map(extract_reasoning_summary_from_output_item)
            .collect::<Vec<_>>()
            .join(""),
    )
}

pub(super) fn extract_output_text_from_output_item(item: &Value) -> String {
    if item.get("type").and_then(Value::as_str) == Some("output_text") {
        return extract_json_text_value(item.get("text")).unwrap_or_default();
    }

    item.get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(extract_output_text_from_content_part)
        .collect::<Vec<_>>()
        .join("")
}

fn extract_json_text_value(value: Option<&Value>) -> Option<String> {
    value.and_then(|text| {
        text.as_str().map(str::to_string).or_else(|| {
            text.get("value")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
    })
}

fn extract_output_text_from_content_part(part: &Value) -> String {
    let kind = part.get("type").and_then(Value::as_str).unwrap_or_default();
    if kind != "output_text" && kind != "text" {
        return String::new();
    }

    extract_json_text_value(part.get("text"))
        .or_else(|| extract_json_text_value(part.get("value")))
        .unwrap_or_default()
}

pub(super) fn extract_reasoning_summary_from_output_item(item: &Value) -> String {
    if item.get("type").and_then(Value::as_str) != Some("reasoning") {
        return String::new();
    }

    item.get("summary")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|summary_item| {
            summary_item.get("type").and_then(Value::as_str) == Some("summary_text")
        })
        .filter_map(|summary_item| extract_json_text_value(summary_item.get("text")))
        .collect::<Vec<_>>()
        .join("")
}

pub(super) fn extract_response_id(payload: &Value) -> Option<String> {
    payload
        .get("response")
        .and_then(|response| response.get("id"))
        .or_else(|| payload.get("id"))
        .and_then(Value::as_str)
        .map(str::to_string)
}

fn extract_completed_tool_calls(items: &[Value]) -> Result<Vec<AiToolCall>, String> {
    let mut tool_calls = Vec::new();
    for item in items {
        if item.get("type").and_then(Value::as_str) != Some("function_call") {
            continue;
        }

        // A terminal call must have a call_id. Only streamed items may
        // fall back to their item ID during reconciliation.
        if item["call_id"].as_str().is_none() {
            return Err("Function call item is missing call_id.".to_string());
        }
        if let Some(call) = extract_function_call_from_output_item(item)? {
            tool_calls.push(call);
        }
    }

    Ok(tool_calls)
}

pub(super) fn extract_function_call_from_output_item(
    item: &Value,
) -> Result<Option<AiToolCall>, String> {
    if item.get("type").and_then(Value::as_str) != Some("function_call") {
        return Ok(None);
    }

    let call_id = item
        .get("call_id")
        .or_else(|| item.get("id"))
        .and_then(Value::as_str)
        .ok_or_else(|| "Function call item is missing call_id.".to_string())?;
    let name = item
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| "Function call item is missing name.".to_string())?;
    let arguments = item
        .get("arguments")
        .and_then(Value::as_str)
        .unwrap_or("{}");

    Ok(Some(AiToolCall {
        id: call_id.to_string(),
        kind: "function".to_string(),
        function: AiToolCallFunction {
            name: name.to_string(),
            arguments: arguments.to_string(),
        },
    }))
}

fn accumulate_arguments_done(items: &mut Vec<Value>, event: &Value) -> Result<(), String> {
    let Some(name) = event
        .get("name")
        .and_then(Value::as_str)
        .filter(|name| !name.trim().is_empty())
    else {
        return Ok(());
    };
    let item_id = event.get("item_id").and_then(Value::as_str);
    let call_id = event
        .get("call_id")
        .and_then(Value::as_str)
        .or(item_id)
        .ok_or_else(|| "Function call arguments event is missing call_id.".to_string())?;
    let mut item = json!({
        "type": "function_call",
        "call_id": call_id,
        "name": name,
        "arguments": event.get("arguments").and_then(Value::as_str).unwrap_or("{}"),
    });
    if let Some(id) = item_id {
        item["id"] = json!(id);
    }
    // A late arguments event must not replace an already resolved output item.
    if let Some(existing) = items.iter().find(|existing| {
        same_function_call(existing, &item) && resolved_call_id(existing).is_some()
    }) {
        item = existing.clone();
        if let Some(id) = item_id.filter(|_| item.get("id").is_none()) {
            item["id"] = json!(id);
        }
    }
    upsert_output_item(items, item);
    Ok(())
}

fn merge_output_text(current: &mut String, candidate: &str) {
    let trimmed_candidate = candidate.trim();
    if trimmed_candidate.is_empty() {
        return;
    }

    if current.trim().is_empty() {
        *current = trimmed_candidate.to_string();
        return;
    }

    let trimmed_current = current.trim().to_string();
    if trimmed_current == trimmed_candidate {
        return;
    }

    if trimmed_candidate.len() > trimmed_current.len()
        && trimmed_candidate.contains(&trimmed_current)
    {
        *current = trimmed_candidate.to_string();
        return;
    }

    if !trimmed_current.contains(trimmed_candidate) {
        current.push_str(trimmed_candidate);
    }
}

fn select_best_output_text(primary: String, fallback: &str) -> String {
    let trimmed_primary = primary.trim();
    let trimmed_fallback = fallback.trim();

    if trimmed_primary.is_empty() {
        return trimmed_fallback.to_string();
    }

    if trimmed_fallback.len() > trimmed_primary.len() && trimmed_fallback.contains(trimmed_primary)
    {
        return trimmed_fallback.to_string();
    }

    trimmed_primary.to_string()
}

fn select_best_optional_text(primary: Option<String>, fallback: &str) -> Option<String> {
    let merged = select_best_output_text(primary.unwrap_or_default(), fallback);
    optional_text(merged)
}

fn optional_text(value: String) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn optional_output_items(value: Vec<Value>) -> Option<Vec<Value>> {
    if value.is_empty() {
        None
    } else {
        Some(value)
    }
}

fn output_item_identity(item: &Value) -> Option<&str> {
    item.get("id")
        .or_else(|| item.get("call_id"))
        .or_else(|| item.get("item_id"))
        .and_then(Value::as_str)
}

fn same_output_item(left: &Value, right: &Value) -> bool {
    left["type"] == right["type"]
        && (same_function_call(left, right)
            || match output_item_identity(left) {
                Some(id) => output_item_identity(right) == Some(id),
                None => left == right,
            })
}

fn same_function_call(left: &Value, right: &Value) -> bool {
    left["type"] == "function_call"
        && right["type"] == "function_call"
        && ["id", "call_id"].iter().any(|key| {
            left[*key]
                .as_str()
                .is_some_and(|id| right[*key].as_str() == Some(id))
        })
}

fn resolved_call_id(item: &Value) -> Option<&str> {
    item["call_id"]
        .as_str()
        .filter(|id| Some(*id) != item["id"].as_str())
}

fn preserve_resolved_call_id(item: &mut Value, fallback: &Value) {
    if item["type"] == "function_call" && resolved_call_id(item).is_none() {
        if let Some(id) = resolved_call_id(fallback) {
            item["call_id"] = json!(id);
        }
    }
}

fn upsert_output_item(output_items: &mut Vec<Value>, mut item: Value) {
    let Some(index) = output_items
        .iter()
        .position(|existing| same_output_item(existing, &item))
    else {
        output_items.push(item);
        return;
    };

    preserve_resolved_call_id(&mut item, &output_items[index]);
    // An item carrying both IDs can join two previously separate events.
    if item["type"] == "function_call" {
        for next in (index + 1..output_items.len()).rev() {
            if same_function_call(&output_items[next], &item) {
                output_items.remove(next);
            }
        }
    }
    output_items[index] = item;
}

fn canonical_output_items(completed: &[Value], streamed: Vec<Value>) -> Vec<Value> {
    let mut items = completed.to_vec();
    // Keep terminal order and place each stream-only item before its next shared
    // neighbour. With no shared neighbour, append it in stream order.
    let mut insert_at = items.len();
    for mut item in streamed.into_iter().rev() {
        if let Some(index) = items
            .iter()
            .position(|other| same_output_item(other, &item))
        {
            insert_at = index;
            preserve_resolved_call_id(&mut items[index], &item);
        } else {
            if item["type"] == "function_call" && item.get("call_id").is_none() {
                item["call_id"] = item["id"].clone();
            }
            items.insert(insert_at, item);
        }
    }

    let mut canonical = Vec::with_capacity(items.len());
    for item in items {
        if output_item_identity(&item).is_some() {
            upsert_output_item(&mut canonical, item);
        } else {
            canonical.push(item);
        }
    }
    canonical
}

fn build_response_content_items(
    content: &AiChatMessageContent,
    is_assistant: bool,
) -> Result<Vec<ResponsesContentItem>, String> {
    match content {
        AiChatMessageContent::Text(text) => {
            if is_assistant {
                Ok(vec![ResponsesContentItem::OutputText {
                    text: text.clone(),
                }])
            } else {
                Ok(vec![ResponsesContentItem::InputText { text: text.clone() }])
            }
        }
        AiChatMessageContent::Parts(parts) => {
            let mut items = Vec::new();
            for part in parts {
                match part.kind.as_str() {
                    "text" => {
                        let text = part.text.clone().unwrap_or_default();
                        if is_assistant {
                            items.push(ResponsesContentItem::OutputText { text });
                        } else {
                            items.push(ResponsesContentItem::InputText { text });
                        }
                    }
                    "image_url" => {
                        let image_url = part
                            .image_url
                            .as_ref()
                            .map(|image| image.url.clone())
                            .ok_or_else(|| {
                                "Missing image_url payload for image content.".to_string()
                            })?;
                        items.push(ResponsesContentItem::InputImage { image_url });
                    }
                    _ => {}
                }
            }

            if items.is_empty() {
                return Err("Message content is empty.".to_string());
            }

            Ok(items)
        }
    }
}

fn default_reasoning_config(model_id: &str, selected_effort: Option<&str>) -> Option<Value> {
    let normalized = model_id.trim().to_ascii_lowercase();
    if !normalized.starts_with("gpt-5") {
        return None;
    }

    let effort = selected_effort
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("medium");

    Some(json!({
        "effort": effort,
        "summary": "auto",
    }))
}

fn content_to_plain_text(content: &AiChatMessageContent) -> String {
    match content {
        AiChatMessageContent::Text(text) => text.clone(),
        AiChatMessageContent::Parts(parts) => parts
            .iter()
            .filter_map(|part| match part.kind.as_str() {
                "text" => part.text.clone(),
                "image_url" => part
                    .image_url
                    .as_ref()
                    .map(|image| format!("[image:{}]", image.url)),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n"),
    }
}

fn extract_stream_error(payload: &Value) -> String {
    let nested = &payload["response"]["error"];
    let error = &payload["error"];
    [
        &nested["message"],
        &error["message"],
        &payload["message"],
        error,
        &nested["code"],
        &error["code"],
        &payload["code"],
    ]
    .into_iter()
    .filter_map(Value::as_str)
    .find(|message| !message.trim().is_empty())
    .map(super::types::bounded_error_message)
    .unwrap_or_else(|| "ChatGPT stream failed.".to_string())
}

#[cfg(test)]
mod tests {
    use super::{
        accumulate_arguments_done, build_responses_request, extract_incomplete_reason,
        process_sse_events_until_terminal, upsert_output_item, SseParser,
        StreamingCompletionAccumulator,
    };
    use serde_json::{json, Value};

    #[test]
    fn streamed_tool_calls_resolve_item_id_before_publication() {
        let arguments = json!({"item_id":"fc_1","name":"read","arguments":"{}"});
        let item = json!({"type":"function_call","id":"fc_1","call_id":"call_1","name":"read","arguments":"{}"});
        let mut stream = StreamingCompletionAccumulator::default();
        accumulate_arguments_done(&mut stream.output_items, &arguments).unwrap();
        let completed = json!({"type":"response.completed","response":{"output":[item]}});
        let done = stream.clone().finish("request".into(), &completed).unwrap();
        assert_eq!(done.tool_calls.len(), 1);
        assert_eq!(done.tool_calls[0].id, "call_1");
        assert_eq!(done.output_items.unwrap(), [item.clone()]);

        upsert_output_item(&mut stream.output_items, item.clone());
        accumulate_arguments_done(&mut stream.output_items, &arguments).unwrap();
        assert_eq!(stream.output_items, [item.clone()]);
        for terminal in [completed, Value::Null] {
            let done = stream.clone().finish("request".into(), &terminal).unwrap();
            assert_eq!(done.tool_calls.len(), 1);
            assert_eq!(done.tool_calls[0].id, "call_1");
            assert_eq!(done.provider_input_items.unwrap()[0]["call_id"], "call_1");
        }
    }

    #[test]
    fn late_arguments_join_separate_item_and_call_ids_without_overwriting_final_data() {
        let mut items = Vec::new();
        accumulate_arguments_done(&mut items, &json!({"item_id":"fc","name":"read"})).unwrap();
        let resolved =
            json!({"type":"function_call","call_id":"call","name":"read","arguments":"{\"n\":1}"});
        upsert_output_item(&mut items, resolved.clone());
        accumulate_arguments_done(
            &mut items,
            &json!({"item_id":"fc","call_id":"call","name":"read","arguments":"{}"}),
        )
        .unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["id"], "fc");
        assert_eq!(items[0]["call_id"], "call");
        assert_eq!(items[0]["arguments"], resolved["arguments"]);
    }

    #[test]
    fn streamed_tool_calls_keep_distinct_calls_with_identical_arguments_on_next_turn() {
        let mut stream = StreamingCompletionAccumulator::default();
        for id in ["fc_1", "fc_2"] {
            accumulate_arguments_done(
                &mut stream.output_items,
                &json!({"item_id":id,"name":"read","arguments":"{}"}),
            )
            .unwrap();
        }
        let first = json!({"type":"function_call","id":"fc_1","call_id":"call_1","name":"read","arguments":"{}"});
        let second = json!({"type":"function_call","id":"fc_2","call_id":"call_2","name":"read","arguments":"{}"});
        upsert_output_item(&mut stream.output_items, second.clone());
        for kind in ["response.completed", "response.incomplete"] {
            let terminal = json!({"type":kind,"response":{"output":[first]}});
            let done = stream.clone().finish("request".into(), &terminal).unwrap();
            assert_eq!(
                done.tool_calls
                    .iter()
                    .map(|call| call.id.as_str())
                    .collect::<Vec<_>>(),
                ["call_1", "call_2"]
            );
            assert_eq!(
                done.output_items.as_ref().unwrap(),
                &[first.clone(), second.clone()]
            );
            let replay = done.provider_input_items.unwrap();
            assert_eq!(replay.len(), 2);
            assert_eq!(replay[0]["call_id"], "call_1");
            assert_eq!(replay[1]["call_id"], "call_2");
            let request = serde_json::from_value(json!({
                "request_id":"next", "provider_id":"synthetic", "model_id":"synthetic",
                "messages":[
                    {"role":"assistant", "content":"", "tool_calls":done.tool_calls,
                     "provider_input_items":replay},
                    {"role":"tool", "tool_call_id":done.tool_calls[0].id, "content":"one"},
                    {"role":"tool", "tool_call_id":done.tool_calls[1].id, "content":"two"}
                ]
            }))
            .unwrap();
            let input = build_responses_request(&request).unwrap().input;
            assert_eq!(input.len(), 4);
            for (index, id) in ["call_1", "call_2"].iter().enumerate() {
                assert_eq!(input[index]["type"], "function_call");
                assert_eq!(input[index]["call_id"], *id);
                assert_eq!(input[index + 2]["type"], "function_call_output");
                assert_eq!(input[index + 2]["call_id"], *id);
            }
        }
    }

    #[test]
    fn partial_output_preserves_interleaved_items_and_deduplicates_both_call_ids() {
        let reasoning = json!({"type":"reasoning","id":"rs","encrypted_content":"opaque"});
        let message =
            json!({"type":"message","id":"msg","content":[{"type":"output_text","text":"Next"}]});
        let first = json!({"type":"function_call","id":"fc_1","call_id":"call_1","name":"read","arguments":"{}"});
        let second = json!({"type":"function_call","id":"fc_2","call_id":"call_2","name":"read","arguments":"{}"});
        let stream = StreamingCompletionAccumulator {
            output_items: vec![
                reasoning.clone(),
                first.clone(),
                message.clone(),
                second.clone(),
            ],
            ..Default::default()
        };
        let mut provisional = second.clone();
        provisional["call_id"] = json!("fc_2");
        let mut duplicate = first.clone();
        duplicate["id"] = json!("other");
        let terminal = json!({"type":"response.completed","response":{
            "output":[duplicate,first,provisional,{"type":"output_text","text":"End"}]
        }});
        let done = stream.finish("request".into(), &terminal).unwrap();
        assert_eq!(
            done.output_items.unwrap(),
            [
                reasoning,
                first,
                message,
                second,
                json!({"type":"output_text","text":"End"})
            ]
        );
        let replay = done.provider_input_items.unwrap();
        assert_eq!(replay.len(), 5);
        assert_eq!(replay[0]["encrypted_content"], "opaque");
        assert_eq!(replay[1]["call_id"], "call_1");
        assert_eq!(replay[2]["content"][0]["text"], "Next");
        assert_eq!(replay[3]["call_id"], "call_2");
        assert_eq!(replay[4]["content"][0]["text"], "End");
        assert_eq!(done.tool_calls.len(), 2);
    }

    #[test]
    fn incomplete_response_maps_output_limit_to_length() {
        assert_eq!(
            extract_incomplete_reason(&json!({
                "response": { "incomplete_details": { "reason": "max_output_tokens" } }
            })),
            "length"
        );
        assert_eq!(
            extract_incomplete_reason(&json!({
                "response": { "incomplete_details": { "reason": "content_filter" } }
            })),
            "content_filter"
        );
    }

    #[test]
    fn terminal_marker_is_detected_without_waiting_for_stream_eof() {
        let mut parser = SseParser::default();
        let events = parser
            .push(
                b"data: {\"type\":\"response.output_text.delta\"}\n\ndata: [DONE]\n\ndata: suffix\n\n",
            )
            .expect("SSE events");

        assert_eq!(events.len(), 3);
        let mut processed = Vec::new();
        let terminal = process_sse_events_until_terminal(events, |event| {
            processed.push(event);
            Ok(false)
        })
        .expect("event batch");
        assert!(terminal);
        assert_eq!(processed, [json!({"type": "response.output_text.delta"})]);
    }

    #[test]
    fn provider_error_stops_before_done_and_preserves_diagnostic() {
        for payload in [
            json!({"type": "error", "message": "Quota exceeded", "code": "quota"}),
            json!({"type": "error", "error": {"message": "Quota exceeded"}}),
            json!({"type": "response.failed", "response": {"error": {"message": "Quota exceeded"}}}),
        ] {
            let mut parser = SseParser::default();
            let events = parser
                .push(format!("data: {payload}\n\ndata: [DONE]\n\n").as_bytes())
                .expect("SSE events");
            assert_eq!(events.len(), 2);
            let result = process_sse_events_until_terminal(events, |_| {
                panic!("provider errors must not reach the completion handler")
            });
            assert_eq!(result, Err("Quota exceeded".to_string()));
        }
    }
}

#[cfg(test)]
mod admission_tests {
    use super::*;
    use crate::ai::provider_work::tests::{fixture, HttpServer};

    #[test]
    fn output_limit_fallback_requires_an_explicit_rejection() {
        assert!(unsupported_output_limit(
            r#"{"detail":"Unsupported parameter: max_output_tokens"}"#
        ));
        assert!(unsupported_output_limit(
            r#"{"error":{"code":"unsupported_parameter","param":"max_output_tokens"}}"#
        ));
        assert!(!unsupported_output_limit(
            "max_output_tokens must be positive"
        ));
        assert!(!unsupported_output_limit("Unsupported parameter: other"));
        assert!(!unsupported_output_limit(
            "Unsupported parameter: max_output_tokens_extra"
        ));
    }

    #[tokio::test]
    async fn only_explicit_unauthorized_response_refreshes_once() {
        check_rejections(false).await;
    }

    #[tokio::test]
    async fn retries_rejected_output_limit_once_with_separate_admission() {
        check_rejections(true).await;
    }

    async fn check_rejections(limit: bool) {
        let rejection = if limit {
            "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n{\"detail\":\"Unsupported parameter: max_output_tokens\"}"
        } else {
            "HTTP/1.1 401 Unauthorized\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}"
        };
        let server = HttpServer::start(vec![Some(rejection), Some(rejection)]).await;
        let (_dir, pool, _runtime, work) = fixture("codex-request").await;
        let provider = ProviderConfig {
            id: "synthetic-codex".into(),
            name: "Synthetic".into(),
            provider_type: "chatgpt".into(),
            base_url: server.url.clone(),
            api_key: None,
            has_stored_api_key: false,
            is_enabled: true,
            is_local: false,
            auth_status: None,
            auth_source: None,
            plan_type: None,
            account_label: None,
            token_expires_at: None,
            created_at: String::new(),
            updated_at: String::new(),
        };
        let request: AiChatRequest = serde_json::from_value(json!({
            "output_limit": 256, "request_id": "codex-request", "provider_id": "synthetic-codex", "model_id": "synthetic",
            "conversation_id": "chat", "messages": [{"role": "user", "content": "Synthetic request"}],
        })).unwrap();
        let body = build_responses_request(&request).unwrap();
        let secret = ChatGptSecret {
            access_token: "synthetic-not-a-credential".into(),
            refresh_token: String::new(),
            access_token_expires_at: None,
            account_id: Some("synthetic-account".into()),
            auth_source: "synthetic".into(),
        };
        let refreshed = std::sync::atomic::AtomicUsize::new(0);
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(2))
            .build()
            .unwrap();
        let result = send_chatgpt_request_with_refresh(
            &client,
            &provider,
            &request,
            &secret,
            body,
            &work,
            || async {
                refreshed.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Ok(secret.clone())
            },
        )
        .await;
        assert!(result.is_err());
        work.settle(&Err("Synthetic auth rejection".into()))
            .await
            .unwrap();
        assert_eq!(server.stop().await, 2);
        assert_eq!(
            refreshed.load(std::sync::atomic::Ordering::SeqCst),
            usize::from(!limit)
        );
        let phases: Vec<String> =
            sqlx::query_scalar("SELECT phase FROM chat_admission_operations WHERE kind='provider'")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(phases, vec!["no_effect", "no_effect", "no_effect"]);
    }
}
