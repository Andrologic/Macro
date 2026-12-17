//! Argentic owns Chat's turn loop. Macro supplies provider turns and runs the
//! admitted tools using the same UI callbacks and durable receipts as Chat.
use super::AiState;
use crate::commands::{command_error, CommandResult};
use argentic_harness::{
    config::Settings,
    policy::ReadPolicy,
    providers::{
        Chunk, Finish, Message, Provider, ProviderError, ProviderStream, Request, ToolCall,
        ToolDefinition, Usage,
    },
    r#loop::{Event, Failure, Harness, Hook, Work, WorkPort},
    tools::{Extensions, Page, Registry, ToolOutput},
};
use async_trait::async_trait;
use futures::{stream, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    borrow::Cow,
    collections::{hash_map::Entry, HashMap},
    sync::{
        atomic::{AtomicBool, AtomicU32, Ordering},
        Arc, Mutex,
    },
};
use tauri::{ipc::Channel, State, Webview};
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

// Keep the host namespace disjoint from native file, shell and submission
// tools. Only the admitted Macro executor may act on a Chat workspace.
const HOST_PREFIX: &str = "macro.";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChatInput {
    model: String,
    messages: Vec<Message>,
    tools: Vec<ChatTool>,
    #[serde(default)]
    prepare_steers: bool,
    context_window: Option<u32>,
    output_limit: Option<u32>,
}

#[derive(Deserialize)]
struct ChatTool {
    function: ChatFunction,
}

#[derive(Deserialize)]
struct ChatFunction {
    name: String,
    #[serde(default)]
    description: String,
    parameters: serde_json::Value,
}

fn host_call(mut call: ToolCall) -> ToolCall {
    call.name.insert_str(0, HOST_PREFIX);
    call
}

fn provider_call(mut call: ToolCall) -> Result<ToolCall, String> {
    call.name = call
        .name
        .strip_prefix(HOST_PREFIX)
        .ok_or("Unexpected native Chat tool")?
        .to_owned();
    Ok(call)
}

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum RequestKind {
    Prepare {
        history: Option<Vec<Message>>,
    },
    CancelSummary,
    Turn {
        reminders: Vec<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        history: Option<Vec<Message>>,
        #[serde(rename = "outputLimit")]
        output_limit: u32,
    },
    Summary {
        messages: Vec<Message>,
        #[serde(rename = "outputLimit")]
        output_limit: u32,
    },
    Tools {
        call: ToolCall,
    },
}

#[derive(Clone, Serialize)]
pub(crate) struct ChatRequest {
    sequence: u32,
    #[serde(flatten)]
    request: RequestKind,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum ChatReply {
    Turn {
        calls: Vec<ToolCall>,
        #[serde(default)]
        text: String,
        usage: Option<Usage>,
    },
    Tool {
        text: String,
        stop: bool,
        #[serde(default)]
        failed: bool,
    },
    Prepared {
        history: Option<Vec<Message>>,
    },
    Cancelled,
    Failed,
}

#[derive(Default, Clone)]
pub(crate) struct ChatRuns(Arc<Mutex<HashMap<(String, uuid::Uuid), Arc<ChatPort>>>>);

impl ChatRuns {
    pub(crate) fn cancel_webview(&self, label: &str) {
        if let Ok(active) = self.0.lock() {
            for ((owner, _), port) in active.iter() {
                if owner == label {
                    port.cancel.cancel();
                }
            }
        }
    }

    async fn run(
        &self,
        key: (String, uuid::Uuid),
        max_turns: Option<u32>,
        input: ChatInput,
        cancel: CancellationToken,
        send: impl Fn(ChatRequest) -> Result<(), String> + Send + Sync + 'static,
    ) -> CommandResult<&'static str> {
        let port = Arc::new(ChatPort {
            send: Box::new(send),
            pending: Mutex::default(),
            sequence: AtomicU32::new(1),
            compacted: AtomicBool::new(false),
            turns: AtomicU32::new(0),
            prepared_len: Default::default(),
            cancel,
        });
        {
            let mut active = self
                .0
                .lock()
                .map_err(|error| command_error(error.to_string()))?;
            match active.entry(key.clone()) {
                Entry::Vacant(slot) => slot.insert(port.clone()),
                Entry::Occupied(_) => return Err(command_error("Chat run is already active")),
            };
        }
        let _lease = RunLease {
            runs: self.clone(),
            key,
        };
        run_chat(port, max_turns, input)
            .await
            .map_err(command_error)
    }
}

