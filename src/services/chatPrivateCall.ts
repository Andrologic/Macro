import { isTauri } from '@tauri-apps/api/core';
import { createStore } from 'zustand/vanilla';
import {
  mcpPrivateCall,
  mcpPrivateReply,
  type PrivateCallOutcome,
  type PrivateCallPrompt,
} from './ipc/mcp';
import type { ChatToolAdmission } from './ipc/chatAdmission';
import type { ScopedTurnConfiguration } from './configurationClient';

export interface ChatPrivateCallRequest extends PrivateCallPrompt {
  conversationId: string;
  assistantMessageId: string;
  serverId: string;
  toolName: string;
  reason: string;
  argumentsText: string;
}

export const chatPrivateCallCard = createStore<ChatPrivateCallRequest | null>(() => null);

export function isPrivateCallServer(definition: Record<string, unknown> | undefined): boolean {
  if (definition?.enabled !== true || definition.authorization) return false;
  const transport = definition.transport as { type?: string; url?: string; headers?: Record<string, string> } | undefined;
  if (transport?.type !== 'streamable_http' || !transport.url ||
      Object.keys(transport.headers ?? {}).some((name) => name.toLowerCase() === 'authorization')) return false;
  try {
    const url = new URL(transport.url);
    return url.protocol === 'https:' && !url.search && !url.hash && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function canOfferChatPrivateCall(config: ScopedTurnConfiguration | null): boolean {
  return isTauri() && Boolean(config && config.riskLevel !== 'strict' &&
    Object.values(config.mcpServers).some(isPrivateCallServer));
}

/** The password input is the only frontend caller that passes a value here. */
export async function replyToChatPrivateCall(id: string, value: string | null): Promise<void> {
  await mcpPrivateReply(id, value);
  if (chatPrivateCallCard.getState()?.id === id) chatPrivateCallCard.setState(null);
}

export async function runChatPrivateCall(
  args: Record<string, unknown>,
  config: ScopedTurnConfiguration,
  context: {
    conversationId: string;
    assistantMessageId: string;
    signal: AbortSignal;
    chatAdmission?: ChatToolAdmission;
  },
): Promise<PrivateCallOutcome> {
  const { conversationId, assistantMessageId, signal, chatAdmission } = context;
  const { server_id: serverId, tool_name: toolName, reason, arguments: toolArguments } = args;
  if (typeof serverId !== 'string' || typeof toolName !== 'string' || !toolName.trim() ||
      typeof reason !== 'string' || !reason.trim() || reason.length > 500 ||
      !toolArguments || typeof toolArguments !== 'object' || Array.isArray(toolArguments) ||
      !Object.hasOwn(config.mcpServers, serverId) || !isPrivateCallServer(config.mcpServers[serverId])) {
    throw new Error('Invalid private MCP call.');
  }
  const argumentsText = JSON.stringify(toolArguments, null, 2);
  if (argumentsText.length > 16 * 1024 || signal.aborted) {
    throw new Error('Private MCP call is unavailable.');
  }
  let requestId: string | undefined;
  let settled = false;
  const abort = () => {
    if (requestId) {
      if (chatPrivateCallCard.getState()?.id === requestId) chatPrivateCallCard.setState(null);
      void replyToChatPrivateCall(requestId, null).catch(() => undefined);
    }
  };
  const receive = (prompt: PrivateCallPrompt) => {
    requestId = prompt.id;
    if (settled || signal.aborted) {
      abort();
      return;
    }
    chatPrivateCallCard.setState({ ...prompt, conversationId, assistantMessageId, serverId, toolName, reason, argumentsText }, true);
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await mcpPrivateCall({
      selector: { serverId, projectIds: config.projectIds },
      toolName,
      arguments: toolArguments as Record<string, unknown>,
      chatAdmission,
    }, receive);
  } finally {
    settled = true;
    signal.removeEventListener('abort', abort);
    if (requestId && chatPrivateCallCard.getState()?.id === requestId) chatPrivateCallCard.setState(null);
  }
}
