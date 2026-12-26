import { expect, it, mock } from 'bun:test';
import { desktopWorkspaceNavigation } from './desktopWorkspaceNavigation';
import { validateContentMessage, validateContentResponse, type ContentDelivery, type ContentRequestWorkspaceList, type ContentWorkspaceEntry } from './contentProtocol';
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
