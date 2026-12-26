import { beforeEach, expect, mock, test } from 'bun:test';
import type { PilotToolTraceMetadata } from '../tauriIpc';

let traces: PilotToolTraceMetadata[] = [];
let detailReads = 0;
let visible = true;
mock.module('../tauriIpc', () => ({
  pilotToolTracesList: async () => ({ revision: 1, traces }),
  pilotToolTraceRead: async () => { detailReads++; return { revision: 1, detail: 'README.md' }; },
}));
const { desktopTaskCompletionSource } = await import('./desktopTaskCompletionSource');
const conversationRef = { instance_id: 'instance:demo', kind: 'conversation' as const, conversation_id: 'chat:demo' };
const taskRef = { instance_id: 'instance:demo', workspace_id: 'workspace:demo', task_id: 'task:v1:demo' };
const captures = { refreshCatalogMetadata: async () => ({ refs: visible ? [conversationRef] : [] }) };
const source = desktopTaskCompletionSource(conversationRef.instance_id, captures as never);
const policy = { revision: 'visible-1', secrets: ['secret-demo'] };
beforeEach(() => { traces = []; detailReads = 0; visible = true; });

test('trace lists load bounded public metadata and fetch only the requested detail', async () => {
  traces = [{ message_id: 'message:demo', trace_index: 0, tool_call_id: 'call:demo', tool_name: 'read_file', status: 'done', has_detail: true, detail_bytes: 9 }];
  const loaded = await source.load('tools', conversationRef, policy);
  expect(detailReads).toBe(0);
  expect(loaded.items).toHaveLength(1);
  const item = loaded.items![0];
  expect('trace_id' in item && await loaded.read!(item.trace_id)).toBe('README.md');
  expect(detailReads).toBe(1);
  visible = false;
  await expect(source.load('tools', conversationRef, policy)).rejects.toThrow('not_found');
});

test('a paired phone finds no code task to list, open or act on', async () => {
  expect(await source.cards(policy)).toEqual([]);
  await expect(source.load('task', taskRef, policy)).rejects.toThrow('not_found');
  await expect(source.load('artifacts', taskRef, policy)).rejects.toThrow('not_found');
  await expect(source.execute({ instance_id: 'instance:demo' } as never, {} as never, {} as never, {} as never)).rejects.toThrow('not_found');
});
