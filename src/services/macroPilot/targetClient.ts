import {
  validateContentMessage, validateContentResponse, validateContentPageContinuation,
  type ContentEventsPage, type ContentPage, type ContentRequest, type ContentResponse,
} from './contentProtocol';
import { PilotClientError } from './clientError';
import { admitReadAuthority, captureDeadline, CapabilityCompatibilityError, type AdmittedReadAuthority, type ConsumerSessionObservation, type ReadStart } from './readAuthority';
import { consumerAbortable } from './consumerPolicy';
import type { PilotInstanceAccess } from './nativeClient';
import { stableJson } from './protocol';
import {
  CHAT_SETUP_CAPABILITIES, CONSUMER_CAPABILITIES, CONSUMER_READ_OPERATIONS, checkConsumerCapabilities, checkConsumerTarget,
  consumerWire, selectedConsumerCapabilities, validConsumerResponse,
  type ConsumerCapability, type ConsumerIdentity, type ConsumerOperation,
  type ConsumerReadRequest, type ConsumerReadRequestFor, type ConsumerReadResponse, type ConsumerTransport,
  type ConsumerDispatch, type ChatSetupOperation,
} from './consumerTransport';

export interface ConsumerTargetScope extends ConsumerIdentity {
  instanceId: string;
  connectionId: string;
  generation: number;
  accessRevision?: number;
}
export interface ConsumerReadPage<O extends ConsumerOperation = ConsumerOperation> {
  scope: ConsumerTargetScope;
  request: ConsumerReadRequestFor<O>;
  response: ConsumerReadResponse<O>;
  captureDeadline?: number;
}
export interface ConsumerEventBatch {
  scope: ConsumerTargetScope;
  page: ContentEventsPage;
  /** Acknowledge only after applying this page. It contains no credentials. */
  receipt: object;
}
interface Slot { controller: AbortController }
const invalid = (): never => { throw new PilotClientError('invalid_response'); };
const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(new PilotClientError('context_changed')); };
  const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
});

/** One explicit target handle. No global registry, transcript cache or mutation. */
export class PilotTargetClient {
  private session?: ConsumerSessionObservation;
  private readonly identity: ConsumerIdentity;
  private readonly connectionId: string;
  private readonly offered: readonly ConsumerCapability[];
  private chatSelected = false;
  private selected: readonly ConsumerCapability[] | null = null;
  private generation = 0;
  private closed = false;
  private access: PilotInstanceAccess | undefined;
  private unsubscribe: () => void = () => undefined;
  private reading: Slot | null = null;
  private renewing: Slot | null = null;
  private grant?: AdmittedReadAuthority;
  private lastMonotonic = -Infinity;
  private readonly monotonic: () => number;
  private monitoring: Slot | null = null;
  private cursor: { stream: string; sequence: number } | null = null;
  // No page or event body is retained while waiting for application acknowledgement.
  private pending: { receipt: object; generation: number; stream: string; sequence: number } | null = null;

  constructor(private readonly transport: ConsumerTransport, readonly instanceId: string,
    options: { capabilities?: readonly ConsumerCapability[]; access?: PilotInstanceAccess; session?: ConsumerSessionObservation; monotonic?: () => number } = {}) {
    this.monotonic = options.monotonic ?? (() => performance.now());
    this.session = options.session ? Object.freeze({ ...options.session }) : undefined;
    checkConsumerTarget(instanceId);
    this.identity = Object.freeze({ ...transport.context() });
    this.connectionId = transport.id();
    checkConsumerCapabilities(options.capabilities ?? CONSUMER_CAPABILITIES);
    this.offered = Object.freeze([...(options.capabilities ?? CONSUMER_CAPABILITIES)].filter(value => value !== 'read-authority-1' || Boolean(transport.readAuthority?.suspensionBarrierVerified && this.session)));
    if (options.access) this.setAccess(options.access);
    this.unsubscribe = transport.subscribe(() => {
      try { this.check(); } catch { this.dispose(); }
    });
  }

  scope(): ConsumerTargetScope {
    return { ...this.identity, instanceId: this.instanceId, connectionId: this.connectionId, generation: this.generation,
      ...(this.access ? { accessRevision: this.access.revision } : {}) };
  }
  canSendChat(): boolean {
    return this.chatSelected && this.access?.state === 'granted' && this.access.permissions.includes('respond');
  }
  capabilities(): readonly ConsumerCapability[] { return [...this.selected ?? []]; }

