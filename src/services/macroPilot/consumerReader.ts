import type { ApprovalControl } from './remoteApprovals';
import { watchLiveReflection } from './liveReflection';
import { chatOptions, type NewRemoteChat } from './newRemoteChat';
import type { ChatTarget, QuestionControl, RemoteChatOutbox } from './remoteChat';
import type { WorkspaceMode } from './workspaceNavigation';
import type { ConsumerConnections, ConsumerLease, SharedConsumerReadPage } from './consumerConnections';
import type { ConsumerDirectorySnapshot } from './consumerDirectory';
import type { ConsumerIdentity } from './consumerTransport';
import type { ContentArchitectDesign, ContentConversationCard, ContentConversationRef, ContentWorkspaceEntry } from './contentProtocol';
import { PilotClientError, type PilotClientErrorCode } from './clientError';
import { consumerTimer } from './consumerPolicy';
import { stableJson } from './protocol';

export const READER_PAGE_LIMIT = 10;
export const READER_ID_LIMIT = 500;
export interface ConsumerReaderPorts {
  outbox?: RemoteChatOutbox;
  createOwner(): ConsumerConnections;
  context(): ConsumerIdentity;
  subscribe(listener: () => void): () => void;
  localInstanceId?: string;
  monotonicNow?(): number;
  timer?(callback: () => void, ms: number): () => void;
}
export type ReaderMode = 'Chat' | WorkspaceMode;
type Operation = 'workspace.list' | 'conversations.catalog' | 'conversation.window';
type Page = SharedConsumerReadPage<Operation>;
export interface ReaderRow { page: Page | null; busy: boolean; error: PilotClientErrorCode | null; limited: boolean }
export type ChatInteraction = { kind: 'approval'; approval: ApprovalControl } | { kind: 'stop'; stop(): Promise<void> } | { kind: 'answer'; question: QuestionControl };
export interface ReaderReply {
  interactionRevision?: number;
  approvalRevision?: number;
  approvalCapture?: number;
  ref: ChatTarget;
  revision: number;
  blocked?: 'generating' | 'tool_approval' | 'user_request';
}
export interface ReaderPanel {
  outgoing?: { text: string; previousTotal: number };
  reply?: ReaderReply;
  canCreate?: boolean;
  key: string; instanceId: string; label: string; phase: string; error: PilotClientErrorCode | null;
  passive?: boolean;
  /** Keep local actions hidden while a remote selection is temporarily redacted. */
  viewing: boolean;
  entry?: ContentWorkspaceEntry;
  design?: ContentArchitectDesign;
  archived: boolean; history: boolean; retryable: boolean; selected: { ref: ContentConversationRef; title: string } | null;
  catalog: ReaderRow; detail: ReaderRow; freshAnchor: boolean;
}
export interface ReaderChoice { id: string; label: string; available: boolean; local: boolean; respond: boolean; approvalRevision?: number }
export interface ReaderSnapshot {
  drafting?: string;
  phase: 'loading' | 'ready' | 'locked' | 'error' | 'ended'; error: PilotClientErrorCode | null;
  choices: readonly ReaderChoice[]; panels: readonly ReaderPanel[];
}
interface Channel {
  lease?: ConsumerLease; page: Page | null; busy: boolean; error: PilotClientErrorCode | null;
  ids: Set<string>; pages: number; seq: number; abort?: AbortController; timer?: () => void;
  anchor?: string;
}
interface Panel {
  outgoing?: ReaderPanel['outgoing'] & { ref: ChatTarget };
  visible: boolean;
  entryId?: string;
  key: string; id: string; label: string; archived: boolean; phase: string; error: PilotClientErrorCode | null;
  selected: ReaderPanel['selected']; history: boolean; catalog: Channel; detail: Channel; freshAnchor: boolean;
}
const channel = (): Channel => ({ page: null, busy: false, error: null, ids: new Set(), pages: 0, seq: 0 });
const code = (e: unknown): PilotClientErrorCode => e instanceof PilotClientError ? e.code : 'unavailable';

/** Workspace-owned protected pages. Authority stays with the shared connection owner. */
export class ConsumerReader {
  private owner?: ConsumerConnections;
  private identity?: ConsumerIdentity;
  private unsubscribe?: () => void;
  private proofTimer?: () => void;
  private generation = 0;
  private available = true;
  private online = true;
  private readonly now: () => number;
  private readonly timer: typeof consumerTimer;
  private started = false;
  private closed = false;
  private readonly panels = new Map<string, Panel>();
  private readonly listeners = new Set<() => void>();
  private snapshot: ReaderSnapshot = { phase: 'loading', error: null, choices: [], panels: [] };
  constructor(private readonly ports: ConsumerReaderPorts, readonly mode: ReaderMode = 'Chat') { this.now = ports.monotonicNow ?? (() => performance.now()); this.timer = ports.timer ?? consumerTimer; }
  private drafting?: string;
  get outbox() { return this.ports.outbox; }
  private canCreate(p: Panel): boolean {
    if (!this.outbox || this.mode !== 'Chat' || !this.canAct(p) || p.error ||
        !this.snapshot.choices.some(c => c.id === p.id && c.available && c.respond && !c.local)) return false;
    const state = p.catalog.lease?.state();
    return Boolean(state?.canSendChat && state.capabilities.includes('instance-models-1') &&
      state.capabilities.includes('conversation-models-1'));
  }

