import { afterEach, expect, it, mock, spyOn } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { create } from 'zustand';

const store = create<{ activeThemeId: string; setTheme: (id: string) => void }>((set) => ({
  activeThemeId: 'original',
  setTheme: (activeThemeId: string) => set({ activeThemeId }),
}));
const applyTheme = mock((theme: { name: string }) => theme.name);
mock.module('../../stores/useAppStore', () => ({ useAppStore: store }));
mock.module('../../utils/themeUtils', () => ({ applyTheme }));
mock.module('../../hooks/useNativeMacWindowTheme', () => ({ useNativeMacWindowTheme: () => {} }));

let root: Root;
afterEach(async () => {
  await act(async () => root.unmount());
  mock.restore();
});

async function mount(load: () => Promise<Response>) {
  store.setState({ activeThemeId: 'original' });
  const { ThemeProvider, defaultTheme } = await import(`./ThemeProvider.tsx?test=${crypto.randomUUID()}`);
  const themes = ['original', 'slow', 'latest'].map(id => ({ id, path: '/' + id }));
  const fetchTheme = async (path: RequestInfo | URL) => {
    if (path === '/themes/manifest.json') return Response.json({ themes });
    if (path === '/slow') return load();
    return Response.json({ ...defaultTheme, name: String(path) });
  };
  spyOn(globalThis, 'fetch').mockImplementation(Object.assign(fetchTheme, { preconnect: () => {} }));
  root = createRoot(document.createElement('div'));
  await act(async () => root.render(<ThemeProvider>{null}</ThemeProvider>));
  expect(applyTheme.mock.calls.at(-1)?.[0].name).toBe('/original');
  return defaultTheme;
}

async function select(id: string) {
  await act(async () => store.getState().setTheme(id));
}

it('restores the applied selection after failure and retries the same theme immediately', async () => {
  const load = mock(async (): Promise<Response> => { throw new Error('offline'); });
  const theme = await mount(load);
  spyOn(console, 'error').mockImplementation(() => {});
  await select('latest');
  await select('slow');
  expect(store.getState().activeThemeId).toBe('latest');
  load.mockResolvedValue(Response.json({ ...theme, name: 'retry' }));
  await select('slow');
  expect(load).toHaveBeenCalledTimes(2);
  expect(applyTheme.mock.calls.at(-1)?.[0].name).toBe('retry');
});

for (const outcome of ['success', 'failure']) {
  it(`ignores a stale ${outcome} after a newer selection`, async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    const theme = await mount(() => pending);
    await select('slow');
    await select('latest');
    applyTheme.mockClear();
    await act(async () => {
      finish(outcome === 'success' ? Response.json(theme) : new Response('invalid'));
    });
    expect(store.getState().activeThemeId).toBe('latest');
    expect(applyTheme).not.toHaveBeenCalled();
  });
}

it('keeps the second request active when the same theme is selected again', async () => {
  let finish!: (response: Response) => void;
  const first = new Promise<Response>(resolve => { finish = resolve; });
  const load = mock(() => first);
  const theme = await mount(load);
  await select('slow');
  await select('original');
  load.mockResolvedValue(Response.json({ ...theme, name: 'second' }));
  await select('slow');
  await act(async () => {
    finish(Response.json({ ...theme, name: 'first' }));
  });
  expect(applyTheme.mock.calls.at(-1)?.[0].name).toBe('second');
});
