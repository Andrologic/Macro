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
    r#loop::{Failure, Harness, Work},
    tools::{Extensions, Page, Registry, ToolOutput},
};
use async_trait::async_trait;
use futures::{stream, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::{hash_map::Entry, HashMap},
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc, Mutex,
    },
};
use tauri::{ipc::Channel, State, Webview};
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

const HOST_TOOL: &str = "macro_chat_tool";

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum RequestKind {
    Turn { reminders: Vec<String> },
    Tools,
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
    Turn { calls: Vec<ToolCall> },
    Tool { text: String, stop: bool },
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
        cancel: CancellationToken,
        send: impl Fn(ChatRequest) -> Result<(), String> + Send + Sync + 'static,
    ) -> CommandResult<&'static str> {
        let port = Arc::new(ChatPort {
            send: Box::new(send),
            pending: Mutex::default(),
            sequence: AtomicU32::new(1),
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
        run_chat(port, max_turns).await.map_err(command_error)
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
    cancel: CancellationToken,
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
        let result = async {
            (self.send)(ChatRequest { sequence, request })?;
            tokio::select! {
                biased;
                _ = cancel.cancelled() => Err("Chat stopped".into()),
                reply = receive => reply.map_err(|_| "Chat host disconnected".into()),
            }
        }
        .await;
        let mut pending = self.pending.lock().map_err(|error| error.to_string())?;
        if pending
            .as_ref()
            .is_some_and(|(active, _)| *active == sequence)
        {
            pending.take();
        }
        result
    }

    fn reply(&self, sequence: u32, reply: ChatReply) -> Result<(), String> {
        let mut pending = self.pending.lock().map_err(|error| error.to_string())?;
        if pending
            .as_ref()
            .is_some_and(|(active, _)| *active == sequence)
        {
            if let Some((_, send)) = pending.take() {
                let _ = send.send(reply);
            }
        }
        Ok(())
    }
}

#[async_trait]
impl Provider for ChatPort {
    async fn stream(
        &self,
        request: Request<'_>,
        cancel: CancellationToken,
    ) -> Result<ProviderStream, ProviderError> {
        // Macro supplies the real history. This request contains just the
        // shadow tool exchange and the harness's recovery reminders.
        let reminders = request
            .messages
            .iter()
            .filter_map(|message| match message {
                Message::User(text) | Message::System(text) => Some(text.clone()),
                _ => None,
            })
            .collect();
        let ChatReply::Turn { calls } = self
            .request(RequestKind::Turn { reminders }, &cancel)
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
        let mut chunks = Vec::new();
        if !calls.is_empty() {
            let calls: Vec<_> = calls
                .iter()
                .map(|call| json!({"name": call.name, "argumentsSha256": format!("{:x}", Sha256::digest(call.arguments.as_bytes()))}))
                .collect();
            // The provider generates a batch, and Macro checks the whole batch
            // before dispatch. Argentic handles repetition and the next turn.
            chunks.push(Ok(Chunk::ToolCall(ToolCall {
                id: uuid::Uuid::new_v4().to_string(),
                name: HOST_TOOL.into(),
                arguments: json!({"calls": calls}).to_string(),
            })));
        }
        chunks.push(Ok(Chunk::End {
            finish,
            usage: Some(Usage {
                prompt_tokens: 0,
                completion_tokens: 0,
                cache_read_tokens: 0,
                cache_creation_tokens: 0,
                reasoning_tokens: None,
            }),
        }));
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
        let ChatReply::Tool { text, stop } = self.request(RequestKind::Tools, cancel).await? else {
            self.cancel.cancel();
            return Err("Chat tool dispatch failed".into());
        };
        if stop {
            self.cancel.cancel();
        }
        // The real tool result is already part of Macro's provider history.
        let fingerprint = format!("{:x}", Sha256::digest(text.as_bytes()));
        output
            .one_shot(&fingerprint, &call.id)
            .map_err(|error| error.to_string())
    }
}