  async newChatOptions(key: string, signal: AbortSignal) {
    const p = this.panels.get(key);
    if (!p || !this.owner || !this.canCreate(p)) throw new PilotClientError('unavailable');
    const lease = this.owner.acquire(p.id);
    try {
      const options = await chatOptions(lease, p.id, signal);
      if (this.panels.get(key) !== p || !this.canCreate(p)) throw new PilotClientError('context_changed');
      return options;
    } finally { lease.release(); }
  }

  async createChat(key: string, draft: NewRemoteChat, text: string, signal: AbortSignal): Promise<void> {
    const p = this.panels.get(key);
    const outbox = this.outbox;
    if (!p?.catalog.lease || !outbox || !outbox.validFirstMessage(p.id, text)) throw new PilotClientError('validation_failed');
    const lease = p.catalog.lease;
    const scope = stableJson(lease.state().scope);
    const guard = () => {
      if (signal.aborted || this.closed || this.drafting !== key || this.panels.get(key) !== p || p.archived || p.selected ||
          this.snapshot.phase !== 'ready' || p.catalog.lease !== lease || scope !== stableJson(lease.state().scope) ||
          p.id !== draft.instanceId || !this.canCreate(p)) throw new PilotClientError('context_changed');
    };
    const ref = await draft.prepare(lease, signal, guard);
    guard();
    // Pinned conversations may push the new card beyond the first page.
    for (let i = 0; i < READER_PAGE_LIMIT; i++) {
      await this.load(p, 'catalog', i === 0 ? 'refresh' : 'next');
      guard();
      const page = p.catalog.page;
      if (page?.response.operation !== 'conversations.catalog' || !this.valid(p.catalog, page)) break;
      const card = page.response.result.items.find(item => stableJson(item.ref) === stableJson(ref));
      if (card) {
        if ((card.project?.project_id ?? '') !== draft.projectId || outbox.get(ref).text) throw new PilotClientError('conflict');
        outbox.newDrafts.delete(key);
        this.drafting = undefined;
        outbox.edit(ref, text);
        this.clear(p.detail, true);
        p.selected = { ref, title: card.title };
        p.freshAnchor = false;
        p.detail.lease = this.owner!.acquire(p.id, () => this.sync(p));
        const preview = p.outgoing = { ref, text, previousTotal: 0 };
        try {
          await this.load(p, 'detail');
          const reply = this.replyFor(p);
          if (p.outgoing === preview && reply && !reply.blocked && stableJson(reply.ref) === stableJson(ref) &&
              p.detail.page?.response.result.page.total === 0 && outbox.get(ref).text === text) {
            await this.sendMessage(key, reply);
          }
        } finally {
          if (p.outgoing === preview) { p.outgoing = undefined; this.publish(); }
        }
        return;
      }
      if (!page.response.result.page.next_cursor) break;
    }
    throw new PilotClientError('stale_revision');
  }

  private replyFor(p: Panel): ReaderReply | undefined {
    if (!this.outbox || this.mode === 'Operate' || p.archived || p.selected?.ref.kind !== 'conversation' ||
        !this.canAct(p) || p.error || p.catalog.error || p.detail.error || p.catalog.busy || p.detail.busy) return;
    const catalog = p.catalog.page, detail = p.detail.page;
    if (!catalog || detail?.response.operation !== 'conversation.window' ||
        !this.valid(p.catalog, catalog) || !this.valid(p.detail, detail)) return;
    const choice = this.snapshot.choices.find(c => c.id === p.id && c.available && !c.local);
    if (!choice) return;
    const { ref } = p.selected;
    const { response } = catalog;
    let card: Pick<ContentConversationCard, 'revision' | 'attention'> | undefined;
    if (response.operation === 'conversations.catalog' && this.mode === 'Chat') {
      card = response.result.items.find(item => item.mode === 'Chat' && !item.archived && stableJson(item.ref) === stableJson(ref));
    } else if (response.operation === 'workspace.list' && this.mode === 'Architect' &&
        p.catalog.lease?.state().capabilities.includes('architect-design-1')) {
      const design = response.result.architect;
      const entry = response.result.items.find(item => item.entry_id === p.entryId);
      if (entry?.mode === 'Architect' && !entry.archived && entry.conversation_id === ref.conversation_id &&
          design?.entry_id === entry.entry_id && design.conversation?.id === ref.conversation_id) card = design.conversation;
    }
    if (!card || ref.instance_id !== p.id ||
        detail.request.operation !== 'conversation.window' || stableJson(detail.request.body.ref) !== stableJson(ref)) return;
    const { page, items } = detail.response.result;
    if (page.offset + items.length !== page.total) return;
    const blocked = card.attention === 'generating' || card.attention === 'user_request' || card.attention === 'tool_approval'
      ? card.attention : items.at(-1)?.content_state === 'pending' ? 'generating' : undefined;
    const reply: ReaderReply = { ref: { ...ref }, revision: card.revision, blocked };
    if (blocked === 'tool_approval' && choice.approvalRevision !== undefined) {
      return { ...reply, approvalRevision: choice.approvalRevision, approvalCapture: p.detail.seq };
    }
    if (!choice.respond || !p.catalog.lease?.state().canSendChat) return;
    const state = p.detail.lease?.state();
    if ((blocked === 'generating' || blocked === 'user_request') && state?.capabilities.includes('conversation-interactions-1')) {
      reply.interactionRevision = state.resources[detail.resourceKey]?.interactionRevision ?? 0;
    }
    return reply;
  }