struct RunLease {
    runs: ChatRuns,
    key: (String, uuid::Uuid),
}

impl Drop for RunLease {
    fn drop(&mut self) {
        if let Ok(mut runs) = self.runs.0.lock() {
            if let Some(port) = runs.remove(&self.key) {
                port.cancel.cancel();
            }
        }
    }
}

struct ChatPort {
    send: Box<dyn Fn(ChatRequest) -> Result<(), String> + Send + Sync>,
    pending: Mutex<Option<(u32, oneshot::Sender<ChatReply>)>>,
    sequence: AtomicU32,
    compacted: AtomicBool,
    turns: AtomicU32,
    prepared_len: std::sync::atomic::AtomicUsize,
    cancel: CancellationToken,
}

// Argentic can drop a summary future at its deadline without polling it
// again. Only the matching request owns this slot and its provider stream.
struct PendingRequest<'a> {
    port: &'a ChatPort,
    sequence: u32,
    summary: bool,
}

impl Drop for PendingRequest<'_> {
    fn drop(&mut self) {
        let Ok(mut pending) = self.port.pending.lock() else {
            return;
        };
        if pending
            .as_ref()
            .is_some_and(|(active, _)| *active == self.sequence)
        {
            pending.take();
            drop(pending);
            if self.summary {
                let _ = (self.port.send)(ChatRequest {
                    sequence: self.sequence,
                    request: RequestKind::CancelSummary,
                });
            }
        }
    }
}

impl ChatPort {
    async fn request(
        &self,
        request: RequestKind,
        cancel: &CancellationToken,
    ) -> Result<ChatReply, String> {
        let sequence = self.sequence.fetch_add(1, Ordering::Relaxed);
        let (send, receive) = oneshot::channel();
        {
            let mut pending = self.pending.lock().map_err(|error| error.to_string())?;
            if pending.is_some() {
                return Err("Chat already has a pending host request".into());
            }
            *pending = Some((sequence, send));
        }
        let _pending = PendingRequest {
            port: self,
            sequence,
            summary: matches!(request, RequestKind::Summary { .. }),
        };
        (self.send)(ChatRequest { sequence, request })?;
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err("Chat stopped".into()),
            reply = receive => reply.map_err(|_| "Chat host disconnected".into()),
        }
    }

    fn reply(&self, sequence: u32, reply: ChatReply) -> Result<(), String> {
        let mut pending = self.pending.lock().map_err(|error| error.to_string())?;
        if pending
            .as_ref()
            .is_some_and(|(active, _)| *active == sequence)
        {
            if matches!(reply, ChatReply::Cancelled) {
                self.cancel.cancel();
            }
            if let Some((_, send)) = pending.take() {
                let _ = send.send(reply);
            }
        }
        Ok(())
    }
}

#[async_trait]
impl WorkPort for ChatPort {
    async fn event(&self, event: Event<'_>, _: &CancellationToken) -> Result<(), Failure> {
        if matches!(
            event,
            Event::Compaction { .. } | Event::HistoryPruned { .. }
        ) {
            self.compacted.store(true, Ordering::Release);
        }
        Ok(())
    }
}

fn provider_history(history: &[Message]) -> Result<Vec<Message>, String> {
    let mut messages = history.to_vec();
    for message in &mut messages {
        if let Message::Assistant { calls, .. } = message {
            for call in calls {
                *call = provider_call(call.clone())?;
            }
        }
    }
    Ok(messages)
}

// Prepare directions before Argentic checks the actual context and output allowance.
#[async_trait]
impl Hook for ChatPort {
    async fn prepare_request(
        &self,
        _: u32,
        messages: &mut Cow<'_, [Message]>,
        cancel: &CancellationToken,
    ) -> Result<(), Failure> {
        if self.turns.load(Ordering::Acquire) == 0 {
            return Ok(());
        }
        let history = if self.compacted.load(Ordering::Acquire) {
            Some(provider_history(messages).map_err(Failure::Port)?)
        } else {
            None
        };
        let ChatReply::Prepared { history } = self
            .request(RequestKind::Prepare { history }, cancel)
            .await
            .map_err(Failure::Port)?
        else {
            return Err(Failure::Port("Chat instruction preparation failed".into()));
        };
        if let Some(mut history) = history {
            self.prepared_len.store(history.len(), Ordering::Release);
            // The host does not see native retry prompts until Provider::stream.
            if !self.compacted.swap(false, Ordering::AcqRel) {
                let start = messages
                    .iter()
                    .rposition(|message| !matches!(message, Message::User(_) | Message::System(_)))
                    .map_or(messages.len(), |index| index + 1);
                history.extend_from_slice(&messages[start..]);
            }
            *messages = Cow::Owned(history);
        }
        Ok(())
    }
}