  setSession(session: ConsumerSessionObservation | undefined): void {
    if (stableJson(session ?? null) !== stableJson(this.session ?? null)) this.reset();
    this.session = session ? Object.freeze({ ...session }) : undefined;
  }
  /** Observed directory access is a fence, never a replacement for relay checks. */
  setAccess(access: PilotInstanceAccess): void {
    if (this.closed) throw new PilotClientError('context_changed');
    if (access.ref.account_id !== this.identity.accountId || access.ref.session_id !== this.identity.sessionId ||
      access.ref.instance_id !== this.instanceId || !Number.isSafeInteger(access.revision) || access.revision < 0) {
      throw new PilotClientError('invalid_configuration');
    }
    if (this.access && (access.revision < this.access.revision || access.revision === this.access.revision && stableJson(access) !== stableJson(this.access))) throw new PilotClientError('stale_revision');
    if (!this.access || stableJson(this.access) !== stableJson(access)) this.reset();
    this.access = structuredClone(access);
  }

  reset(): void {
    this.generation++;
    this.grant = undefined;
    this.selected = null;
    this.chatSelected = false;
    this.renewing?.controller.abort(); this.renewing = null;
    this.reading?.controller.abort(); this.reading = null;
    this.monitoring?.controller.abort(); this.monitoring = null;
    this.cursor = null; this.pending = null;
  }
  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.reset(); this.access = undefined; this.unsubscribe();
  }

  private check(generation = this.generation, signal?: AbortSignal): void {
    if (this.closed || generation !== this.generation || signal?.aborted || this.transport.context().key !== this.identity.key || this.transport.context().credentialGeneration !== this.identity.credentialGeneration) {
      throw new PilotClientError('context_changed');
    }
  }
  private authority(): void {
    if (this.access && (this.access.state !== 'granted' || !this.access.permissions.includes('supervise'))) throw new PilotClientError('forbidden');
  }
  private async exclusive<T>(kind: 'reading' | 'monitoring' | 'renewing', signal: AbortSignal | undefined,
    work: (generation: number, signal: AbortSignal) => Promise<T>): Promise<T> {
    this.check(); this.authority();
    if (this[kind] || kind === 'monitoring' && this.pending) throw new PilotClientError('conflict');
    const slot = { controller: new AbortController() };
    const combined = AbortSignal.any([slot.controller.signal, ...(signal ? [signal] : [])]);
    const generation = this.generation;
    this[kind] = slot;
    try { return await work(generation, combined); }
    catch (error) {
      // An obsolete request must never reset its replacement or another target.
      if (generation === this.generation && !combined.aborted && error instanceof PilotClientError &&
        (['forbidden', 'unauthorized', 'session_revoked', 'extension_unavailable', 'invalid_response', 'context_changed'].includes(error.code) || error.code === 'unavailable' && !this.grant)) this.reset();
      throw error;
    } finally { if (this[kind] === slot) this[kind] = null; }
  }

  private async send(dispatch: ConsumerDispatch, generation: number, signal: AbortSignal, guard?: () => void) {
    this.check(generation, signal); this.authority();
    const sending = this.transport.send(this.identity, this.instanceId, dispatch, signal, guard);
    const response = await (dispatch.kind === 'negotiate' ? consumerAbortable(sending, signal) : sending);
    this.check(generation, signal); this.authority();
    if (!validConsumerResponse(dispatch, response.status, response.data)) return invalid();
    if (!validateContentMessage(response.data)) return invalid();
    if (response.data.type === 'error') {
      // Synthetic ports have the same closed errors as the native transport.
      const code = response.data.code;
      if (code === 'content_unavailable' && dispatch.request.type === 'request' &&
          dispatch.request.operation === 'conversation.reflections.read') throw new PilotClientError('snapshot_expired');
      throw new PilotClientError(code === 'unsupported_version' ? 'extension_unavailable' :
        code === 'instance_offline' || code === 'content_unavailable' ? 'unavailable' :
          ['unauthorized', 'session_revoked', 'forbidden', 'not_found', 'stale_revision', 'snapshot_expired', 'resource_limit', 'conflict', 'validation_failed', 'unavailable'].includes(code)
            ? code as ConstructorParameters<typeof PilotClientError>[0] : 'invalid_response', response.status, response.data.retryable);
    }
    return response.data;
  }

  private tick(): number {
    const now = this.monotonic();
    if (!Number.isFinite(now) || now < this.lastMonotonic) { this.reset(); throw new PilotClientError('context_changed'); }
    this.lastMonotonic = now; return now;
  }
  readAuthority(): AdmittedReadAuthority | undefined { this.check(); this.tick(); return this.grant ? structuredClone(this.grant) : undefined; }
  async negotiate(signal?: AbortSignal): Promise<readonly ConsumerCapability[]> {
    this.check(); this.authority();
    if (this.reading || this.renewing) throw new PilotClientError('conflict');
    this.reset();
    return this.selectAuthority(false, signal);
  }
  renew(signal?: AbortSignal): Promise<readonly ConsumerCapability[]> {
    if (!this.grant || !this.selected) return Promise.reject(new PilotClientError('extension_unavailable'));
    return this.selectAuthority(true, signal);
  }
  private selectAuthority(renewal: boolean, signal?: AbortSignal): Promise<readonly ConsumerCapability[]> {
    return this.exclusive(renewal ? 'renewing' : 'reading', signal, async (generation, signal) => {
      let offered = [...this.offered];
      let commands = renewal ? this.chatSelected : Boolean(this.transport.chatOutbox && this.access?.permissions.includes('respond'));
      if (renewal) {
        offered.push(...CHAT_SETUP_CAPABILITIES.filter(c => this.selected?.includes(c) && !offered.includes(c)));
      } else if (commands && offered.includes('conversations-1')) {
        offered.push('conversation-interactions-1');
        if (offered.includes('instance-models-1')) offered.push('conversation-models-1');
        offered = [...new Set(offered)];
      }
      for (;;) {
        const request = { negotiation_version: '1.0' as const, type: 'negotiate' as const,
          request_id: this.transport.id(), instance_id: this.instanceId, supported_versions: ['2.0'], capabilities: offered,
          ...(commands ? { commands: ['conversation.send' as const] } : {}) };
        const started = this.tick(); // Before the port and its credential wait, once per exact attempt.
        let response;
        try { response = await this.send({ kind: 'negotiate', request }, generation, signal); }
        catch (error) {
          if (renewal || !(error instanceof CapabilityCompatibilityError) || error.requestId !== request.request_id) throw error;
          if (offered.includes('architect-design-1')) {
            offered = offered.filter(value => value !== 'architect-design-1'); continue;
          }
          if (offered.includes('conversation-reflections-1')) {
            offered = offered.filter(c => c !== 'conversation-reflections-1'); continue;
          }
          if (offered.includes('conversation-interactions-1')) {
            offered = offered.filter(c => c !== 'conversation-interactions-1' && c !== 'conversation-models-1'); continue;
          }
          // An older relay may reject the commands field. Preserve existing read capabilities first.
          if (commands) { commands = false; continue; }
          if (offered.includes('workspace-navigation-1')) {
            offered = offered.filter(value => value !== 'workspace-navigation-1'); continue;
          }
          if (offered.includes('read-authority-1')) {
            offered = offered.filter(value => value !== 'read-authority-1'); continue;
          }
          throw error;
        }
        if (response.type !== 'negotiated') return invalid();
        if (response.selected_version !== '2.0') throw new PilotClientError('extension_unavailable');
        const selected = selectedConsumerCapabilities(response);
        if (renewal && stableJson([...selected].sort()) !== stableJson([...(this.selected ?? [])].sort())) throw new PilotClientError('context_changed');
        if (selected.includes('read-authority-1')) {
          if (!this.session || !offered.includes('read-authority-1') || !response.read_authority) return invalid();
          this.grant = admitReadAuthority(response.read_authority, this.identity, this.session, this.instanceId, this.access?.revision,
            started, this.tick(), renewal ? this.grant : undefined);
        } else {
          if (renewal) { this.reset(); throw new PilotClientError('context_changed'); }
          this.grant = undefined;
        }
        this.chatSelected = commands && Boolean(response.commands?.includes('conversation.send'));
        this.selected = selected; return this.capabilities();
      }
    });
  }

  private async exchange(initial: { kind: 'submit'; request: ConsumerReadRequest } | { kind: 'setup'; request: ContentRequest<ChatSetupOperation> },
    generation: number, outerSignal: AbortSignal, guard?: () => void) {
    const { request } = initial;
    const dispatch = (poll: boolean) => {
      guard?.();
      return this.send(initial.kind === 'setup'
        ? { kind: poll ? 'setup-poll' : 'setup', request: initial.request }
        : { kind: poll ? 'poll' : 'submit', request: initial.request }, generation, signal, guard);
    };
    const lifetime = 60_000;
    const deadline = this.transport.now() + lifetime;
    const signal = AbortSignal.any([outerSignal, AbortSignal.timeout(lifetime)]);
    let response = await dispatch(false);
    let expiry: number | undefined;
    let polls = 0;
    while (response.type === 'accepted') {
      const expires = Date.parse(response.expires_at);
      // The relay starts its lease on admission, after the outbound trip.
      // Validate the remaining lease at receipt without moving our own deadline.
      const received = this.transport.now();
      if (expires <= received || expires > received + lifetime || expiry !== undefined && expires !== expiry) return invalid();
      if (received >= deadline) throw new PilotClientError('snapshot_expired');
      expiry = expires;
      await pause(polls++ === 0 ? 100 : 500, signal);
      this.check(generation, signal);
      if (this.transport.now() >= Math.min(expiry, deadline)) throw new PilotClientError('snapshot_expired');
      response = await dispatch(true);
    }
    if (this.transport.now() >= Math.min(expiry ?? deadline, deadline)) throw new PilotClientError('snapshot_expired');
    if (response.type !== 'response' || !validateContentResponse(request, response)) return invalid();
    return response;
  }

  /** Explicit writes never enter the coalescing or automatic retry loop for reads. */
  async setupChat<O extends ChatSetupOperation>(operation: O, body: ContentRequest<O>['body'],
    signal: AbortSignal, guard: () => void): Promise<ContentResponse<O>['result']> {
    const generation = this.generation;
    const check = () => {
      this.check(generation, signal);
      this.authority();
      const needsModels = operation === 'conversation.create' || 'action' in body && body.action === 'select_model';
      if (!this.canSendChat() || !this.selected?.includes('conversation-interactions-1') ||
          needsModels && !this.selected.includes('conversation-models-1')) throw new PilotClientError('forbidden');
      guard();
    };
    check();
    const request = structuredClone({ contract_version: '2.0', type: 'request', request_id: this.transport.id(),
      account_id: this.identity.accountId, operation, body }) as ContentRequest<ChatSetupOperation>;
    consumerWire(this.instanceId, { kind: 'setup', request });
    const response = await this.exchange({ kind: 'setup', request }, generation, signal, check);
    check();
    if (response.operation !== operation) return invalid();
    return response.result as ContentResponse<O>['result'];
  }

  read<O extends ConsumerOperation>(operation: O, body: ContentRequest<O>['body'],
    options: { signal?: AbortSignal; previous?: ConsumerReadPage<O>; seenIdentities?: ReadonlySet<string>; started?: ReadStart } = {}): Promise<ConsumerReadPage<O>> {
    return this.exclusive('reading', options.signal, async (generation, outerSignal) => {
      const entered = this.tick();
      const started = options.started ?? { monotonic: entered, wall: this.transport.now() };
      if (!Number.isFinite(started.monotonic) || !Number.isFinite(started.wall) || started.monotonic > entered) throw new PilotClientError('invalid_configuration');
      const authority = this.grant ? structuredClone(this.grant) : undefined;
      if (!this.selected) throw new PilotClientError('extension_unavailable');
      if (!CONSUMER_READ_OPERATIONS.includes(operation)) throw new PilotClientError('invalid_configuration');
      // Request fields contain identifiers only; no returned transcript is retained here.
      const request = structuredClone({ contract_version: '2.0', type: 'request', request_id: this.transport.id(),
        account_id: this.identity.accountId, operation, body }) as ConsumerReadRequest;
      if (!validateContentMessage(request)) throw new PilotClientError('invalid_configuration');
      const input = request.body as { consistency?: string; continuation?: { snapshot_id: string; cursor: string }; direction?: string };
      if (request.operation === 'workspace.list' && request.body.architect_entry_id && !this.selected.includes('architect-design-1')) throw new PilotClientError('extension_unavailable');
      if (operation === 'workspace.list' && !this.selected.includes('workspace-navigation-1')) throw new PilotClientError('extension_unavailable');
      if (operation === 'conversation.reflections.read' && !this.selected.includes('conversation-reflections-1')) throw new PilotClientError('extension_unavailable');
      if (operation === 'instance.models' && !this.selected.includes('instance-models-1')) throw new PilotClientError('extension_unavailable');
      if (['conversations.catalog', 'conversation.window'].includes(operation) && !this.selected.includes('conversations-1') ||
        input.direction === 'backward' && !this.selected.includes('conversation-history-1') ||
        input.consistency && !this.selected.includes('network-reliability-1')) throw new PilotClientError('extension_unavailable');
      if (input.continuation) {
        const previous = options.previous;
        if (!previous || stableJson(previous.scope) !== stableJson(this.scope())) throw new PilotClientError('context_changed');
        const withoutCursor = (value: object) => Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'continuation'));
        if (previous.request.operation !== operation || stableJson(withoutCursor(previous.request.body)) !== stableJson(withoutCursor(request.body))) throw new PilotClientError('invalid_configuration');
        if (!options.seenIdentities) throw new PilotClientError('invalid_configuration');
        const before = (previous.response as ConsumerReadResponse).result as { page?: ContentPage };
        if (!before.page || options.previous!.captureDeadline !== undefined && this.tick() >= options.previous!.captureDeadline! || Date.parse(before.page.expires_at) <= this.transport.now() ||
          input.continuation.snapshot_id !== before.page.snapshot_id || input.continuation.cursor !== before.page.next_cursor) throw new PilotClientError('snapshot_expired');
      }
      const response = await this.exchange({ kind: 'submit', request }, generation, outerSignal);
      const result = response.result as { page?: ContentPage; observed_at?: string; expires_at?: string };
      if (operation === 'instance.models' && (Date.parse(result.expires_at!) <= this.transport.now() || Date.parse(result.observed_at!) > this.transport.now())) throw new PilotClientError('snapshot_expired');
      if (result.page && Date.parse(result.page.expires_at) <= this.transport.now()) throw new PilotClientError('snapshot_expired');
      if (input.continuation && !validateContentPageContinuation(options.previous!.response, response,
        { request, seenIdentities: options.seenIdentities })) return invalid();
      this.check(generation, outerSignal);
      const capture = result.page ? captureDeadline(result.page, started, authority, options.previous?.captureDeadline) : undefined;
      if (capture !== undefined && this.tick() >= capture) throw new PilotClientError('snapshot_expired');
      return { scope: this.scope(), request, response, ...(capture !== undefined ? { captureDeadline: capture } : {}) } as ConsumerReadPage<O>;
    });
  }

  events(signal?: AbortSignal): Promise<ConsumerEventBatch> {
    return this.exclusive('monitoring', signal, async (generation, signal) => {
      if (!this.selected) throw new PilotClientError('extension_unavailable');
      const request = { contract_version: '2.0' as const, type: 'events.request' as const,
        request_id: this.transport.id(), account_id: this.identity.accountId,
        stream_id: this.cursor?.stream ?? null, after_sequence: this.cursor?.sequence ?? 0 };
      const response = await this.send({ kind: 'events', request }, generation, signal);
      if (response.type !== 'events.page' || request.stream_id === null && !response.reset) return invalid();
      for (const event of response.events) {
        const scope = event.change.scope;
        if ('instance_id' in scope ? scope.instance_id !== this.instanceId : scope.account_id !== this.identity.accountId) return invalid();
        if (event.change.kind === 'conversation.resource_changed' && !this.selected!.includes('network-reliability-1')) return invalid();
      }
      if (response.reset) {
        // A reset retires reads/captures of this target, not the other targets.
        this.generation++; this.reading?.controller.abort(); this.reading = null;
        this.cursor = null; this.pending = null;
      }
      const receipt = Object.freeze({});
      this.pending = { receipt, generation: this.generation, stream: response.stream_id, sequence: response.next_sequence };
      return { scope: this.scope(), page: response, receipt };
    });
  }

  acknowledgeEvents(batch: ConsumerEventBatch): void {
    this.check(); this.authority();
    if (!this.pending || this.pending.receipt !== batch.receipt || this.pending.generation !== this.generation) throw new PilotClientError('context_changed');
    this.cursor = { stream: this.pending.stream, sequence: this.pending.sequence };
    this.pending = null;
  }
}