  watchReflection(key: string, page: Page, update: (text: string) => void): () => void {
    const panel = this.panels.get(key), lease = panel?.detail.lease;
    if (this.mode === 'Operate' || !panel || !lease || page.response.operation !== 'conversation.window' ||
        page.request.operation !== 'conversation.window' || !lease.state().capabilities.includes('conversation-reflections-1')) return () => {};
    const { items, page: meta } = page.response.result;
    const message = items.at(-1);
    if (message?.content_state !== 'pending' || meta.offset + items.length !== meta.total) return () => {};
    const current = () => !this.closed && this.panels.get(key) === panel && panel.detail.lease === lease &&
      panel.detail.page === page && !panel.detail.busy && this.snapshot.phase === 'ready' && this.canAct(panel) &&
      this.valid(panel.detail, page);
    return watchLiveReflection(lease, page.request.body.ref, message.message_id, current, update, this.now, this.timer);
  }

  // Bind actions to what was displayed. Never resolve a newer request on click.
  watchInteraction(key: string, reply: ReaderReply, update: (control?: ChatInteraction) => void): () => void {
    const panel = this.panels.get(key), lease = panel?.detail.lease, outbox = this.outbox;
    const revision = reply.interactionRevision;
    if (!panel || !lease || !outbox || (revision === undefined && reply.approvalRevision === undefined)) return () => {};
    const controller = new AbortController();
    const { signal } = controller;
    const current = () => !signal.aborted && !this.closed && this.panels.get(key) === panel &&
      panel.detail.lease === lease && this.snapshot.phase === 'ready' &&
      stableJson(this.replyFor(panel)) === stableJson(reply);
    const guard = () => { if (!current()) throw new PilotClientError('context_changed'); };
    let cancelTimer: (() => void) | undefined;
    const capture = async () => {
      let used = false;
      const run = async (send: () => Promise<unknown>) => {
        if (used || !current()) return false;
        used = true;
        try {
          await send();
          return true;
        } catch (error) {
          if (current()) {
            if (reply.approvalRevision !== undefined && error instanceof PilotClientError && error.code === 'validation_failed') used = false;
            throw error;
          }
          return false;
        } finally {
          // A lost receipt may still mean the action was applied. Only repeat reads.
          if (used && current()) {
            cancelTimer?.();
            await Promise.all([this.load(panel, 'detail', 'refresh'), this.load(panel, 'catalog', 'refresh')]);
          }
        }
      };
      const renew = (expires: number) => {
        cancelTimer = this.timer(() => {
          if (used || !current()) return;
          used = true;
          update();
          void capture();
        }, expires - Date.now());
      };
      try {
        if (reply.approvalRevision !== undefined) {
          const approval = await outbox.pendingApproval(reply.ref, signal, guard);
          guard();
          if (!approval) return;
          update({ kind: 'approval', approval: { ...approval, resolve: async (decision, reason) => {
            await run(() => approval.resolve(decision, reason));
          } } });
          renew(approval.expires);
          return;
        }
        if (revision === undefined) return;
        const state = await lease.setupChat('conversation.interactions', { ref: reply.ref }, signal, guard);
        guard();
        const expires = Date.parse(state.expires_at);
        if (state.revision < revision || expires <= Date.now()) return;
        const apply = (action: { action: 'stop'; generation_id: string } |
          { action: 'answer'; assistant_message_id: string; answers: { step_id: string; answer: string }[] }) =>
          run(() => lease.setupChat('conversation.interact', { ref: reply.ref, ...action,
            expected_revision: state.revision, snapshot_id: state.snapshot_id, idempotency_key: crypto.randomUUID() }, signal, () => {
            guard();
            if (Date.now() >= expires) throw new PilotClientError('snapshot_expired');
          }));
        const { generation_id, question } = state;
        if (reply.blocked === 'generating' && generation_id && state.actions.includes('stop')) {
          update({ kind: 'stop', stop: async () => { await apply({ action: 'stop', generation_id }); } });
        } else if (reply.blocked === 'user_request' && question && state.actions.includes('answer') &&
            question.steps.every(step => step.free_text_allowed || step.choices.length)) {
          update({ kind: 'answer', question: outbox.question(reply.ref, state.revision, question,
            answers => apply({ action: 'answer', assistant_message_id: question.assistant_message_id, answers })) });
        } else return;
        renew(expires);
      } catch {
        // The transcript remains available when the optional control is unavailable.
        if (current()) update();
      }
    };
    void capture();
    return () => { cancelTimer?.(); controller.abort(); };
  }

