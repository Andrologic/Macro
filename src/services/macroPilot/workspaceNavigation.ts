import type { ContentArchitectDesign, ContentDelivery, ContentRequestWorkspaceList, ContentResponseWorkspaceList, ContentWorkspaceEntry } from './contentProtocol';
import { utf8Bytes, type TextPolicy } from './conversationText';
import { stableJson } from './protocol';

export type WorkspaceMode = ContentWorkspaceEntry['mode'];
export type ArchitectSource = (entry: Extract<ContentWorkspaceEntry, { mode: 'Architect' }>, policy: TextPolicy, signal: AbortSignal) => Promise<ContentArchitectDesign>;
export type WorkspaceSource = (mode: WorkspaceMode, policy: TextPolicy, signal: AbortSignal) => Promise<ContentWorkspaceEntry[]>;
export const workspaceLimit = 500;
const pageSize = 50;

export async function workspaceKey(...parts: unknown[]): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(stableJson(parts)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Re-read instead of keeping a second copy of the user's library. A changed
 * catalog invalidates the cursor and the pre-emission check together. */
export async function workspacePage(source: WorkspaceSource, delivery: ContentDelivery,
  policy: TextPolicy, signal: AbortSignal, now: number, original?: ContentResponseWorkspaceList['result'], design?: ArchitectSource) {
  if (delivery.request.operation !== 'workspace.list' || !delivery.capabilities?.includes('workspace-navigation-1')) {
    throw new Error('content_unavailable');
  }
  const { mode, continuation, architect_entry_id: selected }: ContentRequestWorkspaceList['body'] = delivery.request.body;
  const observed = continuation ? Number(continuation.snapshot_id.split(':')[1]) : original ? Date.parse(original.page.observed_at) : now;
  if (selected && (mode !== 'Architect' || !delivery.capabilities?.includes('architect-design-1') || !design)) throw new Error('content_unavailable');
  let offset = Number(continuation?.cursor ?? 0);
  if (!Number.isSafeInteger(observed) || observed > now || observed + 300000 <= now ||
    !Number.isSafeInteger(offset) || offset < 0 || offset % pageSize || (continuation && !offset)) throw new Error('snapshot_expired');
  signal.throwIfAborted();
  const entries = await source(mode, policy, signal);
  signal.throwIfAborted();
  if (entries.length > workspaceLimit) throw new Error('resource_limit');
  if (entries.some(item => item.mode !== mode) || new Set(entries.map(item => item.entry_id)).size !== entries.length) throw new Error('content_unavailable');
  const digest = await workspaceKey(delivery.account_id, delivery.source_session_id, delivery.instance_id, mode, policy.revision, observed, entries, selected ?? null);
  const snapshot = 'workspace:' + observed + ':' + digest;
  if (continuation && (snapshot !== continuation.snapshot_id || offset >= entries.length)) throw new Error('snapshot_expired');
  if (selected && !continuation) {
    const index = entries.findIndex(item => item.entry_id === selected);
    if (index >= 0) offset = Math.floor(index / pageSize) * pageSize;
  }
  const items = entries.slice(offset, offset + pageSize);
  const result: ContentResponseWorkspaceList['result'] = {
    instance_id: delivery.instance_id, mode, items, page: {
      snapshot_id: snapshot, revision: 0, observed_at: new Date(observed).toISOString(),
      expires_at: new Date(observed + 300000).toISOString(), export_policy_revision: 'visible-1',
      offset, total: entries.length, next_cursor: offset + items.length < entries.length ? String(offset + items.length) : null,
    },
  };
  const entry = items.find(item => item.entry_id === selected);
  if (entry?.mode === 'Architect' && design) {
    const capture = await design(entry, policy, signal);
    signal.throwIfAborted();
    result.architect = { ...capture };
    if (!delivery.capabilities.includes('conversations-1')) delete result.architect.conversation;
    // Leave room for the envelope, including worst-case UTF-8 labels. An
    // oversized graph must not take the conversation or library down with it.
    if (utf8Bytes(stableJson(result)) > 240 * 1024) {
      result.architect.state = 'unavailable';
      result.architect.nodes = [];
      result.architect.edges = [];
      delete result.architect.entry;
    }
  }
  if (original && stableJson(original) !== stableJson(result)) throw new Error('stale_revision');
  return result;
}
