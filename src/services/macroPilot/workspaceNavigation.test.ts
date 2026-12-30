import { expect, it, mock } from 'bun:test';
import { desktopWorkspaceNavigation } from './desktopWorkspaceNavigation';
import { validateContentMessage, validateContentResponse, type ContentDelivery, type ContentRequestWorkspaceList, type ContentWorkspaceEntry } from './contentProtocol';
import { architectDraft, architectSendRevision, projectArchitectDesign } from './architectDesign';
import { createLegacyExample } from '../agsdl/examples';
import { workspacePage } from './workspaceNavigation';

const now = Date.parse('2026-01-01T10:00:00Z');
const policy = { revision: 'visible-1', secrets: ['private-value'] };
const signal = new AbortController().signal;
function delivery(continuation?: ContentRequestWorkspaceList['body']['continuation']): ContentDelivery {
  const request: ContentRequestWorkspaceList = { type: 'request', operation: 'workspace.list', contract_version: '2.0',
    account_id: 'account:a', request_id: 'request:demo', body: { mode: 'Architect', instance_id: 'instance:a', ...(continuation && { continuation }) } };
  return { type: 'delivery', transport_version: '2.0', account_id: request.account_id, request_id: request.request_id,
    source_session_id: 'session:a', instance_id: request.body.instance_id, request, capabilities: ['workspace-navigation-1'],
    expires_at: new Date(now + 60000).toISOString() };
}

it('filters private labels and exports only navigation metadata from library projects', async () => {
  const source = desktopWorkspaceNavigation({
    listProjects: async () => [{ id: 'opaque-project', name: 'private-value' }],
    listBlueprints: async projectId => [{ id: 'opaque-blueprint', projectId, name: 'Plan /tmp/test', revision: 1,
      archived: false, conversationId: 'private-value', origin: null }],
    runs: async () => { throw Error('unexpected'); }, runRecords: async () => [],
  });
  const result = await workspacePage(source, delivery(), policy, signal, now);
  expect(result.items[0]).toMatchObject({ name: '…', project: '…', conversation_id: null });
  expect(JSON.stringify(result)).not.toContain('opaque-');
  expect(JSON.stringify(result)).not.toContain('private-value');
});

it('binds continuation and emission to the authorized source, scope and catalog version', async () => {
  const entries: ContentWorkspaceEntry[] = Array.from({ length: 51 }, (_, n) => ({
    mode: 'Architect', entry_id: 'blueprint:' + n, name: 'Example', project: 'Demo',
    project_key: 'project:demo', conversation_id: null, archived: false,
  }));
  const source = mock(async () => entries);
  const initial = delivery();
  const unsupported = { ...initial, capabilities: [] };
  expect(validateContentMessage(unsupported)).toBe(false);
  await expect(workspacePage(source, unsupported, policy, signal, now)).rejects.toThrow('content_unavailable');
  expect(source).not.toHaveBeenCalled();
  const first = await workspacePage(source, initial, policy, signal, now);
  expect(first.items).toHaveLength(50);
  const response = { contract_version: '2.0', type: 'response', request_id: initial.request_id,
    account_id: initial.account_id, operation: 'workspace.list', result: first };
  expect(validateContentResponse(initial.request, response)).toBe(true);
  expect(validateContentResponse(initial.request, { ...response, result: { ...first, instance_id: 'instance:b' } })).toBe(false);
  expect(validateContentMessage({ ...response, result: { ...first, mode: 'Operate' } })).toBe(false);
  const next = delivery({ snapshot_id: first.page.snapshot_id, cursor: first.page.next_cursor! });
  const second = await workspacePage(source, next, policy, signal, now + 100);
  expect(second.items).toHaveLength(1);
  expect(second.page.expires_at).toBe(first.page.expires_at);
  await expect(workspacePage(source, { ...next, source_session_id: 'session:b' }, policy, signal, now)).rejects.toThrow('snapshot_expired');
  await expect(workspacePage(source, next, policy, signal, now + 300000)).rejects.toThrow('snapshot_expired');
  entries[0] = { ...entries[0], name: 'Updated' };
  await expect(workspacePage(source, next, policy, signal, now)).rejects.toThrow('snapshot_expired');
  await expect(workspacePage(source, initial, policy, signal, now, first)).rejects.toThrow('stale_revision');
});

it('binds a focused graph to the selected page, conversation, capability and emitted revision', async () => {
  const request = delivery();
  if (request.request.operation !== 'workspace.list') throw Error('unexpected');
  request.request.body.architect_entry_id = 'entry-50';
  const entries = Array.from({ length: 51 }, (_, n) => ({
    mode: 'Architect' as const, entry_id: 'entry-' + n, name: 'Report', project_key: 'project', project: 'Demo',
    archived: false, conversation_id: 'chat-' + n,
  }));
  const source = async () => entries;
  const draft = { id: 'draft', projectId: 'project', name: 'Report', archived: false, revision: 1, origin: null,
    conversationId: 'chat-50', history: null, document: { source: createLegacyExample('release'), annexes: {} } };
  const load = mock(async () => ({
    ...projectArchitectDesign(entries[50], draft, policy),
    conversation: { id: 'chat-50', revision: await architectSendRevision(draft, 5), attention: 'none' as const },
  }));
  expect(validateContentMessage(request)).toBe(false);
  await expect(workspacePage(source, request, policy, signal, now, undefined, load)).rejects.toThrow('content_unavailable');
  expect(load).not.toHaveBeenCalled();
  request.capabilities = ['workspace-navigation-1', 'architect-design-1', 'conversations-1'];
  expect(validateContentMessage(request)).toBe(true);
  const result = await workspacePage(source, request, policy, signal, now, undefined, load);
  expect(result.page.offset).toBe(50);
  expect(result.architect?.nodes).toHaveLength(3);
  const response = { contract_version: '2.0', type: 'response', request_id: request.request_id,
    account_id: request.account_id, operation: 'workspace.list', result };
  expect(validateContentResponse(request.request, response)).toBe(true);
  expect(validateContentResponse(delivery().request, response)).toBe(false);
  for (const change of [{ entry_id: 'entry-0' }, { entry: 3 }, { conversation: { ...result.architect?.conversation, id: 'chat-0' } }]) {
    expect(validateContentMessage({ ...response, result: { ...result, architect: { ...result.architect, ...change } } })).toBe(false);
  }
  draft.revision++;
  expect(await architectSendRevision(draft, 5)).not.toBe(result.architect!.conversation!.revision);
  await expect(workspacePage(source, request, policy, signal, now, result, load)).rejects.toThrow('stale_revision');
});

it('refuses ambiguous, archived and detached Architect bindings before a turn', async () => {
  const draft = { id: 'draft', projectId: 'project', name: 'Report', archived: false, revision: 1, origin: null,
    conversationId: 'chat', history: null, document: { source: '', annexes: {} } };
  const library = { listProjects: async () => [{ id: 'project', name: 'Demo' }],
    listBlueprints: async () => [draft], getDraft: async () => draft };
  expect(await architectDraft('chat', library)).toEqual(draft);
  await expect(architectDraft('chat', { ...library, listBlueprints: async () => [draft, { ...draft, id: 'copy' }] })).rejects.toThrow('content_unavailable');
  await expect(architectDraft('chat', { ...library, getDraft: async () => ({ ...draft, conversationId: null }) })).rejects.toThrow('stale_revision');
  draft.archived = true;
  await expect(architectDraft('chat', library)).rejects.toThrow('content_unavailable');
});