  async sendMessage(key: string, reply: ReaderReply): Promise<void> {
    const panel = this.panels.get(key);
    if (!panel || !this.outbox || reply.blocked) return;
    const guard = () => {
      if (this.closed || this.panels.get(key) !== panel || this.snapshot.phase !== 'ready' ||
          stableJson(this.replyFor(panel)) !== stableJson(reply)) throw new PilotClientError('stale_revision');
    };
    const draft = this.outbox.get(reply.ref);
    if (draft.status === 'pending' || !draft.text.trim() || stableJson(this.replyFor(panel)) !== stableJson(reply)) return;
    const outgoing = panel.outgoing = { ref: reply.ref, text: draft.text,
      previousTotal: panel.detail.page!.response.result.page.total };
    this.publish();
    try {
      const outcome = await this.outbox.send(reply.ref, reply.revision, guard);
      if (panel.outgoing !== outgoing || this.panels.get(key) !== panel) return;
      if (outcome === 'accepted') {
        await Promise.all([this.load(panel, 'detail', 'refresh'), this.load(panel, 'catalog', 'refresh')]);
      } else if (outcome === 'stale') this.refreshChat(key);
    } finally {
      if (panel.outgoing === outgoing) { panel.outgoing = undefined; this.publish(); }
    }
  }

  refreshChat(key: string): void {
    const panel = this.panels.get(key);
    if (this.mode === 'Operate' || !panel?.selected || !this.canAct(panel)) return;
    this.restart(key, 'detail');
    this.restart(key, 'catalog');
  }
  getSnapshot = (): ReaderSnapshot => {
    // Recheck at restitution as well as on the timer. Never return an expired projection.
    let expired = false;
    for (const p of this.panels.values()) for (const row of [p.catalog, p.detail]) {
      if (row.page && (Date.parse(row.page.response.result.page.expires_at) <= Date.now() || row.page.captureDeadline !== undefined && this.now() >= row.page.captureDeadline)) {
        this.clear(row); row.error = 'snapshot_expired'; expired = true;
      }
    }
    if (expired) this.publish(this.snapshot.phase, this.snapshot.error, false);
    if (this.snapshot.panels.some(p => [p.catalog.page, p.detail.page].some(page => page && !this.valid(this.panels.get(p.key)![page.request.operation === 'conversation.window' ? 'detail' : 'catalog'], page)))) this.publish(this.snapshot.phase, this.snapshot.error, false);
    return this.snapshot;
  };
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private publish(phase = this.snapshot.phase, error = this.snapshot.error, notify = true): void {
    if (this.closed) return;
    const row = (value: Channel, visible: boolean): ReaderRow => ({ page: visible && value.page && this.valid(value, value.page) ? value.page : null, busy: value.busy, error: value.error, limited: value.pages >= READER_PAGE_LIMIT || value.ids.size >= READER_ID_LIMIT });
    const choices = this.online && [...this.panels.values()].every(p => p.phase !== 'offline') ? this.snapshot.choices : [];
    this.snapshot = { phase, error, choices, drafting: phase === 'ready' ? this.drafting : undefined, panels: [...this.panels.values()].map(p => {
      const catalog = row(p.catalog, p.visible), detail = row(p.detail, p.visible);
      const passive = !this.online || p.phase === 'offline';
      const locked = Boolean(p.catalog.page && !catalog.page || p.detail.page && !detail.page);
      const outgoing = p.outgoing;
      return { outgoing: outgoing && phase === 'ready' && !passive && !locked && this.canAct(p) &&
          p.catalog.lease?.state().canSendChat && stableJson(outgoing.ref) === stableJson(p.selected?.ref)
          ? { text: outgoing.text, previousTotal: outgoing.previousTotal } : undefined,
        canCreate: phase === 'ready' && !passive && !locked && this.canCreate(p),
        reply: phase === 'ready' && !passive && !locked ? this.replyFor(p) : undefined,
        key: p.key, instanceId: p.id, label: passive || locked ? '' : p.label,
        phase: !p.visible ? 'revalidating' : locked ? 'authority_expired' : p.phase, error: p.error, archived: p.archived,
        history: p.history, passive, retryable: Boolean(p.catalog.lease) && this.online && phase === 'ready',
        viewing: Boolean(p.selected || p.entryId),
        design: !locked && !passive && catalog.page?.response.operation === 'workspace.list' &&
          catalog.page.response.result.architect?.entry_id === p.entryId ? catalog.page.response.result.architect : undefined,
        entry: catalog.page?.response.operation === 'workspace.list'
          ? catalog.page.response.result.items.find(item => item.entry_id === p.entryId) : undefined,
        selected: p.selected && (detail.page || catalog.page) ? { ...p.selected, title: catalog.page ? p.selected.title : '' } : null,
        catalog, detail, freshAnchor: p.freshAnchor };
    }) };
    if (notify) for (const listener of [...this.listeners]) listener();
  }
  setTransportOnline(online: boolean): void {
    if (this.closed || this.online === online) return;
    this.online = online;
    if (!online) {
      const retained = [...this.panels.values()].some(p => p.catalog.lease?.state().authority);
      if (!retained) { this.retire('locked', 'offline'); return; }
      this.owner?.setTransportOnline(false); this.publish();
    } else if (this.owner) { this.owner.setTransportOnline(true); this.publish('ready', null); }
    else if (this.available) void this.refresh();
  }