// Translate names only in the harness copy. Argentic validates the full
// trailing call syntax and requests a structured retry. Macro retains the
// original provider text and never dispatches a tool from this string.
fn harness_text(text: String, tools: &[ToolDefinition]) -> String {
    if tools.is_empty() || !text.trim_end().ends_with(['}', '>']) {
        return text;
    }
    static NAME: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"("name"\s*:\s*"|<function=)([^">\s]+)([">])"#).unwrap()
    });
    let names: std::collections::HashSet<_> = tools
        .iter()
        .filter_map(|tool| tool.name.strip_prefix(HOST_PREFIX))
        .collect();
    NAME.replace_all(&text, |captures: &regex::Captures<'_>| {
        if names.contains(&captures[2]) {
            format!(
                "{}{}{}{}",
                &captures[1], HOST_PREFIX, &captures[2], &captures[3]
            )
        } else {
            captures[0].to_owned()
        }
    })
    .into_owned()
}

#[async_trait]
impl Provider for ChatPort {
    async fn stream(
        &self,
        request: Request<'_>,
        cancel: CancellationToken,
    ) -> Result<ProviderStream, ProviderError> {
        let output_limit = request.max_output_tokens;
        // The registry always has tools on a regular turn. Summaries are
        // isolated, tool-free requests and never publish visible chat tokens.
        let kind = if request.tools.is_empty() {
            RequestKind::Summary {
                messages: request.messages.to_vec(),
                output_limit,
            }
        } else {
            let first = self.turns.fetch_add(1, Ordering::Relaxed) == 0;
            let compacted = self.compacted.swap(false, Ordering::AcqRel);
            let mut reminders = Vec::new();
            let prepared = self.prepared_len.swap(0, Ordering::AcqRel);
            if !first && !compacted {
                for message in request.messages.iter().skip(prepared).rev() {
                    match message {
                        Message::User(text) | Message::System(text) => reminders.push(text.clone()),
                        _ => break,
                    }
                }
                reminders.reverse();
            }
            let history = if compacted {
                Some(provider_history(request.messages).map_err(ProviderError::Invalid)?)
            } else {
                None
            };
            RequestKind::Turn {
                reminders,
                history,
                output_limit,
            }
        };
        let ChatReply::Turn { calls, text, usage } = self
            .request(kind, &cancel)
            .await
            .map_err(ProviderError::Transport)?
        else {
            return Err(ProviderError::Invalid("Chat provider turn failed".into()));
        };
        let finish = if calls.is_empty() {
            Finish::Stop
        } else {
            Finish::ToolCalls
        };
        let mut chunks = Vec::with_capacity(calls.len() + 2);
        if !text.is_empty() {
            chunks.push(Ok(Chunk::Text(harness_text(text, request.tools))));
        }
        chunks.extend(
            calls
                .into_iter()
                .map(|call| Ok(Chunk::ToolCall(host_call(call)))),
        );
        chunks.push(Ok(Chunk::End { finish, usage }));
        Ok(stream::iter(chunks).boxed())
    }
}

#[async_trait]
impl Extensions for ChatPort {
    async fn execute(
        &self,
        call: &ToolCall,
        cancel: &CancellationToken,
        output: &ToolOutput,
    ) -> Result<Page, String> {
        let request = RequestKind::Tools {
            call: provider_call(call.clone())?,
        };
        let ChatReply::Tool { text, stop, failed } = self.request(request, cancel).await? else {
            self.cancel.cancel();
            return Err("Chat tool dispatch failed".into());
        };
        if stop {
            self.cancel.cancel();
        }
        if failed {
            return Err(text);
        }
        output
            .one_shot(&text, &call.id)
            .map_err(|error| error.to_string())
    }
}

