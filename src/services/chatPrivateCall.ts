import { isTauri } from '@tauri-apps/api/core';
import {
  mcpPrivateCall,
  mcpPrivateReply,
  type PrivateCallOutcome,
  type PrivateCallPrompt,
  type PrivateResultSelection,
} from './ipc/mcp';
import type { ChatToolAdmission } from './ipc/chatAdmission';
import type { ScopedTurnConfiguration } from './configurationClient';

export interface ChatPrivateCallRequest extends PrivateCallPrompt {
  conversationId: string;
  assistantMessageId: string;
  serverId: string;
  reason: string;
  argumentsText: string;
  resultSelection?: PrivateResultSelection;
}

let privateCallCard: ChatPrivateCallRequest | null = null;
const cardListeners = new Set<() => void>();
export const chatPrivateCallCard = {
  getState: () => privateCallCard,
  setState(request: ChatPrivateCallRequest | null) {
    if (privateCallCard === request) return;
    privateCallCard = request;
    cardListeners.forEach(listener => listener());
  },
  subscribe(listener: () => void) {
    cardListeners.add(listener);
    return () => { cardListeners.delete(listener); };
  },
};
let pendingValidation: { id: string; revalidate(): Promise<boolean> } | undefined;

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
  const validation = pendingValidation;
  if (value !== null) {
    if (validation?.id !== id) return;
    const allowed = await validation.revalidate().catch(() => false);
    if (pendingValidation !== validation) return;
    if (!allowed) value = null;
  }
  await mcpPrivateReply(id, value);
  if (chatPrivateCallCard.getState()?.id === id) chatPrivateCallCard.setState(null);
}

export function readPrivateResultSelection(value: unknown): PrivateResultSelection | undefined {
  if (value === undefined) return undefined;
  const { field, choices } = (value ?? {}) as Partial<PrivateResultSelection>;
  const validLabel = (label: unknown): label is string =>
    typeof label === 'string' && label.trim().length > 0 && /^[\p{L}\p{N} _.-]+$/u.test(label) &&
    new TextEncoder().encode(label).length <= 64;
  if (!validLabel(field) || !Array.isArray(choices) || choices.length < 2 || choices.length > 8 ||
      !choices.every(validLabel) || new Set(choices).size !== choices.length) {
    throw new Error('Provide a result field and two to eight distinct choices.');
  }
  return { field, choices };
}

export async function runChatPrivateCall(
  args: Record<string, unknown>,
  config: ScopedTurnConfiguration,
  context: {
    conversationId: string;
    assistantMessageId: string;
    signal: AbortSignal;
    revalidate(): Promise<boolean>;
    resultSelection?: PrivateResultSelection;
    chatAdmission?: ChatToolAdmission;
  },
): Promise<PrivateCallOutcome> {
  const { conversationId, assistantMessageId, signal, chatAdmission, revalidate, resultSelection } = context;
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
      if (pendingValidation?.id === requestId) pendingValidation = undefined;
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
    pendingValidation = { id: prompt.id, revalidate };
    chatPrivateCallCard.setState({ ...prompt, conversationId, assistantMessageId, serverId, reason, argumentsText, resultSelection });
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await mcpPrivateCall({
      selector: { serverId, projectIds: config.projectIds },
      toolName,
      arguments: toolArguments as Record<string, unknown>,
      resultSelection,
      chatAdmission,
    }, receive);
  } finally {
    settled = true;
    signal.removeEventListener('abort', abort);
    if (pendingValidation?.id === requestId) pendingValidation = undefined;
    if (requestId && chatPrivateCallCard.getState()?.id === requestId) chatPrivateCallCard.setState(null);
  }
}