  start(available = true): void {
    if (this.started || this.closed) return;
    this.started = true; this.available = available;
    try {
      this.identity = this.ports.context();
      this.unsubscribe = this.ports.subscribe(() => {
        try { const current = this.ports.context(); if (current.key !== this.identity?.key || current.credentialGeneration !== this.identity?.credentialGeneration) this.dispose(); }
        catch { this.dispose(); }
      });
      if (available && this.online) void this.refresh(); else this.publish('locked', 'offline');
    } catch { this.dispose(); }
  }
  setAvailable(available: boolean): void {
    if (this.closed || this.available === available) return;
    this.available = available;
    if (!available) this.retire('locked', 'offline');
    else if (this.online) void this.refresh();
  }
  private current(owner: ConsumerConnections | undefined, generation: number): boolean {
    if (this.closed || !this.available || this.owner !== owner || generation !== this.generation) return false;
    try { const current = this.ports.context(); if (current.key === this.identity?.key && current.credentialGeneration === this.identity?.credentialGeneration) return true; } catch { /* Retire below. */ }
    this.dispose(); return false;
  }
  private clear(row: Channel, release = false): void {
    row.seq++; row.page = null; row.abort?.abort(); row.abort = undefined; row.timer?.(); row.timer = undefined;
    for (const p of this.panels.values()) if (p.catalog === row && p.selected) p.selected = { ...p.selected, title: '' };
    row.page = null; row.busy = false; row.error = null; row.ids.clear(); row.pages = 0; row.anchor = undefined;
    if (release) {
      for (const p of this.panels.values()) if (p.detail === row) p.outgoing = undefined;
      row.lease?.release(); row.lease = undefined;
    }
  }
  private retire(phase: 'locked' | 'error', error: PilotClientErrorCode): void {
    this.drafting = undefined;
    this.generation++; this.proofTimer?.(); this.proofTimer = undefined;
    for (const p of this.panels.values()) { this.clear(p.catalog, true); this.clear(p.detail, true); p.selected = null; p.entryId = undefined; p.label = ''; p.phase = phase; p.error = error; }
    this.owner?.dispose(); this.owner = undefined;
    this.snapshot = { ...this.snapshot, choices: [] }; this.publish(phase, error);
  }
  async refresh(): Promise<void> {
    if (this.closed || !this.available || !this.online) return;
    const generation = ++this.generation;
    this.proofTimer?.();
    for (const p of this.panels.values()) { this.clear(p.catalog, true); this.clear(p.detail, true); p.selected = null; p.entryId = undefined; p.label = ''; p.freshAnchor = false; p.phase = 'revalidating'; p.error = null; }
    this.snapshot = { ...this.snapshot, choices: [] }; this.publish('loading', null);
    try {
      const owner = this.owner ??= this.ports.createOwner();
      this.proofTimer = this.timer(() => { if (this.current(owner, generation)) this.retire('error', 'unavailable'); }, 30_000);
      const directory = await owner.refreshDirectory();
      if (!this.current(owner, generation)) return;
      this.updateChoices(directory);
      for (const p of this.panels.values()) if (p.visible) this.attach(p);
      this.publish('ready', null);
    } catch (error) {
      if (this.current(this.owner, generation)) { for (const p of this.panels.values()) { p.phase = 'error'; p.error = code(error); } this.publish('error', code(error)); }
    } finally { if (generation === this.generation) { this.proofTimer?.(); this.proofTimer = undefined; } }
  }
  open(id: string, visible = true, archived = false): void {
    if (this.snapshot.phase !== 'ready' || !this.owner) return;
    if ([...this.panels.values()].some(p => p.id === id)) return;
    if (this.panels.size >= 2) throw new PilotClientError('resource_limit');
    const choice = this.snapshot.choices.find(item => item.id === id);
    if (!choice?.available || choice.local) throw new PilotClientError('forbidden');
    const key = stableJson([this.identity, id]);
    const p: Panel = { visible, key, id, label: choice.label, archived, phase: 'connecting', error: null, selected: null, history: false, catalog: channel(), detail: channel(), freshAnchor: false };
    this.panels.set(key, p); if (visible) this.attach(p); this.publish();
  }
  setPanelVisible(key: string, visible: boolean): void {
    const p = this.panels.get(key); if (!p) return;
    p.visible = visible;
    if (visible && !p.catalog.lease && this.owner && this.available && this.online && this.snapshot.phase === 'ready') this.attach(p);
    p.catalog.lease?.setVisible(visible); p.detail.lease?.setVisible(visible); this.publish();
  }
  close(key: string): void {
    const p = this.panels.get(key); if (!p) return;
    if (this.drafting === key) this.drafting = undefined;
    this.panels.delete(key); this.clear(p.catalog, true); this.clear(p.detail, true); this.publish();
  }
  private updateChoices(directory: ConsumerDirectorySnapshot | null): void {
    this.snapshot = { ...this.snapshot, choices: directory?.instances.map(instance => {
      const access = directory.accesses.find(item => item.ref.instance_id === instance.ref.instance_id);
      return { id: instance.ref.instance_id, label: instance.label, local: instance.ref.instance_id === this.ports.localInstanceId,
        respond: access?.permissions.includes('respond') ?? false,
        approvalRevision: access?.permissions.includes('approve_tools') ? access.revision : undefined,
        available: instance.connection_state === 'reachable' && access?.state === 'granted' && access.permissions.includes('supervise') };
    }) ?? [] };
  }
  private attach(p: Panel): void {
    const choice = this.snapshot.choices.find(item => item.id === p.id);
    p.label = choice?.label ?? '';
    try {
      if (!choice?.available || choice.local) throw new PilotClientError('forbidden');
      p.catalog.lease = this.owner!.acquire(p.id, () => this.sync(p));
      p.phase = 'connecting'; p.error = null;
      this.sync(p);
    } catch (error) { p.phase = 'error'; p.error = code(error); }
  }
  private captureValid(row: Channel, page: Page): boolean {
    if (!row.lease || Date.parse(page.response.result.page.expires_at) <= Date.now() || page.captureDeadline !== undefined && this.now() >= page.captureDeadline) return false;
    try {
      const state = row.lease.state();
      return ['ready', 'offline'].includes(state.phase) && stableJson(state.scope) === stableJson(page.scope) &&
        (state.resources[page.resourceKey]?.version ?? state.catalogVersion) === page.ownerVersion && !state.resources[page.resourceKey]?.removed;
    } catch { return false; }
  }
  private valid(row: Channel, page: Page): boolean {
    if (!this.captureValid(row, page)) return false;
    const state = row.lease!.state();
    return this.available && (state.authority ? state.authority.valid : this.online && state.phase === 'ready');
  }
  private canAct(p: Panel): boolean {
    if (!p.visible || !this.available || !this.online || p.phase !== 'ready') return false;
    try { return p.catalog.lease?.state().authority?.valid !== false; } catch { return false; }
  }
  private arm(row: Channel): void {
    row.timer?.(); if (!row.page) return;
    const page = row.page;
    const capture = Math.min(page.captureDeadline ?? Infinity, this.now() + Math.max(0, Date.parse(page.response.result.page.expires_at) - Date.now()));
    const authority = row.lease?.state().authority;
    const next = authority?.valid ? Math.min(capture, authority.deadline) : capture;
    row.timer = this.timer(() => {
      if (row.page !== page || this.closed) return;
      if (!this.captureValid(row, page)) { this.clear(row); row.error = 'snapshot_expired'; }
      else this.arm(row);
      this.publish();
    }, Math.max(1, next - this.now()));
  }
  private sync(p: Panel): void {
    if (!this.panels.has(p.key) || !p.catalog.lease || this.closed) return;
    try {
      const state = p.catalog.lease.state(); p.phase = state.phase; p.error = state.error;
      // Internal discovery may retire its directory independently of a healthy target's feed.
      const directory = this.owner?.directorySnapshot();
      this.updateChoices(directory ?? null);
      if (state.phase === 'error' && ['unauthorized', 'session_revoked', 'forbidden'].includes(state.error ?? '')) p.label = '';

      p.history = state.capabilities.includes('conversation-history-1');
      const refreshDesign = p.entryId && state.capabilities.includes('architect-design-1') && p.detail.page &&
        !this.captureValid(p.detail, p.detail.page) && this.mode === 'Architect';
      for (const row of [p.catalog, p.detail]) if (row.page && !this.captureValid(row, row.page)) {
        const expired = Date.parse(row.page.response.result.page.expires_at) <= Date.now() || row.page.captureDeadline !== undefined && this.now() >= row.page.captureDeadline;
        this.clear(row); if (expired) row.error = 'snapshot_expired'; if (row === p.detail) p.freshAnchor = false; if (row === p.catalog && p.selected) p.selected = { ...p.selected, title: '' };
      }
      if (p.selected && state.resources[stableJson(p.selected.ref)]?.removed) { this.clear(p.detail, true); p.selected = null; p.entryId = undefined; }
      if (state.phase !== 'ready' && state.phase !== 'offline') {
        if (state.phase === 'error') { this.clear(p.catalog); this.clear(p.detail, true); p.selected = null; p.entryId = undefined; p.freshAnchor = false; }
        for (const row of [p.catalog, p.detail]) { row.page = null; row.timer?.(); row.ids.clear(); row.pages = 0; }
      } else if (!state.capabilities.includes(this.mode === 'Chat' ? 'conversations-1' : 'workspace-navigation-1')) {
        p.error = 'extension_unavailable'; this.clear(p.catalog); this.clear(p.detail, true); p.selected = null; p.entryId = undefined;
      } else if (this.canAct(p)) {
        if (!p.catalog.page && !p.catalog.busy && !p.catalog.error) void this.load(p, 'catalog');
        else if (refreshDesign && p.entryId && !p.catalog.busy) void this.load(p, 'catalog', 'refresh');
        if (p.selected && !p.detail.page && !p.detail.busy && !p.detail.error) void this.load(p, 'detail');
      }
      for (const row of [p.catalog, p.detail]) if (row.page) this.arm(row);
      this.publish();
    } catch { this.dispose(); }
  }
  /** The shell has one active target even though the reader can inspect multiple computers. */
  navigate(target?: { key: string } & (
    { kind: 'draft' } | { kind: 'conversation'; ref: ContentConversationRef } | { kind: 'entry'; id: string }
  )): void {
    if (this.closed) return;
    if (target?.kind === 'conversation') return this.select(target.key, target.ref, true);
    if (target?.kind === 'entry') return this.selectEntry(target.key, target.id);
    if (target) {
      const panel = this.panels.get(target.key);
      if (!panel || !this.canCreate(panel)) return;
    }
    this.leaveSelections();
    this.drafting = target?.key;
    this.publish();
  }

