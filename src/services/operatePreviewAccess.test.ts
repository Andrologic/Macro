import { afterEach, expect, it } from 'bun:test';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { chatRequestPreparationFixture } from '../test-utils/chatRequestPreparationFixture';
import { OperateBrowserSession } from './operateBrowserSession';
import {
  preparePreviewCall, previewGrantForTask, startPreviewAccess, stopPreviewAccess,
} from './operatePreviewAccess';
import { classifyChatToolEffect } from './chatToolDispatch';
import { getImplementAgentToolPolicy, getToolModePolicy } from './toolModePolicy';
import { evaluateToolSecurity } from './toolSecurityPolicy';

const url = 'http://localhost:3000/dev';
const tools = ['preview_snapshot', 'preview_act'];
afterEach(() => {
  stopPreviewAccess('tab');
  clearMocks();
});

it('limits native preview tools to build turns and always reviews an interaction', () => {
  for (const id of tools) {
    expect(getToolModePolicy('Architect').allowedToolIds).not.toContain(id);
    expect(getToolModePolicy('Chat').allowedToolIds).not.toContain(id);
    expect(getImplementAgentToolPolicy('plan').allowedToolIds).not.toContain(id);
    expect(getImplementAgentToolPolicy('build').allowedToolIds).toContain(id);
  }
  expect(classifyChatToolEffect('preview_snapshot')).toBe('read_only');
  expect(classifyChatToolEffect('preview_act')).toBe('external_effect');
  for (const riskLevel of ['strict', 'balanced', 'yolo'] as const) {
    expect(evaluateToolSecurity('preview_act', {}, { mode: 'Implement', riskLevel })).toMatchObject({
      decision: 'ask', normalizedCall: { canApproveForConversation: false },
    });
  }
});

it('freezes the sharing choice at send and never selects a replacement grant during compaction', async () => {
  let seq = 0;
  mockIPC(command => command === 'operate_browser_grant' ? 'id' + ++seq : undefined);
  const f = chatRequestPreparationFixture();
  f.params.modeAtSend = 'Implement';
  f.params.agentTypeAtSend = 'build';
  f.params.resolvedTaskId = 'task';
  f.ports.tools.allowedForMode = async () => tools;
  f.ports.tools.previewGrantForTask = previewGrantForTask;
  const offered = async () => (await f.run()).allowedToolIds.filter(id => id.startsWith('preview_'));
  expect(await offered()).toBeEmpty();
  await startPreviewAccess('tab', 'task', url, 'read');
  expect(await offered()).toBeEmpty();
  expect(previewGrantForTask('other')).toBeUndefined();
  f.params.previewGrantId = previewGrantForTask('task')?.id;
  expect(await offered()).toEqual(['preview_snapshot']);
  expect(preparePreviewCall('task', f.params.previewGrantId, 'preview_act', { kind: 'scroll_up' })).toBeNull();
  const original = await f.run();
  await startPreviewAccess('tab', 'task', url, 'interact');
  expect(await offered()).toBeEmpty();
  f.params.previewGrantId = previewGrantForTask('task')?.id;
  const interactive = await f.run();
  expect(interactive.allowedToolIds).toEqual(expect.arrayContaining(tools));
  f.params.turnCapabilities = original;
  expect(await offered()).toBeEmpty();

  // Even captured tools and a still-live grant cannot enable previews on a host like Connect.
  delete f.ports.tools.previewGrantForTask;
  f.params.turnCapabilities = interactive;
  const withoutHost = await f.run();
  expect(withoutHost.previewGrantId).toBeUndefined();
  expect(withoutHost.allowedToolIds).toEqual(interactive.allowedToolIds.filter(id => !id.startsWith('preview_')));
});

it('drops late grants and results when a view is hidden, including dialogs', async () => {
  let reply!: (result: unknown) => void;
  const revoked: unknown[] = [];
  mockIPC((command, args) => {
    if (command === 'operate_browser_revoke') { revoked.push(args); return; }
    return new Promise(resolve => { reply = resolve; });
  });
  const session = new OperateBrowserSession(undefined, true);
  const grant = () => startPreviewAccess(session.label, 'task', url, 'read');
  const late = grant();
  session.present(null);
  reply('old');
  await late;
  expect(previewGrantForTask('task')).toBeUndefined();
  const active = grant();
  reply('new');
  await active;
  const read = preparePreviewCall('task', 'new', 'preview_snapshot', {})!.execute();
  session.present(null);
  reply({ origin: 'http://localhost:3000', elements: [] });
  expect(await read).toBeNull();
  expect(revoked).toEqual(['old', 'new'].map(id => ({ scope: { label: session.label, task: 'task', id } })));
});
