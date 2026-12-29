import { afterEach, expect, it, mock } from 'bun:test';
import { emit } from '@tauri-apps/api/event';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { parseBrowserAddress } from './operateBrowserAddress';
import { OperateBrowserSession } from './operateBrowserSession';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const layout = { bounds: { x: 25, y: 30, width: 300, height: 600 }, zoom: 1 };
const first = 'http://127.0.0.2:4000/first';
const second = 'http://127.0.0.2:4000/second';
afterEach(() => clearMocks());

it('accepts web addresses and all loopback previews and reserves shortcuts for manual input', () => {
  for (const address of [first, 'http://[::1]:4000/', 'https://example.com/', 'http://localhost:3000/']) {
    expect(parseBrowserAddress(address)).toBe(address);
  }
  for (const address of ['127.0.0.2:4000/first', 'localhost:3000', '[::1]:4000']) {
    expect(parseBrowserAddress(address)).toBeNull();
    expect(parseBrowserAddress(address, true)).toStartWith('http://');
  }
  expect(parseBrowserAddress('example.com:1234', true)).toBe('https://example.com:1234/');
  for (const address of ['http://example.com/', 'https://tauri.localhost./', 'https://user@example.com',
    'https://user:pass@example.com', 'https://127.example.test.localhost', 'http://localhost/',
    'javascript:alert(1)', 'file:///tmp/preview.html', 'data:text/plain,hello', '//example.com', '  ']) {
    expect(parseBrowserAddress(address, true)).toBeNull();
  }
});

it('keeps only explicit frame navigations in the web fallback and discards forward history on a new entry', async () => {
  const page = new OperateBrowserSession(first, false);
  page.load(second);
  await page.navigate('back');
  expect(page.state.getState()).toMatchObject({ location: first, canGoForward: true });
  page.load('https://example.com/');
  page.refresh();
  await page.navigate('back');
  expect(page.state.getState()).toMatchObject({ location: first, canGoBack: false });
  await page.navigate('forward');
  expect(page.state.getState().location).toBe('https://example.com/');
});

it('retries an initial failure and preserves a new request received during a failed navigation', async () => {
  const requests: unknown[] = [];
  let reject!: () => void;
  mockIPC(async (command, args) => {
    if (command !== 'operate_browser_sync') return;
    requests.push(args);
    if (requests.length === 1) throw new Error('not ready');
    if (requests.length === 2) await new Promise((_, fail) => { reject = () => fail(new Error('interrupted')); });
  }, { shouldMockEvents: true });
  const session = new OperateBrowserSession(first, true);
  try {
    session.present(layout);
    await tick();
    expect(session.state.getState()).toMatchObject({ phase: 'failed', location: '', target: first });
    session.refresh();
    await tick();
    session.load(second);
    reject();
    await tick();
    expect(requests).toHaveLength(3);
    expect(requests[1]).toMatchObject({ url: first, reload: false });
    expect(requests[2]).toMatchObject({ url: second, reload: false });
    await emit(session.label, { kind: 'started', url: second });
    expect(session.state.getState()).toMatchObject({ phase: 'loading', target: second, location: '' });
    await emit(session.label, { kind: 'finished', url: second + '/redirect' });
    await emit(session.label, { kind: 'title', title: 'Preview' });
    expect(session.state.getState()).toMatchObject({ phase: 'ready', title: 'Preview', location: second + '/redirect', issue: null });
    await emit(session.label, { kind: 'popup', url: first });
    expect(session.state.getState().popup).toBe(first);
    expect(requests).toHaveLength(3);
  } finally { session.close(); }
});

for (const [scenario, description] of [
  ['empty', 'keeps the tab empty'],
  ['replace', 'ignores a late finish from the stopped page'],
  ['stale', 'ignores stale status and finish events after the replacement finishes'],
  ['redirect', 'accepts a redirect back to the stopped page'],
  ['finish', 'accepts a redirect reported only by the final URL'],
] as const) {
  it(`stops a delayed native creation and ${description}`, async () => {
    const calls: unknown[] = [];
    let created!: () => void;
    mockIPC(async (command, args) => {
      if (command === 'operate_browser_sync') {
        calls.push(args);
        if (calls.length === 1) await new Promise<void>(resolve => { created = resolve; });
      } else if (command === 'operate_browser_navigate') {
        calls.push(args);
        return { url: first, canGoBack: false, canGoForward: false };
      }
    }, { shouldMockEvents: true });
    const session = new OperateBrowserSession(first, true);
    try {
      session.present(layout);
      await tick();
      await session.navigate('stop');
      if (scenario !== 'empty') session.load(second);
      created();
      await tick();
      expect(calls[1]).toEqual({ label: session.label, action: 'stop' });
      await emit(session.label, { kind: 'finished', url: first });
      if (scenario !== 'empty') {
        expect(calls[2]).toMatchObject({ url: second });
        expect(session.state.getState()).toMatchObject({ phase: 'loading', target: second, location: '' });
        if (scenario !== 'replace') await emit(session.label, { kind: 'started', url: second });
        if (scenario === 'redirect') {
          await emit(session.label, { kind: 'started', url: first });
          expect(session.state.getState()).toMatchObject({ phase: 'loading', target: first, location: '' });
        }
        const destination = scenario === 'replace' || scenario === 'stale' ? second : first;
        await emit(session.label, { kind: 'finished', url: destination });
        expect(session.state.getState()).toMatchObject({ phase: 'ready', target: '', location: destination, issue: null });
        await tick();
        if (scenario === 'stale') {
          expect(session.state.getState().location).toBe(second);
          await emit(session.label, { kind: 'finished', url: first });
        }
        expect(session.state.getState()).toMatchObject({ phase: 'ready', location: destination });
      } else {
        await session.navigate('status');
        expect(session.state.getState()).toMatchObject({ phase: 'empty', target: '', location: '' });
        session.load(first);
        await tick();
        await emit(session.label, { kind: 'finished', url: first });
        expect(session.state.getState()).toMatchObject({ phase: 'ready', location: first });
      }
    } finally { session.close(); }
  });
}