  private leaveSelections(keepKey?: string): void {
    this.drafting = undefined;
    // Read the live selection here. Multiple navigation events may precede the next React render.
    for (const panel of this.panels.values()) {
      if (!panel.selected && !panel.entryId) continue;
      if (panel.key === keepKey) continue;
      this.clear(panel.detail, true);
      panel.selected = null;
      panel.entryId = undefined;
    }
  }

  private selectEntry(key: string, id: string): void {
    const p = this.panels.get(key);
    const page = p?.catalog.page;
    if (!p || !this.canAct(p) || !page || !this.valid(p.catalog, page) || page.response.operation !== 'workspace.list') return;
    const entry = page.response.result.items.find(item => item.entry_id === id && item.mode === this.mode);
    if (!entry) return;
    this.leaveSelections(key);
    this.clear(p.detail, true);
    p.entryId = id;
    p.selected = null;
    p.freshAnchor = false;
    if (entry.mode === 'Architect' && p.catalog.lease?.state().capabilities.includes('architect-design-1')) {
      void this.load(p, 'catalog', 'refresh');
    }
    if (entry.mode === 'Architect' && entry.conversation_id && p.catalog.lease?.state().capabilities.includes('conversations-1')) {
      p.selected = { ref: { kind: 'conversation', instance_id: p.id, conversation_id: entry.conversation_id }, title: entry.name };
      p.detail.lease = this.owner!.acquire(p.id, () => this.sync(p));
      void this.load(p, 'detail');
    } else this.publish();
  }
  select(key: string, ref: ContentConversationRef, exclusive = false): void {
    if (this.mode !== 'Chat') return;
    const p = this.panels.get(key);
    const page = p?.catalog.page;
    if (!p || !this.canAct(p) || !page || !this.valid(p.catalog, page)) return;
    const card = (page.response.result.items as ContentConversationCard[]).find(item => stableJson(item.ref) === stableJson(ref) && item.mode === 'Chat');
    if (!card) return;
    if (exclusive) this.leaveSelections(key);
    this.clear(p.detail, true); p.selected = { ref: structuredClone(card.ref), title: card.title }; p.freshAnchor = false;
    p.detail.lease = this.owner!.acquire(p.id, () => this.sync(p)); void this.load(p, 'detail');
  }
  back(key: string): void { const p = this.panels.get(key); if (p) { this.clear(p.detail, true); p.selected = null; p.entryId = undefined; this.publish(); } }
  filter(key: string, archived: boolean): void {
    if (this.mode !== 'Chat') return;
    const p = this.panels.get(key); if (!p || !this.canAct(p)) return;
    this.back(key); this.clear(p.catalog); p.archived = archived; void this.load(p, 'catalog');
  }
  next(key: string, kind: 'catalog' | 'detail'): void {
    const p = this.panels.get(key); if (!p || !this.canAct(p) || !p[kind].page || p[kind].busy) return;
    const row = p[kind]; if (row.pages >= READER_PAGE_LIMIT || row.ids.size >= READER_ID_LIMIT || !row.page!.response.result.page.next_cursor) return;
    void this.load(p, kind, 'next');
  }
  retryRead(key: string, kind: 'catalog' | 'detail'): void {
    const p = this.panels.get(key);
    if (!p || !p[kind].error || p[kind].page) return;
    void this.load(p, kind);
  }
  restart(key: string, kind: 'catalog' | 'detail', anchored = false): void {
    const p = this.panels.get(key); if (!p || !this.canAct(p)) return;
    const row = p[kind];
    const anchor = anchored && kind === 'detail' && p.history ? (row.page?.response.result.items[0] as { message_id?: string } | undefined)?.message_id : undefined;
    if (anchored && !anchor) return;
    const previousCatalog = kind === 'catalog' && row.page && p.selected
      ? { page: row.page, selected: p.selected }
      : undefined;
    this.clear(row); row.anchor = anchor; if (kind === 'detail') p.freshAnchor = Boolean(anchor);
    void this.load(p, kind, 'initial', previousCatalog);
  }
  async retry(key: string): Promise<void> {
    const p = this.panels.get(key), owner = this.owner, generation = this.generation;
    if (!p || !owner || this.snapshot.phase !== 'ready') return;
    this.clear(p.catalog); this.clear(p.detail); p.selected = null; p.entryId = undefined;
    try {
      if (!p.catalog.lease) throw new PilotClientError('unavailable');
      await owner.retryTarget(p.id);
      if (this.current(owner, generation) && this.panels.get(key) === p) this.sync(p);
    } catch (error) { if (this.current(owner, generation) && this.panels.get(key) === p) { p.error = code(error); p.phase = 'error'; this.publish(); } }
  }
  private async load(
    p: Panel,
    kind: 'catalog' | 'detail',
    mode: 'initial' | 'next' | 'refresh' = 'initial',
    previousCatalog?: { page: Page; selected: NonNullable<Panel['selected']> },
  ): Promise<void> {
    const row = p[kind], owner = this.owner, generation = this.generation;
    const next = mode === 'next';
    // During submission keep valid pages on screen until replaced. Normal
    // expiry and authority checks still apply to every published snapshot.
    const retainPage = mode === 'refresh';
    if (!owner || !this.canAct(p) || !row.lease || (row.busy && !retainPage) || this.closed) return;
    if (retainPage) {
      row.anchor = undefined;
      if (kind === 'detail') p.freshAnchor = false;
    }
    // A feed event can supersede an initial read before it has a page for sync() to invalidate.
    const lease = row.lease;
    const sourceRevision = () => {
      const state = lease.state();
      if (kind === 'catalog') return state.catalogRevision;
      const resource = p.selected && state.resources[stableJson(p.selected.ref)];
      return stableJson([resource?.revision ?? null, resource?.legacyRevision ?? null]);
    };
    const revision = sourceRevision();
    const previous = next ? row.page ?? undefined : undefined;
    if (next && (!previous || !this.valid(row, previous))) return;
    row.abort?.abort();
    const abort = new AbortController(), seq = ++row.seq; row.abort = abort; row.busy = true; row.error = null;
    if (!next) {
      if (!retainPage) { row.timer?.(); row.page = null; }
      row.ids.clear(); row.pages = 0;
    }
    const continuation = previous ? { snapshot_id: previous.response.result.page.snapshot_id, cursor: previous.response.result.page.next_cursor! } : undefined;
    this.publish();
    try {
      const designId = previous?.request.operation === 'workspace.list' ? previous.request.body.architect_entry_id
        : this.mode === 'Architect' && lease.state().capabilities.includes('architect-design-1') ? p.entryId : undefined;
      const page: Page = kind === 'catalog' && this.mode !== 'Chat'
        ? await row.lease.read('workspace.list', { instance_id: p.id, mode: this.mode, ...(designId ? { architect_entry_id: designId } : {}), ...(continuation ? { continuation } : {}) },
            { signal: abort.signal, previous, seenIdentities: row.ids })
        : kind === 'catalog'
        ? await row.lease.read('conversations.catalog', { instance_id: p.id, kind: 'conversation', filter: { mode: 'Chat', archived: p.archived ? 'archived' : 'active' }, ...(continuation ? { continuation } : {}) }, { signal: abort.signal, previous, seenIdentities: row.ids })
        : await row.lease.read('conversation.window', { ref: p.selected!.ref, ...(p.history ? { direction: 'backward' as const } : {}), ...(row.anchor ? { message_id: row.anchor } : {}), ...(continuation ? { continuation } : {}) }, { signal: abort.signal, previous, seenIdentities: row.ids });
      if (!this.current(owner, generation) || this.panels.get(p.key) !== p || row.seq !== seq || abort.signal.aborted) return;
      if (!this.valid(row, page)) throw new PilotClientError('snapshot_expired');
      const items = page.response.result.items;
      if (items.length > 50 || new TextEncoder().encode(JSON.stringify(page.response)).byteLength > 256 * 1024 ||
          page.response.operation === 'workspace.list' && (page.response.result.mode !== this.mode || page.response.result.instance_id !== p.id ||
            page.response.result.architect && page.response.result.architect.entry_id !== designId) ||
          page.response.operation === 'conversations.catalog' && (items as ContentConversationCard[]).some(item => item.mode !== 'Chat' || item.ref.instance_id !== p.id || item.ref.kind !== 'conversation' || item.archived !== p.archived)) throw new PilotClientError('invalid_response');
      // D1 expects canonical raw IDs; the set itself belongs to this fully qualified channel.
      const rawIds = items.map(item => 'entry_id' in item ? item.entry_id : 'ref' in item ? item.ref.conversation_id : item.message_id);
      if (row.ids.size + new Set(rawIds).size > READER_ID_LIMIT) throw new PilotClientError('resource_limit');
      if (page.response.operation === 'workspace.list' && p.entryId) {
        const current = page.response.result.items.find(entry => entry.entry_id === p.entryId);
        if (!current || p.selected && (current.mode !== 'Architect' || current.conversation_id !== p.selected.ref.conversation_id)) {
          this.clear(p.detail, true);
          p.selected = null;
          p.entryId = undefined;
        } else if (p.selected) p.selected = { ...p.selected, title: current.name };
      }
      if (page.response.operation === 'conversations.catalog' && p.selected) {
        const selectedRef = stableJson(p.selected.ref);
        const selected = (items as ContentConversationCard[]).find(item => stableJson(item.ref) === selectedRef);
        if (selected) p.selected = { ...p.selected, title: selected.title };
        else if (previousCatalog && stableJson(previousCatalog.selected.ref) === selectedRef
          && this.valid(row, previousCatalog.page)) p.selected = previousCatalog.selected;
      }
      for (const id of rawIds) row.ids.add(id);
      row.pages++; row.page = page;
      this.arm(row);
    } catch (error) {
      if (this.current(owner, generation) && this.panels.get(p.key) === p && row.seq === seq && !abort.signal.aborted) {
        if (!next && !row.anchor && code(error) === 'context_changed' && this.canAct(p) &&
            row.lease === lease && sourceRevision() !== revision) {
          row.busy = false;
          return this.load(p, kind, mode, previousCatalog);
        }
        if (retainPage) { row.timer?.(); row.page = null; }
        row.error = code(error);
      }
    } finally {
      if (row.seq === seq) { row.busy = false; row.abort = undefined; if (!this.closed) this.publish(); }
    }
  }
  dispose(): void {
    if (this.closed) return;
    this.retire('locked', 'context_changed'); this.unsubscribe?.(); this.unsubscribe = undefined;
    this.drafting = undefined;
    this.panels.clear(); this.snapshot = { phase: 'ended', error: 'context_changed', choices: [], panels: [] };
    this.closed = true;
    for (const listener of [...this.listeners]) listener(); this.listeners.clear();
  }
}
