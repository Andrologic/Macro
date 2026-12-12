import { expect, it, mock } from 'bun:test';

const event = () => {
  const handlers = new Set();
  return { addListener: fn => handlers.add(fn), dispatch: (...args) => handlers.forEach(fn => fn(...args)) };
};

it('shares only the origin until the user previews and sends an excerpt, then forgets it on navigation', async () => {
  const original = globalThis.chrome;
  const page = { id: 12, windowId: 5, url: 'https://example.test/preview?test=1#heading', title: 'Private title' };
  const port = { onMessage: event(), onDisconnect: event(), postMessage: mock(), disconnect: mock() };
  const runtime = { getURL: name => 'chrome-extension://example/' + name, onMessage: event(), connectNative: () => port };
  const tabs = { onUpdated: event(), onRemoved: event(), onReplaced: event(), query: async () => [page] };
  const scripting = { executeScript: mock(async () => [{ result: { tag: 'h1', text: 'Example heading' } }]) };
  globalThis.chrome = { runtime, tabs, scripting, action: { setBadgeText() {} }, i18n: { getMessage: key => key } };
  const request = (kind, fields) => new Promise(resolve => {
    runtime.onMessage.dispatch({ kind, ...fields }, { url: runtime.getURL('popup.html') }, resolve);
  });
  try {
    await import('./worker.js');
    const code = '123456abcdef';
    const initial = page.url;
    for (const forbidden of ['http://127.example.test', 'https://tauri.localhost/', 'chrome://extensions', 'http://example.test/']) {
      page.url = forbidden;
      expect((await request('connect', { code })).origin).toBe('');
    }
    page.url = initial;
    page.incognito = true;
    expect((await request('connect', { code })).origin).toBe('');
    page.incognito = false;
    expect(port.postMessage).not.toHaveBeenCalled();
    await request('connect', { code });
    expect(port.postMessage.mock.calls).toEqual([[{ kind: 'connect', version: 1, code, origin: 'https://example.test' }]]);
    await request('pick');
    expect(scripting.executeScript).not.toHaveBeenCalled();
    port.onMessage.dispatch({ kind: 'connected', version: 1 });
    await request('pick');
    expect(scripting.executeScript.mock.calls[0][0].target).toEqual({ tabId: page.id });
    expect((await request('status')).selection).toEqual({ tag: 'h1', text: 'Example heading' });
    expect(port.postMessage).toHaveBeenCalledTimes(1);
    await request('discard');
    await request('share');
    expect(port.postMessage).toHaveBeenCalledTimes(1);
    await request('pick');
    await request('share');
    expect(port.postMessage.mock.calls[1]).toEqual([{ kind: 'selection', tag: 'h1', text: 'Example heading' }]);
    await request('pick');
    tabs.onUpdated.dispatch(page.id, { status: 'loading' });
    expect(port.disconnect).toHaveBeenCalledTimes(1);
    expect((await request('status')).selection).toBeUndefined();
    await request('share');
    expect(port.postMessage).toHaveBeenCalledTimes(2);
  } finally { globalThis.chrome = original; }
});
