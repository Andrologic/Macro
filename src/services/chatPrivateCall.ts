import { isTauri } from '@tauri-apps/api/core';
import { isDemoBuild } from '../demoMode';
import {
  mcpPrivateCall,
  mcpPrivateReply,
  type PrivateCallOutcome,
  type PrivateCallPrompt,
  type PrivateDelivery,
  type PrivateResultSelection,
} from './ipc/mcp';
import { SECRET_REQUEST_HEADERS } from '../shared/macroToolRegistry';
import type { ChatToolAdmission } from './ipc/chatAdmission';
import type { ScopedTurnConfiguration } from './configurationClient';

/** A value the user types in the private card. Labels come from the model. */
export interface SecretField {
  name: string;
  /** Empty when the caller has no label; the card then uses its own. */
  label: string;
  placeholder?: string;
  secret: boolean;
}

export interface McpCallDestination {
  kind: 'mcp_call';
  serverId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  resultSelection?: PrivateResultSelection;
  delivery: PrivateDelivery;
}

/** `request_secret` arguments once validated. The destination is fixed at request time. */
export interface SecretRequest {
  reason: string;
  fields: SecretField[];
  url?: string;
  destination: McpCallDestination;
}

export interface ChatPrivateCallRequest extends PrivateCallPrompt {
  conversationId: string;
  assistantMessageId: string;
  serverId: string;
  reason: string;
  argumentsText: string;
  fields: SecretField[];
  url?: string;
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

/** Values are typed only in the desktop webview. The browser demo simulates it and drops them. */
export const canAnswerSecretRequests = (): boolean => isTauri() || isDemoBuild;

export function canOfferChatPrivateCall(config: ScopedTurnConfiguration | null): boolean {
  return canAnswerSecretRequests() && Boolean(config && config.riskLevel !== 'strict' &&
    Object.values(config.mcpServers).some(isPrivateCallServer));
}

/** The private card is the only frontend caller that passes values here. */
export async function replyToChatPrivateCall(id: string, values: Record<string, string> | null): Promise<void> {
  const validation = pendingValidation;
  if (values !== null) {
    if (validation?.id !== id) return;
    const allowed = await validation.revalidate().catch(() => false);
    if (pendingValidation !== validation) return;
    if (!allowed) values = null;
  }
  await mcpPrivateReply(id, values);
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

/** Raised for arguments the model can correct; the message is returned to it. */
export class SecretRequestError extends Error {}

const FIELD_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const SECRET_HEADER_SET = new Set<string>(SECRET_REQUEST_HEADERS.map(name => name.toLowerCase()));

export const isAllowedSecretHeader = (name: string): boolean => SECRET_HEADER_SET.has(name.toLowerCase());

/** Characters an HTTP header can carry: one word for Bearer, inner spaces for a named header. */
export const secretValuePattern = (bearer: boolean): string =>
  bearer ? '[!-~]+' : '[!-~]([ -~]*[!-~])?';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const optionalText = (value: unknown, max: number): value is string | undefined =>
  value === undefined || (typeof value === 'string' && value.length <= max);

function readFields(value: unknown): SecretField[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) {
    throw new SecretRequestError('Provide one to eight fields.');
  }
  const fields = value.map((entry): SecretField => {
    const { name, label, placeholder, secret } = isRecord(entry) ? entry : {};
    if (typeof name !== 'string' || !FIELD_NAME.test(name) ||
        typeof label !== 'string' || !label.trim() || label.length > 80 ||
        !optionalText(placeholder, 120) || (secret !== undefined && typeof secret !== 'boolean')) {
      throw new SecretRequestError(
        'Each field needs an uppercase name such as PASSWORD, a short label, and an optional placeholder.',
      );
    }
    return { name, label: label.trim(), ...(placeholder ? { placeholder } : {}), secret: secret ?? true };
  });
  if (new Set(fields.map(field => field.name)).size !== fields.length) {
    throw new SecretRequestError('Field names must be distinct.');
  }
  return fields;
}

function readUrl(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    if (typeof value !== 'string' || value.length > 2048) throw new Error();
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error();
    return url.toString();
  } catch {
    throw new SecretRequestError('The url must be an https sign-in or setup page.');
  }
}

