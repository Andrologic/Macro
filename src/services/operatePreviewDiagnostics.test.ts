import { afterEach, expect, it, mock } from 'bun:test';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { OperateBrowserSession } from './operateBrowserSession';
import { watchPreviewDiagnostics } from './operatePreviewDiagnostics';

const url = 'http://localhost:3000/page';
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
afterEach(() => clearMocks());

it('ends diagnostics on hide and ignores a late report without stopping the next monitor', async () => {
  const calls: Array<{ id: string; action: string }> = [];
  let finish!: () => void;
  mockIPC((command, value) => {
    if (command !== 'operate_browser_diagnostics') return;
    const call = value as { id: string; action: string };
    calls.push(call);
    if (calls.length === 1) return new Promise(resolve => { finish = () => resolve({ events: [] }); });
    return { events: [] };
  });
  const session = new OperateBrowserSession(undefined, true);
  const old = mock(() => undefined);
  const end = mock(() => undefined);
  const cancel = watchPreviewDiagnostics(session, url, old, end);
  await Promise.resolve();
  session.present(null);
  expect(end).toHaveBeenCalledWith(false);
  const next = mock(() => undefined);
  const stop = watchPreviewDiagnostics(session, url, next, end);
  try {
    finish();
    await tick();
    expect(old).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    expect(calls[0].id).not.toBe(calls[2].id);
    expect(calls.filter(item => item.action === 'stop').every(item => item.id === calls[0].id)).toBe(true);
    session.suspend();
    expect(calls.at(-1)).toMatchObject({ action: 'stop', id: calls[2].id });
  } finally { cancel(); stop(); session.close(); }
});

it('stops polling when a document becomes private', async () => {
  const events: string[] = [];
  mockIPC((command, value) => {
    if (command !== 'operate_browser_diagnostics') return;
    events.push((value as { action: string }).action);
    throw new Error('private');
  });
  const session = new OperateBrowserSession(undefined, true);
  const end = mock(() => undefined);
  const cancel = watchPreviewDiagnostics(session, url, () => { throw new Error('unexpected report'); }, end);
  await tick();
  cancel();
  expect(end).toHaveBeenCalledWith(true);
  expect(events).toEqual(['start', 'stop']);
});