async fn run_chat(
    port: Arc<ChatPort>,
    max_turns: Option<u32>,
    mut input: ChatInput,
) -> Result<&'static str, String> {
    let empty_root = tempfile::tempdir().map_err(|error| error.to_string())?;
    let policy = ReadPolicy::compile(empty_root.path(), None, None, Some(false), &[])?;
    let definitions = input
        .tools
        .into_iter()
        .map(|tool| ToolDefinition {
            name: format!("{HOST_PREFIX}{}", tool.function.name),
            description: tool.function.description,
            parameters: tool.function.parameters,
        })
        .collect();
    let registry = Registry::new(
        &[empty_root.path().into()],
        policy,
        json!({"type":"object"}),
    )?
    .with_extensions(definitions, port.clone())?;
    let mut limits = json!({
        "maxTurns": max_turns.unwrap_or(u32::MAX),
        "maxProviderRequests": max_turns.unwrap_or(u32::MAX).saturating_mul(2),
        // Host callbacks can wait for a human approval. The provider
        // transport enforces its own deadline and Stop cancels both sides.
        "maxTurnMs": u32::MAX,
    });
    if let Some(output) = input.output_limit.filter(|n| *n > 0) {
        limits["maxOutputTokens"] = json!(output);
    }
    let settings = Settings::resolve(&limits, &json!({}), &json!({}))?;
    let harness = Harness::new(port.clone(), Arc::new(registry), settings)
        .with_context_window(input.context_window.filter(|n| *n > 0))
        .with_run_request_budget(None);
    let harness = if input.prepare_steers {
        harness.with_hook(port.clone())
    } else {
        harness
    };
    for message in &mut input.messages {
        if let Message::Assistant { calls, .. } = message {
            for call in calls {
                call.name.insert_str(0, HOST_PREFIX);
            }
        }
    }
    let work = Work {
        // Macro resolves the provider. Keep its opaque model ID intact.
        model: serde_json::from_value(json!({"provider":"macro", "model":input.model}))
            .map_err(|error| error.to_string())?,
        reasoning_effort: None,
        messages: input.messages,
        submission_required: false,
        max_corrections: 0,
    };
    let (_steer, input) = mpsc::channel(1);
    let report = harness
        .run(work, port.as_ref(), input, port.cancel.clone())
        .await;
    report.physical_end.wait_for_workers().await;
    match report.outcome {
        Ok(_) | Err(Failure::Cancelled) => Ok("complete"),
        Err(Failure::TurnLimit | Failure::Provider(ProviderError::RequestLimit)) => Ok("turnLimit"),
        Err(Failure::ToolLoop) => Ok("toolLoop"),
        Err(Failure::TokenLimit | Failure::HistoryLimit | Failure::ContextWindowLimit) => {
            Ok("tokenLimit")
        }
        Err(Failure::Provider(ProviderError::TurnTimeout)) => Ok("turnTimeout"),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
pub(crate) async fn ai_run_argentic_chat(
    window: Webview,
    state: State<'_, AiState>,
    run_id: uuid::Uuid,
    max_turns: Option<u32>,
    input: ChatInput,
    channel: Channel<ChatRequest>,
) -> CommandResult<&'static str> {
    state
        .argentic_chat
        .run(
            (window.label().to_owned(), run_id),
            max_turns,
            input,
            CancellationToken::new(),
            move |request| channel.send(request).map_err(|error| error.to_string()),
        )
        .await
}

#[cfg(all(debug_assertions, feature = "browser-runtime-debug"))]
#[tauri::command]
pub(crate) async fn ai_run_argentic_chat_browser(
    window: Webview,
    state: State<'_, AiState>,
    run_id: uuid::Uuid,
    max_turns: Option<u32>,
    input: ChatInput,
    browser_session_id: String,
    browser_request_id: usize,
) -> CommandResult<&'static str> {
    use tauri::Emitter;

    #[derive(Serialize, Clone)]
    #[serde(rename_all = "camelCase")]
    struct BrowserRequest {
        run_id: uuid::Uuid,
        request: ChatRequest,
    }

    let mut lifetime =
        tauri_remote_ui::browser_chat_lifetime(&window, browser_session_id, browser_request_id)
            .ok_or_else(|| command_error("The browser Chat connection is no longer active"))?;
    let cancel = CancellationToken::new();
    let run = state.argentic_chat.run(
        (window.label().to_owned(), run_id),
        max_turns,
        input,
        cancel.clone(),
        move |request| {
            window
                .emit("ai:argentic-chat", BrowserRequest { run_id, request })
                .map_err(|error| error.to_string())
        },
    );
    tokio::pin!(run);
    tokio::select! {
        result = &mut run => result,
        _ = lifetime.changed() => {
            cancel.cancel();
            run.await
        }
    }
}