function readDelivery(value: unknown): PrivateDelivery {
  if (value === undefined) return { kind: 'bearer' };
  const { kind, name } = isRecord(value) ? value : {};
  if (kind === 'bearer' && name === undefined) return { kind };
  if (kind === 'header' && typeof name === 'string' && isAllowedSecretHeader(name)) return { kind, name };
  throw new SecretRequestError(
    `delivery is either {"kind":"bearer"} or {"kind":"header","name":…} with one of these names: ${SECRET_REQUEST_HEADERS.join(', ')}.`,
  );
}

function readMcpCall(value: Record<string, unknown>): McpCallDestination {
  const { server_id: serverId, tool_name: toolName, arguments: toolArguments } = value;
  if (typeof serverId !== 'string' || !serverId || typeof toolName !== 'string' || !toolName.trim() ||
      !isRecord(toolArguments)) {
    throw new SecretRequestError('An mcp_call destination needs server_id, tool_name and an arguments object.');
  }
  let resultSelection: PrivateResultSelection | undefined;
  try {
    resultSelection = readPrivateResultSelection(value.result_selection);
  } catch (error) {
    throw new SecretRequestError((error as Error).message);
  }
  return {
    kind: 'mcp_call', serverId, toolName, arguments: toolArguments,
    ...(resultSelection ? { resultSelection } : {}),
    delivery: readDelivery(value.delivery),
  };
}

/** Validates `request_secret` arguments. The destination is part of the request. */
export function readSecretRequest(args: Record<string, unknown>): SecretRequest {
  const { reason } = args;
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) {
    throw new SecretRequestError('Give a short reason of at most 500 characters.');
  }
  const destination = isRecord(args.destination) ? args.destination : {};
  if (destination.kind !== 'mcp_call') {
    throw new SecretRequestError('Supported destination kinds: mcp_call.');
  }
  const fields = readFields(args.fields);
  if (fields.length !== 1 || !fields[0].secret) {
    throw new SecretRequestError('An mcp_call destination takes exactly one masked field.');
  }
  return { reason: reason.trim(), fields, url: readUrl(args.url), destination: readMcpCall(destination) };
}

export async function runChatPrivateCall(
  request: SecretRequest,
  config: ScopedTurnConfiguration,
  context: {
    conversationId: string;
    assistantMessageId: string;
    signal: AbortSignal;
    revalidate(): Promise<boolean>;
    chatAdmission?: ChatToolAdmission;
  },
): Promise<PrivateCallOutcome> {
  const { conversationId, assistantMessageId, signal, chatAdmission, revalidate } = context;
  const { reason, fields, url, destination } = request;
  const { serverId, toolName, arguments: toolArguments, resultSelection, delivery } = destination;
  if (!Object.hasOwn(config.mcpServers, serverId) || !isPrivateCallServer(config.mcpServers[serverId])) {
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
    chatPrivateCallCard.setState({
      ...prompt, conversationId, assistantMessageId, serverId, reason, argumentsText, fields,
      ...(url ? { url } : {}), ...(resultSelection ? { resultSelection } : {}),
    });
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await mcpPrivateCall({
      selector: { serverId, projectIds: config.projectIds },
      toolName,
      arguments: toolArguments,
      resultSelection,
      fields: fields.map(({ name, secret }) => ({ name, secret })),
      delivery,
      chatAdmission,
    }, receive);
  } finally {
    settled = true;
    signal.removeEventListener('abort', abort);
    if (pendingValidation?.id === requestId) pendingValidation = undefined;
    if (requestId && chatPrivateCallCard.getState()?.id === requestId) chatPrivateCallCard.setState(null);
  }
}
