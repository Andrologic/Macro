import { Channel } from '@tauri-apps/api/core';
import { invoke, isBrowserRuntimeBridgeEnabled, listen } from '../tauriRuntimeBridge';

export type ChatHarnessRequest = { sequence: number } & (
  | { kind: 'turn'; reminders: string[] }
  | { kind: 'tools' }
);
export type ChatHarnessOutcome = 'complete' | 'turnLimit' | 'toolLoop' | 'tokenLimit' | 'turnTimeout';
export type ChatHarnessReply =
  | { kind: 'turn'; calls: { id: string; name: string; arguments: string }[] }
  | { kind: 'tool'; text: string; stop: boolean }
  | { kind: 'failed' };

export const hasArgenticChatRuntime = () =>
  isBrowserRuntimeBridgeEnabled() || (typeof window !== 'undefined' &&
    typeof (window as Window & { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__?.invoke === 'function');

export async function runArgenticChat(
  runId: string,
  maxTurns: number | null,
  receive: (request: ChatHarnessRequest) => void,
): Promise<ChatHarnessOutcome> {
  if (isBrowserRuntimeBridgeEnabled()) {
    const unlisten = await listen<{ runId: string; request: ChatHarnessRequest }>('ai:argentic-chat', ({ payload }) => {
      if (payload.runId === runId) receive(payload.request);
    });
    try {
      return await invoke('ai_run_argentic_chat_browser', { runId, maxTurns });
    } finally {
      unlisten();
    }
  }
  const channel = new Channel<ChatHarnessRequest>();
  channel.onmessage = receive;
  return invoke('ai_run_argentic_chat', { runId, maxTurns, channel });
}

export function replyToArgenticChat(runId: string, sequence: number, reply: ChatHarnessReply): Promise<void> {
  return invoke('ai_reply_argentic_chat', { runId, sequence, reply });
}

export function cancelArgenticChat(runId: string): Promise<void> {
  return invoke('ai_cancel_argentic_chat', { runId });
}