#[tauri::command]
pub(crate) fn ai_reply_argentic_chat(
    window: Webview,
    state: State<'_, AiState>,
    run_id: uuid::Uuid,
    sequence: u32,
    reply: ChatReply,
) -> CommandResult<()> {
    let key = (window.label().to_owned(), run_id);
    let active = state
        .argentic_chat
        .0
        .lock()
        .map_err(|error| command_error(error.to_string()))?;
    if let Some(port) = active.get(&key) {
        port.reply(sequence, reply).map_err(command_error)?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn ai_cancel_argentic_chat(
    window: Webview,
    state: State<'_, AiState>,
    run_id: uuid::Uuid,
) -> CommandResult<()> {
    let key = (window.label().to_owned(), run_id);
    let active = state
        .argentic_chat
        .0
        .lock()
        .map_err(|error| command_error(error.to_string()))?;
    if let Some(port) = active.get(&key) {
        port.cancel.cancel();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chat_input() -> ChatInput {
        serde_json::from_value(json!({
            "model":"fixture", "messages":[{"User":"Read the file"}],
            "tools":[{"function":{"name":"read","parameters":{"type":"object"}}}]
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn argentic_chat_stops_with_turn_limit_or_repeated_tools() {
        for (limit, expected) in [(Some(1), "turnLimit"), (None, "toolLoop")] {
            let (send, mut receive) = mpsc::unbounded_channel();
            let runs = ChatRuns::default();
            let id = uuid::Uuid::new_v4();
            let key = ("test".to_owned(), id);
            let loop_run = runs.run(
                key.clone(),
                limit,
                chat_input(),
                CancellationToken::new(),
                move |request| send.send(request).map_err(|error| error.to_string()),
            );
            let respond = async {
                while let Some(request) = receive.recv().await {
                    let reply = match request.request {
                        RequestKind::Turn { .. } => ChatReply::Turn {
                            text: String::new(),
                            usage: None,
                            calls: vec![ToolCall {
                                id: request.sequence.to_string(),
                                name: "read".to_owned(),
                                arguments: "{}".to_owned(),
                            }],
                        },
                        RequestKind::Prepare { .. }
                        | RequestKind::CancelSummary
                        | RequestKind::Summary { .. } => {
                            panic!("unexpected summary")
                        }
                        RequestKind::Tools { .. } => ChatReply::Tool {
                            failed: false,
                            text: "same result".to_owned(),
                            stop: false,
                        },
                    };
                    if let Some(port) = runs.0.lock().unwrap().get(&key) {
                        port.reply(request.sequence, reply).unwrap();
                    }
                }
            };
            let (outcome, ()) = tokio::time::timeout(std::time::Duration::from_secs(5), async {
                tokio::join!(loop_run, respond)
            })
            .await
            .expect("Argentic finishes the bounded or repeating chat");
            assert_eq!(outcome.unwrap(), expected);
        }
    }

    #[tokio::test]
    async fn closing_the_webview_stops_chat_and_retires_its_pending_reply() {
        let (send, mut receive) = mpsc::unbounded_channel();
        let runs = ChatRuns::default();
        let key = ("test".to_owned(), uuid::Uuid::new_v4());
        let loop_run = runs.run(
            key.clone(),
            None,
            chat_input(),
            CancellationToken::new(),
            move |request| send.send(request).map_err(|error| error.to_string()),
        );
        let close = async {
            let request = receive.recv().await.unwrap();
            let port = runs.0.lock().unwrap()[&key].clone();
            runs.cancel_webview("unrelated");
            assert!(!port.cancel.is_cancelled());
            runs.cancel_webview("test");
            port.reply(
                request.sequence,
                ChatReply::Turn {
                    calls: vec![],
                    text: "Done".into(),
                    usage: None,
                },
            )
            .unwrap();
        };
        let (outcome, ()) = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            tokio::join!(loop_run, close)
        })
        .await
        .expect("webview closure terminates a pending turn");
        assert_eq!(outcome.unwrap(), "complete");
        assert!(runs.0.lock().unwrap().is_empty());
    }

    #[test]
    fn reported_tokens_use_the_correct_provider_fields_without_inventing_usage() {
        use crate::ai::types::AiTokenUsage;
        for data in [
            json!({"prompt_tokens": 91, "completion_tokens": 17, "prompt_tokens_details":{"cached_tokens": 30}}),
            json!({"input_tokens": 91, "output_tokens": 17, "input_tokens_details":{"cached_tokens": 30}}),
        ] {
            let usage = AiTokenUsage::from_provider(&data).unwrap();
            let wire: Usage = serde_json::from_value(serde_json::to_value(usage).unwrap()).unwrap();
            assert_eq!(
                (
                    wire.prompt_tokens,
                    wire.completion_tokens,
                    wire.cache_read_tokens
                ),
                (91, 17, 30)
            );
        }
        assert!(AiTokenUsage::from_provider(&json!({"input_tokens": 12})).is_none());
    }

    #[tokio::test]
    async fn native_compaction_replaces_old_exchanges_and_keeps_the_current_question() {
        let mut input = chat_input();
        input.context_window = Some(8192);
        input.output_limit = Some(512);
        for n in 0..10 {
            input.messages.push(Message::User(format!("Question {n}")));
            input.messages.push(Message::Assistant {
                text: "Earlier answer. ".repeat(170),
                reasoning: String::new(),
                calls: vec![],
                replay: None,
            });
        }
        input
            .messages
            .push(Message::User("Current question".into()));
        let (send, mut receive) = mpsc::unbounded_channel();
        let runs = ChatRuns::default();
        let key = ("test".to_owned(), uuid::Uuid::new_v4());
        let run = runs.run(
            key.clone(),
            Some(4),
            input,
            CancellationToken::new(),
            move |r| send.send(r).map_err(|e| e.to_string()),
        );
        let respond = async {
            let mut summarized = false;
            while let Some(request) = receive.recv().await {
                let text = match request.request {
                    RequestKind::Summary { messages, .. } => {
                        assert!(matches!(
                            messages.as_slice(),
                            [Message::System(_), Message::User(_)]
                        ));
                        summarized = true;
                        "The earlier questions were answered."
                    }
                    RequestKind::Turn {
                        history: Some(history),
                        reminders,
                        ..
                    } => {
                        assert!(summarized && reminders.is_empty());
                        assert!(history.len() < 22);
                        assert_eq!(
                            history.last(),
                            Some(&Message::User("Current question".into()))
                        );
                        "Finished"
                    }
                    _ => panic!("expected isolated compaction and a compacted chat turn"),
                };
                runs.0.lock().unwrap()[&key]
                    .reply(
                        request.sequence,
                        ChatReply::Turn {
                            text: text.into(),
                            calls: vec![],
                            usage: None,
                        },
                    )
                    .unwrap();
            }
            assert!(summarized);
        };
        let (outcome, ()) = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            tokio::join!(run, respond)
        })
        .await
        .unwrap();
        assert_eq!(outcome.unwrap(), "complete");
    }

    #[tokio::test]
    async fn dropped_summary_frees_slot_and_late_reply_cannot_settle_next_turn() {
        let (send, mut receive) = mpsc::unbounded_channel();
        let port = ChatPort {
            send: Box::new(move |request| send.send(request).map_err(|error| error.to_string())),
            pending: Mutex::default(),
            sequence: AtomicU32::new(1),
            compacted: AtomicBool::new(false),
            turns: AtomicU32::new(0),
            prepared_len: Default::default(),
            cancel: CancellationToken::new(),
        };
        let request = || {
            port.request(
                RequestKind::Summary {
                    messages: vec![],
                    output_limit: 64,
                },
                &port.cancel,
            )
        };
        let mut first = Box::pin(request());
        assert!(futures::poll!(&mut first).is_pending());
        let seq = receive.try_recv().unwrap().sequence;
        drop(first);
        let cancel = receive.try_recv().unwrap();
        assert_eq!(cancel.sequence, seq);
        assert!(matches!(cancel.request, RequestKind::CancelSummary));
        let mut next = Box::pin(port.request(
            RequestKind::Turn {
                reminders: vec![],
                history: None,
                output_limit: 128,
            },
            &port.cancel,
        ));
        assert!(futures::poll!(&mut next).is_pending());
        let next_seq = receive.try_recv().unwrap().sequence;
        port.reply(seq, ChatReply::Cancelled).unwrap();
        assert!(!port.cancel.is_cancelled());
        assert!(futures::poll!(&mut next).is_pending());
        port.reply(
            next_seq,
            ChatReply::Turn {
                calls: vec![],
                text: "ok".into(),
                usage: None,
            },
        )
        .unwrap();
        assert!(matches!(next.await, Ok(ChatReply::Turn { .. })));

        let mut summary = Box::pin(request());
        assert!(futures::poll!(&mut summary).is_pending());
        let seq = receive.try_recv().unwrap().sequence;
        port.reply(
            seq,
            serde_json::from_value(json!({"kind":"cancelled"})).unwrap(),
        )
        .unwrap();
        assert!(port.cancel.is_cancelled());
        assert!(summary.await.is_err());
        assert!(port.pending.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn argentic_drives_chat_through_a_tool_batch_and_follow_up() {
        let (send, mut receive) = mpsc::unbounded_channel();
        let port = Arc::new(ChatPort {
            send: Box::new(move |request| send.send(request).map_err(|error| error.to_string())),
            pending: Mutex::default(),
            sequence: AtomicU32::new(1),
            compacted: AtomicBool::new(false),
            turns: AtomicU32::new(0),
            prepared_len: Default::default(),
            cancel: CancellationToken::new(),
        });
        let mut input = chat_input();
        input.prepare_steers = true;
        input.tools[0].function.name = "read_file".into();
        let run = run_chat(port.clone(), Some(3), input);
        let respond = async {
            let turn = receive.recv().await.unwrap();
            assert!(matches!(turn.request, RequestKind::Turn { .. }));
            port.reply(
                turn.sequence,
                ChatReply::Turn {
                    text: String::new(),
                    usage: None,
                    calls: (0..2)
                        .map(|i| ToolCall {
                            id: format!("read-{i}"),
                            name: "read_file".into(),
                            arguments: json!({"path":format!("item-{i}")}).to_string(),
                        })
                        .collect(),
                },
            )
            .unwrap();
            for i in 0..2 {
                let tools = receive.recv().await.unwrap();
                let RequestKind::Tools { call } = tools.request else {
                    panic!("expected tool")
                };
                assert_eq!(call.id, format!("read-{i}"));
                assert_eq!(call.name, "read_file");
                assert_eq!(
                    call.arguments,
                    json!({"path":format!("item-{i}")}).to_string()
                );
                port.reply(
                    tools.sequence,
                    ChatReply::Tool {
                        failed: false,
                        text: "read result".into(),
                        stop: false,
                    },
                )
                .unwrap();
            }
            let prepare = receive.recv().await.unwrap();
            assert!(matches!(prepare.request, RequestKind::Prepare { .. }));
            port.reply(
                prepare.sequence,
                ChatReply::Prepared {
                    history: Some(vec![Message::User("New direction".into())]),
                },
            )
            .unwrap();
            let turn = receive.recv().await.unwrap();
            let RequestKind::Turn {
                reminders, history, ..
            } = turn.request
            else {
                panic!("expected follow-up")
            };
            assert!(history.is_none());
            assert!(!reminders.iter().any(|text| text == "New direction"));
            port.reply(
                turn.sequence,
                ChatReply::Turn {
                    calls: vec![],
                    usage: None,
                    text: r#"<tool_call>{"name":"read_file","arguments":{}}</tool_call>"#.into(),
                },
            )
            .unwrap();
            let retry = receive.recv().await.unwrap();
            assert!(matches!(retry.request, RequestKind::Prepare { .. }));
            port.reply(
                retry.sequence,
                ChatReply::Prepared {
                    history: Some(vec![Message::User("New direction".into())]),
                },
            )
            .unwrap();
            let turn = receive.recv().await.unwrap();
            assert!(
                matches!(turn.request, RequestKind::Turn { reminders, .. } if reminders.len() == 1)
            );
            port.reply(
                turn.sequence,
                ChatReply::Turn {
                    calls: vec![],
                    text: "Done".into(),
                    usage: None,
                },
            )
            .unwrap();
        };
        let (outcome, ()) = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            tokio::join!(run, respond)
        })
        .await
        .expect("Chat completes after the tool batch");
        assert_eq!(outcome.unwrap(), "complete");
        assert!(receive.try_recv().is_err());
    }
}