async fn run_chat(port: Arc<ChatPort>, max_turns: Option<u32>) -> Result<&'static str, String> {
    let empty_root = tempfile::tempdir().map_err(|error| error.to_string())?;
    let policy = ReadPolicy::compile(empty_root.path(), None, None, Some(false), &[])?;
    let registry = Registry::new(&[empty_root.path().into()], policy, json!({"type":"object"}))?
        .with_extensions(
            vec![ToolDefinition {
                name: HOST_TOOL.into(),
                description: "Dispatch the captured Chat tool calls".into(),
                parameters: json!({"type":"object","properties":{"calls":{"type":"array"}},"required":["calls"]}),
            }],
            port.clone(),
        )?;
    let settings = Settings::resolve(
        &json!({
            "maxTurns": max_turns.unwrap_or(u32::MAX),
            "maxProviderRequests": max_turns.unwrap_or(u32::MAX),
            // These are bookkeeping exchanges. Macro owns provider limits,
            // context and timeout, and cancels this port via the same signal.
            "maxOutputTokens": 1,
            "maxTurnMs": u32::MAX,
            "compaction": { "enabled": false },
        }),
        &json!({}),
        &json!({}),
    )?;
    let harness =
        Harness::new(port.clone(), Arc::new(registry), settings).with_run_request_budget(None);
    let work = Work {
        model: "macro/chat"
            .parse()
            .map_err(|error: ProviderError| error.to_string())?,
        reasoning_effort: None,
        messages: Vec::new(),
        submission_required: false,
        max_corrections: 0,
    };
    let (_steer, input) = mpsc::channel(1);
    let report = harness.run(work, &(), input, port.cancel.clone()).await;
    report.physical_end.wait_for_workers().await;
    match report.outcome {
        Ok(_) | Err(Failure::Cancelled) => Ok("complete"),
        Err(Failure::TurnLimit | Failure::Provider(ProviderError::RequestLimit)) => Ok("turnLimit"),
        Err(Failure::ToolLoop) => Ok("toolLoop"),
        Err(Failure::TokenLimit | Failure::HistoryLimit) => Ok("tokenLimit"),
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
    channel: Channel<ChatRequest>,
) -> CommandResult<&'static str> {
    state
        .argentic_chat
        .run(
            (window.label().to_owned(), run_id),
            max_turns,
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
                CancellationToken::new(),
                move |request| send.send(request).map_err(|error| error.to_string()),
            );
            let respond = async {
                while let Some(request) = receive.recv().await {
                    let reply = match request.request {
                        RequestKind::Turn { .. } => ChatReply::Turn {
                            calls: vec![ToolCall {
                                id: request.sequence.to_string(),
                                name: "read".to_owned(),
                                arguments: "{}".to_owned(),
                            }],
                        },
                        RequestKind::Tools => ChatReply::Tool {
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
            CancellationToken::new(),
            move |request| send.send(request).map_err(|error| error.to_string()),
        );
        let close = async {
            let request = receive.recv().await.unwrap();
            let port = runs.0.lock().unwrap()[&key].clone();
            runs.cancel_webview("unrelated");
            assert!(!port.cancel.is_cancelled());
            runs.cancel_webview("test");
            port.reply(request.sequence, ChatReply::Turn { calls: vec![] })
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

    #[tokio::test]
    async fn argentic_drives_chat_through_a_tool_batch_and_follow_up() {
        let (send, mut receive) = mpsc::unbounded_channel();
        let port = Arc::new(ChatPort {
            send: Box::new(move |request| send.send(request).map_err(|error| error.to_string())),
            pending: Mutex::default(),
            sequence: AtomicU32::new(1),
            cancel: CancellationToken::new(),
        });
        let run = run_chat(port.clone(), Some(2));
        let respond = async {
            let turn = receive.recv().await.unwrap();
            assert!(matches!(turn.request, RequestKind::Turn { .. }));
            port.reply(
                turn.sequence,
                ChatReply::Turn {
                    calls: vec![ToolCall {
                        id: "read-0".into(),
                        name: "read".into(),
                        arguments: "{}".into(),
                    }],
                },
            )
            .unwrap();
            let tools = receive.recv().await.unwrap();
            assert!(matches!(tools.request, RequestKind::Tools));
            port.reply(
                tools.sequence,
                ChatReply::Tool {
                    text: "read result".into(),
                    stop: false,
                },
            )
            .unwrap();
            let turn = receive.recv().await.unwrap();
            assert!(matches!(turn.request, RequestKind::Turn { .. }));
            port.reply(turn.sequence, ChatReply::Turn { calls: vec![] })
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
