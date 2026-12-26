import { isTauri } from '@tauri-apps/api/core';
import { isDemoBuild } from '../demoMode';
import {
  mcpPrivateCall,
  mcpPrivateReply,
  secretRequestStorableRefs,
  secretRequestStore,
  type PrivateCallOutcome,
  type PrivateCallPrompt,
  type PrivateDelivery,
  type PrivateResultSelection,
  type SecretStorePrompt,
  type SecretStoreTarget,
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

/** Saves each field under a reference the configuration already declares. */
export interface StoreDestination {
  kind: 'store';
  /** Field name to `macro-secret://` reference. */
  secretRefs: Record<string, string>;
}

/** `request_secret` arguments once validated. The destination is fixed at request time. */
export interface SecretRequest {
  reason: string;
  fields: SecretField[];
  url?: string;
  destination: McpCallDestination | StoreDestination;
}

export interface ChatPrivateCallRequest extends PrivateCallPrompt {
  kind: 'mcp_call';
  conversationId: string;
  assistantMessageId: string;
  serverId: string;
  reason: string;
  argumentsText: string;
  fields: SecretField[];
  url?: string;
  resultSelection?: PrivateResultSelection;
}

export interface ChatSecretStoreRequest {
  kind: 'store';
  id: string;
  conversationId: string;
  assistantMessageId: string;
  reason: string;
  fields: SecretField[];
  url?: string;
  /** One per field, in field order. */
  targets: SecretStoreTarget[];
}

export type ChatSecretRequestCard = ChatPrivateCallRequest | ChatSecretStoreRequest;

let privateCallCard: ChatSecretRequestCard | null = null;
const cardListeners = new Set<() => void>();
export const chatPrivateCallCard = {
  getState: () => privateCallCard,
  setState(request: ChatSecretRequestCard | null) {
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
export const canAnswerSecretRequests = (): boolean => isTauri() || isDemoBuild === true;

/** Offered when an MCP server can receive a value, directly or through the vault. */
export function canOfferChatPrivateCall(config: ScopedTurnConfiguration | null): boolean {
  return canAnswerSecretRequests() && Boolean(config && config.riskLevel !== 'strict' && (
    Object.values(config.mcpServers).some(isPrivateCallServer) || storableSecretRefs(config).length > 0));
}

/**
 * References a `store` destination may use: the `macro-secret://` values an
 * MCP server already declares in its environment, headers or OAuth client. Rust applies the same rule before saving, and also
 * refuses a place an AI provider id shares in the vault.
 */
export function storableSecretRefs(
  config: Pick<ScopedTurnConfiguration, 'declaredMcpServers' | 'storableSecretRefs'>,
): string[] {
  // Rust's answer, when the desktop runtime gave one, is the authority.
  if (config.storableSecretRefs) return [...config.storableSecretRefs];
  const refs = new Set<string>();
  // Enabled or not: credentials can be saved before the server is turned on.
  for (const [serverId, definition] of Object.entries(config.declaredMcpServers ?? {})) {
    const transport = isRecord(definition.transport) ? definition.transport : {};
    const values = transport.type === 'stdio' ? transport.env :
      transport.type === 'streamable_http' ? transport.headers : undefined;
    if (isRecord(values)) {
      for (const value of Object.values(values)) {
        if (typeof value === 'string' && value.startsWith(`macro-secret://mcp-env/${serverId}/`)) refs.add(value);
      }
    }
    if (transport.type !== 'streamable_http') continue;
    const authorization = isRecord(definition.authorization) ? definition.authorization : {};
    const oauthRef = `macro-secret://mcp-oauth-client/${serverId}`;
    // Written camelCase; older files may still carry snake_case.
    if (authorization.clientSecretRef === oauthRef || authorization.client_secret_ref === oauthRef) refs.add(oauthRef);
  }
  return [...refs];
}

/** Requests already answered, so a refusal followed by a stop replies once. */
const answeredRequests = new Set<string>();

/** The private card is the only frontend caller that passes values here. */
export async function replyToChatPrivateCall(id: string, values: Record<string, string> | null): Promise<void> {
  if (answeredRequests.has(id)) return;
  const validation = pendingValidation;
  if (values !== null) {
    if (validation?.id !== id) return;
    const allowed = await validation.revalidate().catch(() => false);
    if (pendingValidation !== validation || answeredRequests.has(id)) return;
    if (!allowed) values = null;
  }
  answeredRequests.add(id);
  try {
    await mcpPrivateReply(id, values);
  } catch (error) {
    // Rust keeps a request whose values it refused, and the card lets the user retry.
    answeredRequests.delete(id);
    throw error;
  }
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

/** The limits Rust applies to every value: at most 4096 UTF-8 bytes on one line. */
export const isSendableSecretValue = (value: string): boolean =>
  value.length > 0 && new TextEncoder().encode(value).length <= 4096 &&
  ![...value].some(char => {
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || (code >= 0x7f && code <= 0x9f);
  });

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

function readStore(value: Record<string, unknown>, fields: SecretField[]): StoreDestination {
  const refs = isRecord(value.secret_refs) ? value.secret_refs : {};
  const names = Object.keys(refs);
  const valid = names.length === fields.length && fields.every(field => {
    const ref = refs[field.name];
    return typeof ref === 'string' && ref.startsWith('macro-secret://') && ref.length <= 512;
  });
  if (!valid || new Set(Object.values(refs)).size !== names.length) {
    throw new SecretRequestError(
      'A store destination maps every field name to a distinct macro-secret:// reference in secret_refs.',
    );
  }
  return { kind: 'store', secretRefs: Object.fromEntries(fields.map(field => [field.name, refs[field.name] as string])) };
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

const DESTINATION_PROPERTIES = {
  mcp_call: ['kind', 'server_id', 'tool_name', 'arguments', 'delivery', 'result_selection'],
  store: ['kind', 'secret_refs'],
};

/** Validates `request_secret` arguments. The destination is part of the request. */
export function readSecretRequest(args: Record<string, unknown>): SecretRequest {
  const { reason } = args;
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) {
    throw new SecretRequestError('Give a short reason of at most 500 characters.');
  }
  const destination = isRecord(args.destination) ? args.destination : {};
  if (destination.kind !== 'mcp_call' && destination.kind !== 'store') {
    throw new SecretRequestError('Supported destination kinds: mcp_call, store.');
  }
  const allowed = DESTINATION_PROPERTIES[destination.kind];
  const foreign = Object.keys(destination).filter(key => !allowed.includes(key));
  if (foreign.length) {
    throw new SecretRequestError(
      `A ${destination.kind} destination takes only ${allowed.filter(key => key !== 'kind').join(', ')}; remove ${foreign.join(', ')}.`,
    );
  }
  const fields = readFields(args.fields);
  const url = readUrl(args.url);
  if (destination.kind === 'store') {
    return { reason: reason.trim(), fields, url, destination: readStore(destination, fields) };
  }
  if (fields.length !== 1 || !fields[0].secret) {
    throw new SecretRequestError('An mcp_call destination takes exactly one masked field.');
  }
  return { reason: reason.trim(), fields, url, destination: readMcpCall(destination) };
}

interface SecretRequestContext {
  conversationId: string;
  assistantMessageId: string;
  signal: AbortSignal;
  revalidate(): Promise<boolean>;
  chatAdmission?: ChatToolAdmission;
}

/**
 * Shows the card when Rust sends its prompt, once the request is still allowed,
 * and closes it when the request ends, is aborted, or arrives after the turn
 * stopped. A request no longer allowed is closed before the user types anything.
 */
async function withSecretCard<P extends { id: string }>(
  signal: AbortSignal,
  revalidate: () => Promise<boolean>,
  toCard: (prompt: P) => ChatSecretRequestCard,
  start: (receive: (prompt: P) => void) => Promise<PrivateCallOutcome>,
): Promise<PrivateCallOutcome> {
  let requestId: string | undefined;
  let settled = false;
  let refused = false;
  let cancelled = false;
  const abort = () => {
    if (requestId && !cancelled) {
      // replyToChatPrivateCall answers each request once, even after the user's refusal.
      cancelled = true;
      if (pendingValidation?.id === requestId) pendingValidation = undefined;
      if (chatPrivateCallCard.getState()?.id === requestId) chatPrivateCallCard.setState(null);
      void replyToChatPrivateCall(requestId, null).catch(() => undefined);
    }
  };
  const receive = (prompt: P) => {
    requestId = prompt.id;
    if (settled || signal.aborted) {
      abort();
      return;
    }
    void revalidate().catch(() => false).then(allowed => {
      // An abort meanwhile already answered Rust through the listener.
      if (settled || signal.aborted || requestId !== prompt.id) return;
      if (!allowed) {
        refused = true;
        abort();
        return;
      }
      pendingValidation = { id: prompt.id, revalidate };
      chatPrivateCallCard.setState(toCard(prompt));
    });
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    const outcome = await start(receive);
    if (refused) throw new Error('Secret request is no longer allowed.');
    return outcome;
  } finally {
    settled = true;
    signal.removeEventListener('abort', abort);
    if (requestId) answeredRequests.delete(requestId);
    if (pendingValidation?.id === requestId) pendingValidation = undefined;
    if (requestId && chatPrivateCallCard.getState()?.id === requestId) chatPrivateCallCard.setState(null);
  }
}

/** What the toolbox shows: Rust's list on the desktop, the configuration's reading elsewhere. */
export const loadStorableSecretRefs = (conversationId?: string): Promise<string[] | null> =>
  isTauri() || isDemoBuild === true ? secretRequestStorableRefs(conversationId).catch(() => []) : Promise.resolve(null);

export async function runChatSecretStore(
  request: SecretRequest & { destination: StoreDestination },
  context: SecretRequestContext,
): Promise<PrivateCallOutcome> {
  const { conversationId, assistantMessageId, signal, chatAdmission, revalidate } = context;
  const { reason, fields, url, destination } = request;
  if (signal.aborted) throw new Error('Secret request is unavailable.');
  return withSecretCard<SecretStorePrompt>(signal, revalidate, prompt => ({
    kind: 'store', id: prompt.id, conversationId, assistantMessageId, reason, fields,
    ...(url ? { url } : {}), targets: prompt.targets,
  }), receive => secretRequestStore({
    fields: fields.map(({ name, secret }) => ({ name, secret })),
    secretRefs: fields.map(field => destination.secretRefs[field.name]),
    chatAdmission,
  }, receive));
}

export async function runChatPrivateCall(
  request: SecretRequest & { destination: McpCallDestination },
  config: ScopedTurnConfiguration,
  context: SecretRequestContext,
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
  return withSecretCard<PrivateCallPrompt>(signal, revalidate, prompt => ({
    ...prompt, kind: 'mcp_call', conversationId, assistantMessageId, serverId, reason, argumentsText, fields,
    ...(url ? { url } : {}), ...(resultSelection ? { resultSelection } : {}),
  }), receive => mcpPrivateCall({
    selector: { serverId, projectIds: config.projectIds },
    toolName,
    arguments: toolArguments,
    resultSelection,
    fields: fields.map(({ name, secret }) => ({ name, secret })),
    delivery,
    chatAdmission,
  }, receive));
}
