import { Channel } from '@tauri-apps/api/core';
import { invoke } from '../tauriRuntimeBridge';

export type ChatHarnessRequest = { sequence: number; kind: 'turn' | 'tools' };
export type ChatHarnessReply =
  | { kind: 'turn'; text: string; calls: { id: string; name: string; arguments: string }[] }
  | { kind: 'tool'; text: string; stop: boolean }
  | { kind: 'failed' };

export const hasArgenticChatRuntime = () =>
  typeof window !== 'undefined' && typeof (window as Window & { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__?.invoke === 'function';

export function runArgenticChat(
  runId: string,
  maxTurns: number | null,
  receive: (request: ChatHarnessRequest) => void,
): Promise<'complete' | 'turnLimit'> {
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
