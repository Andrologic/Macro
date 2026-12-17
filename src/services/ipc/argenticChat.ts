import { Channel, isTauri } from '@tauri-apps/api/core';
import { invoke, isBrowserRuntimeBridgeEnabled, listen } from '../tauriRuntimeBridge';

export type HarnessCall = { id: string; name: string; arguments: string };
export type HarnessMessage = { System: string } | { User: string }
  | { Assistant: { text: string; reasoning: string; calls: HarnessCall[]; replay: null } }
  | { Tool: { call_id: string; content: string } };
export type HarnessUsage = { promptTokens: number; completionTokens: number; cacheReadTokens?: number; reasoningTokens?: number };
export interface ChatHarnessInput {
  model: string;
  messages: HarnessMessage[];
  tools: unknown[];
  prepareSteers?: boolean;
  contextWindow?: number;
  outputLimit?: number;
}

export type ChatHarnessRequest = { sequence: number } & (
  | { kind: 'turn'; reminders: string[]; history?: HarnessMessage[]; outputLimit?: number }
  | { kind: 'prepare'; history?: HarnessMessage[] | null }
  | { kind: 'cancelSummary' }
  | { kind: 'summary'; messages: HarnessMessage[]; outputLimit: number }
  | { kind: 'tools'; call: HarnessCall }
);
export type ChatHarnessOutcome = 'complete' | 'turnLimit' | 'toolLoop' | 'tokenLimit' | 'turnTimeout';
export type ChatHarnessReply =
  | { kind: 'turn'; calls: HarnessCall[]; text?: string; usage?: HarnessUsage }
  | { kind: 'tool'; text: string; stop: boolean; failed?: boolean }
  | { kind: 'prepared'; history?: HarnessMessage[] }
  | { kind: 'cancelled' }
  | { kind: 'failed' };

export const hasArgenticChatRuntime = () => isTauri() || isBrowserRuntimeBridgeEnabled();

export async function runArgenticChat(
  runId: string,
  maxTurns: number | null,
  receive: (request: ChatHarnessRequest) => void,
  input?: ChatHarnessInput,
): Promise<ChatHarnessOutcome> {
  if (isBrowserRuntimeBridgeEnabled()) {
    const unlisten = await listen<{ runId: string; request: ChatHarnessRequest }>('ai:argentic-chat', ({ payload }) => {
      if (payload.runId === runId) receive(payload.request);
    });
    try {
      const { invokeBrowserRuntime } = await import('../browserRuntimeTransport');
      // Individual IPC operations remain bounded. This request owns every
      // provider turn and can outlast the browser transport's RPC deadline.
      return await invokeBrowserRuntime('ai_run_argentic_chat_browser', { runId, maxTurns, input }, undefined, null);
    } finally {
      unlisten();
    }
  }
  const channel = new Channel<ChatHarnessRequest>();
  channel.onmessage = receive;
  return invoke('ai_run_argentic_chat', { runId, maxTurns, input, channel });
}

export function replyToArgenticChat(runId: string, sequence: number, reply: ChatHarnessReply): Promise<void> {
  return invoke('ai_reply_argentic_chat', { runId, sequence, reply });
}

export function cancelArgenticChat(runId: string): Promise<void> {
  return invoke('ai_cancel_argentic_chat', { runId });
}
