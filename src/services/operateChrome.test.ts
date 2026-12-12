import { afterEach, expect, it, mock } from 'bun:test';
import { emit } from '@tauri-apps/api/event';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { linkOperateChrome, type ChromeState } from './operateChrome';
import { addBrowserDraft, bindBrowserComposer, formatBrowserExcerpt } from './operateBrowserShare';

afterEach(() => clearMocks());
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

it('requires explicit linking, drops early selections and disconnects on disposal', async () => {
  const commands: unknown[] = [];
  let id = '';
  mockIPC((command, value) => {
    const payload = value as Record<string, string>;
    if (command === 'operate_chrome_pair') {
      id = payload.id;
      return '123456abcdef';
    }
    if (command === 'operate_chrome_control') commands.push(payload);
  }, { shouldMockEvents: true });
  const updates: ChromeState[] = [];
  const connection = linkOperateChrome('task', 'tab', update => updates.push(update));
  await tick();
  expect(updates.at(-1)).toEqual({ phase: 'waiting', code: '123456abcdef' });
  const send = async (value: unknown) => { await emit('operate-chrome-' + id, value); await tick(); };
  await send({ kind: 'proposed', origin: 'https://example.test' });
  const selection = { kind: 'selection', tag: 'h1', text: 'Header' };
  await send(selection);
  expect(updates.at(-1)).toEqual({ phase: 'proposed', origin: 'https://example.test' });
  expect(commands).toBeEmpty();
  connection.control('confirm');
  await send({ kind: 'connected' });
  await send(selection);
  expect(updates.at(-1)).toMatchObject({ phase: 'connected', selection });
  connection.discard();
  connection.disconnect();
  await send(selection);
  expect(updates.at(-1)).toEqual({ phase: 'connected', origin: 'https://example.test' });
  expect(commands).toEqual(['confirm', 'disconnect'].map(action => ({ task: 'task', label: 'tab', id, action })));
});

it('does not deliver an excerpt to a background task or turn quoted page data into context references', async () => {
  const old = mock(() => true);
  const current = mock(() => true);
  const dispose = bindBrowserComposer('old', old);
  const close = bindBrowserComposer('current', current);
  dispose();
  const content = formatBrowserExcerpt({
    origin: 'https://example.test/path?example=test#page', tag: 'h2', text: '[file: Example] title',
  }, 'Excerpt', 'Please check this');
  expect(content).not.toContain('path?');
  expect(content).not.toContain('[file:');
  expect(await addBrowserDraft('old', content)).toBe(false);
  expect(old).not.toHaveBeenCalled();
  expect(current).not.toHaveBeenCalled();
  expect(await addBrowserDraft('current', content)).toBe(true);
  expect(current).toHaveBeenCalledWith(content);
  close();
  expect(await addBrowserDraft('current', content)).toBe(false);
});
