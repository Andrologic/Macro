//! Argentic owns Chat's turn loop. Macro supplies provider turns and runs the
//! admitted tools using the same UI callbacks and durable receipts as Chat.
use super::AiState;
use crate::commands::{command_error, CommandResult};
use argentic_harness::{
    config::Settings,
    policy::ReadPolicy,
    providers::{
        Chunk, Finish, Provider, ProviderError, ProviderStream, Request, ToolCall, ToolDefinition,
    },
    r#loop::{Failure, Harness, Work},
    tools::{Extensions, Page, Registry, ToolOutput},
};
use async_trait::async_trait;
use futures::{stream, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::json;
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

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum RequestKind {
    Turn,
    Tools,
}

#[derive(Serialize)]
pub(crate) struct ChatRequest {
    sequence: u32,
    #[serde(flatten)]
    request: RequestKind,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum ChatReply {
    Turn { text: String, calls: Vec<ToolCall> },
    Tool { text: String, stop: bool },
    Failed,
}

#[derive(Default, Clone)]
pub(crate) struct ChatRuns(Arc<Mutex<HashMap<(String, uuid::Uuid), Arc<ChatPort>>>>);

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
        _: Request<'_>,
        cancel: CancellationToken,
    ) -> Result<ProviderStream, ProviderError> {
        let ChatReply::Turn { text, calls } = self
            .request(RequestKind::Turn, &cancel)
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
        let mut chunks = vec![Ok(Chunk::Text(text))];
        if !calls.is_empty() {
            let calls: Vec<_> = calls
                .iter()
                .map(|call| json!({"name": call.name, "arguments": call.arguments}))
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
            usage: None,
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
        output
            .one_shot(&text, &call.id)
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
    let key = (window.label().to_owned(), run_id);
    let port = Arc::new(ChatPort {
        send: Box::new(move |request| channel.send(request).map_err(|error| error.to_string())),
        pending: Mutex::default(),
        sequence: AtomicU32::new(1),
        cancel: CancellationToken::new(),
    });
    let runs = state.argentic_chat.clone();
    {
        let mut active = runs
            .0
            .lock()
            .map_err(|error| command_error(error.to_string()))?;
        match active.entry(key.clone()) {
            Entry::Vacant(slot) => slot.insert(port.clone()),
            Entry::Occupied(_) => return Err(command_error("Chat run is already active")),
        };
    }
    let _lease = RunLease { runs, key };
    run_chat(port, max_turns).await.map_err(command_error)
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
            assert!(matches!(turn.request, RequestKind::Turn));
            port.reply(
                turn.sequence,
                ChatReply::Turn {
                    text: "".into(),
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
            assert!(matches!(turn.request, RequestKind::Turn));
            port.reply(
                turn.sequence,
                ChatReply::Turn {
                    text: "done".into(),
                    calls: vec![],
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
