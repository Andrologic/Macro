import {
  validateContentMessage, validateContentResponse,
  type ContentNegotiate, type ContentNegotiated, type ContentRequest,
  type ContentResponse, type ContentEventsRequest,
} from './contentProtocol';
import { PilotClientError } from './clientError';
import type { ReadAuthoritySupport } from './readAuthority';

// The read transport never submits commands. Sending uses the separate v1 exchange port.
export const CONSUMER_READ_OPERATIONS = [
  'workspace.list', 'instance.models', 'projects.list', 'conversations.list', 'conversation.read',
  'conversations.catalog', 'conversation.window', 'conversation.reflections.read',
] as const;
export const CONSUMER_CAPABILITIES = [
  'workspace-navigation-1', 'architect-design-1', 'instance-models-1', 'network-reliability-1', 'conversations-1', 'conversation-history-1', 'conversation-reflections-1', 'read-authority-1',
] as const;
export type ConsumerOperation = typeof CONSUMER_READ_OPERATIONS[number];
export const CHAT_SETUP_CAPABILITIES = ['conversation-interactions-1', 'conversation-models-1'] as const;
export type ConsumerCapability = typeof CONSUMER_CAPABILITIES[number] | typeof CHAT_SETUP_CAPABILITIES[number];
export type ChatSetupOperation = 'conversation.create' | 'conversation.interactions' | 'conversation.interact';
export type ConsumerReadRequest = ContentRequest<ConsumerOperation>;
export type ConsumerReadRequestFor<O extends ConsumerOperation> = Extract<ConsumerReadRequest, { operation: O }> & ConsumerReadRequest;
export type ConsumerReadResponse<O extends ConsumerOperation = ConsumerOperation> = Extract<ContentResponse, { operation: O }> & Extract<ContentResponse, { operation: ConsumerOperation }>;

/** Non-secret native context. Account ID is the relay's account incarnation. */
export interface ConsumerIdentity {
  key: string;
  configurationId: string;
  relayOrigin: string;
  accountId: string;
  sessionId: string;
  epoch: number;
  /** Non-secret fence, retired before credential replacement or suspension. */
  credentialGeneration?: number;
}
export type ConsumerDispatch =
  | { kind: 'negotiate'; request: ContentNegotiate }
  | { kind: 'submit' | 'poll'; request: ConsumerReadRequest }
  | { kind: 'setup' | 'setup-poll'; request: ContentRequest<ChatSetupOperation> }
  | { kind: 'events'; request: ContentEventsRequest };
export interface ConsumerTransport {
  readAuthority?: ReadAuthoritySupport;
  chatOutbox?(context: ConsumerIdentity): import('./remoteChat').RemoteChatOutbox;
  context(): ConsumerIdentity;
  subscribe(listener: () => void): () => void;
  id(): string;
  now(): number;
  send(context: ConsumerIdentity, instanceId: string, dispatch: ConsumerDispatch, signal: AbortSignal, guard?: () => void): Promise<{ status: number; data: unknown }>;
}

export function checkConsumerCapabilities(capabilities: readonly string[]): asserts capabilities is readonly ConsumerCapability[] {
  if (new Set(capabilities).size !== capabilities.length ||
    capabilities.some(capability => ![...CONSUMER_CAPABILITIES, ...CHAT_SETUP_CAPABILITIES].includes(capability as ConsumerCapability)) ||
    (capabilities.includes('architect-design-1') && !capabilities.includes('workspace-navigation-1')) ||
    (capabilities.includes('conversation-models-1') && !capabilities.includes('conversation-interactions-1')) ||
    (capabilities.includes('conversation-interactions-1') && !capabilities.includes('conversations-1')) ||
    ((capabilities.includes('conversation-history-1') || capabilities.includes('conversation-reflections-1')) && !capabilities.includes('conversations-1'))) {
    throw new PilotClientError('invalid_configuration');
  }
}

// Use the canonical opaque ID rules, including length bounds, even for events
// whose body intentionally carries no instance ID.
export function checkConsumerTarget(instanceId: string): void {
  if (!validateContentMessage({ negotiation_version: '1.0', type: 'negotiate', request_id: 'request:target-check',
    instance_id: instanceId, supported_versions: ['2.0'] })) throw new PilotClientError('invalid_configuration');
}

/** Only these routes can use the native consumer credentials port. */
export function consumerWire(instanceId: string, dispatch: ConsumerDispatch) {
  const request = dispatch.request;
  checkConsumerTarget(instanceId);
  if (!validateContentMessage(request) ||
    new TextEncoder().encode(JSON.stringify(request)).byteLength > 256 * 1024) {
    throw new PilotClientError('invalid_configuration');
  }
  const base = `/pilot/v2/instances/${encodeURIComponent(instanceId)}`;
  if (dispatch.kind === 'negotiate') {
    if (request.type !== 'negotiate' || request.instance_id !== instanceId || request.commands?.some(command => command !== 'conversation.send')) throw new PilotClientError('invalid_configuration');
    checkConsumerCapabilities(request.capabilities ?? []);
    return { method: 'POST', path: '/pilot/extensions/negotiate', body: request };
  }
  if (dispatch.kind === 'events') {
    if (request.type !== 'events.request') throw new PilotClientError('invalid_configuration');
    return { method: 'POST', path: `${base}/events`, body: request };
  }
  const setup = dispatch.kind === 'setup' || dispatch.kind === 'setup-poll';
  if (request.type !== 'request' || !(setup
    ? request.operation === 'conversation.create' || request.operation === 'conversation.interactions' ||
      request.operation === 'conversation.interact' && (request.body.action === 'select_model' || request.body.action === 'stop' || request.body.action === 'answer')
    : CONSUMER_READ_OPERATIONS.includes(request.operation as ConsumerOperation))) throw new PilotClientError('invalid_configuration');
  const body = request.body as { instance_id?: string; ref?: { instance_id: string } };
  if ((body.ref?.instance_id ?? body.instance_id) !== instanceId) throw new PilotClientError('invalid_configuration');
  if (dispatch.kind === 'poll' || dispatch.kind === 'setup-poll') return { method: 'GET', path: `${base}/requests/${encodeURIComponent(request.request_id)}`, body: undefined };
  if (dispatch.kind !== 'submit' && dispatch.kind !== 'setup') throw new PilotClientError('invalid_configuration');
  return { method: 'POST', path: `${base}/requests`, body: request };
}

/** Accepted is a transport phase, not a terminal response in validateExchange. */
export function validConsumerResponse(dispatch: ConsumerDispatch, status: number, data: unknown): boolean {
  if (!validateContentMessage(data)) return false;
  if (data.type === 'accepted') {
    return (dispatch.kind === 'submit' || dispatch.kind === 'poll' || dispatch.kind === 'setup' || dispatch.kind === 'setup-poll') && status === 202 &&
      data.request_id === dispatch.request.request_id && data.exchange_id === dispatch.request.request_id;
  }
  if (status === 202 || data.type !== 'error' && status !== 200) return false;
  if (dispatch.kind === 'negotiate' && data.type === 'negotiated') {
    try { checkConsumerCapabilities(data.capabilities ?? []); } catch { return false; }
    if (data.commands?.length && (data.selected_version !== '2.0' || !dispatch.request.commands?.includes('conversation.send'))) return false;
  }
  return validateContentResponse(dispatch.request, data);
}
export function selectedConsumerCapabilities(response: ContentNegotiated): ConsumerCapability[] {
  checkConsumerCapabilities(response.capabilities ?? []);
  return [...response.capabilities ?? []] as ConsumerCapability[];
}