it('coalesces repeated layouts and never navigates a hidden page or restores an unloaded tab by itself', async () => {
  const call = mock((_cmd: string, _args: unknown) => undefined);
  mockIPC(call, { shouldMockEvents: true });
  const session = new OperateBrowserSession(first, true);
  session.present(null);
  expect(call).not.toHaveBeenCalled();
  session.present(layout);
  session.present(layout);
  await tick();
  session.present(layout);
  expect(call).toHaveBeenCalledTimes(1);
  session.present(null);
  session.load(second);
  await tick();
  expect(call.mock.calls.at(-1)?.[1]).toMatchObject({ bounds: null, url: null });
  session.present(layout);
  await tick();
  expect(call.mock.calls.at(-1)?.[1]).toMatchObject({ bounds: layout.bounds, url: second });
  session.suspend();
  await tick();
  session.present(layout);
  expect(call.mock.calls.at(-1)?.[0]).toBe('operate_browser_close');
  expect(session.state.getState().phase).toBe('suspended');
  session.refresh();
  await tick();
  expect(call.mock.calls.at(-1)?.[1]).toMatchObject({ url: second, reload: false });
  session.close();
});

it('pins a named profile for the lifetime of the tab and sends only the id to native storage', async () => {
  const calls: unknown[] = [];
  mockIPC((command, value) => {
    if (command === 'operate_browser_sync') calls.push(value);
  }, { shouldMockEvents: true });
  const session = new OperateBrowserSession(undefined, true);
  const profile = { id: crypto.randomUUID(), name: 'Test profile' };
  try {
    expect(session.selectProfile(profile)).toBe(true);
    session.load(first);
    expect(session.selectProfile(null)).toBe(false);
    session.present(layout);
    await tick();
    await emit(session.label, { kind: 'finished', url: first });
    session.suspend();
    await tick();
    expect(session.selectProfile(null)).toBe(false);
    session.refresh();
    session.present(layout);
    await tick();
    expect(calls).toHaveLength(2);
    for (const payload of calls) {
      expect(payload).toMatchObject({ profile: profile.id, url: first });
      expect(JSON.stringify(payload)).not.toContain(profile.name);
    }
    expect(new OperateBrowserSession(undefined, true).state.getState().profile).toBeNull();
  } finally { session.close(); }
});

it('moves the existing view without navigating and ignores a close from a previous window', async () => {
  const calls: Array<{ command: string; args: unknown }> = [];
  mockIPC((command, args) => {
    calls.push({ command, args });
    if (command === 'operate_browser_navigate') return { url: first, canGoBack: true, canGoForward: false };
  }, { shouldMockEvents: true });
  const session = new OperateBrowserSession(first, true);
  try {
    session.setDetached(true);
    expect(session.state.getState().detached).toBeNull();
    session.present({ ...layout, zoom: 0.6 });
    await tick();
    await emit(session.label, { kind: 'finished', url: first });
    const signal = session.previewSignal;
    session.setDetached(true);
    session.present(null);
    await tick();
    const id = session.state.getState().detached;
    expect(id).toBeString();
    expect(signal.aborted).toBe(true);
    const sync = () => calls.filter(({ command }) => command === 'operate_browser_sync');
    expect(sync()).toHaveLength(2);
    expect(sync()[1].args).toMatchObject({ bounds: null, detached: id, url: null, zoom: 1 });
    await session.focusWindow();
    expect(calls.at(-1)).toMatchObject({ command: 'operate_browser_focus', args: { label: session.label } });
    await emit(session.label, { kind: 'attach', id });
    expect(session.state.getState().detached).toBeNull();
    session.present({ ...layout, zoom: 0.6 });
    await tick();
    expect(sync().at(-1)?.args).toMatchObject({ bounds: layout.bounds, detached: null, url: null, zoom: 0.6 });
    session.setDetached(true);
    await tick();
    const next = session.state.getState().detached;
    expect(next).not.toBe(id);
    await emit(session.label, { kind: 'attach', id });
    expect(session.state.getState().detached).toBe(next);
    session.load(second);
    await tick();
    expect(sync().at(-1)?.args).toMatchObject({ detached: next, bounds: null, url: second });
    session.suspend();
    await tick();
    expect(session.state.getState().detached).toBeNull();
    expect(calls.at(-1)?.command).toBe('operate_browser_close');
  } finally { session.close(); }
});

it('recovers the panel on a native window failure without reloading the document', async () => {
  const calls: unknown[] = [];
  mockIPC((command, args) => {
    if (command !== 'operate_browser_sync') return;
    calls.push(args);
    if ((args as { detached?: string }).detached) throw new Error('Window unavailable');
  }, { shouldMockEvents: true });
  const session = new OperateBrowserSession(first, true);
  try {
    session.present(layout);
    await tick();
    await emit(session.label, { kind: 'finished', url: first });
    session.setDetached(true);
    await tick();
    expect(session.state.getState()).toMatchObject({ phase: 'ready', detached: null, issue: 'window', location: first });
    session.present(layout);
    await tick();
    expect(calls.at(-1)).toMatchObject({ detached: null, url: null, bounds: layout.bounds });
  } finally { session.close(); }
});
