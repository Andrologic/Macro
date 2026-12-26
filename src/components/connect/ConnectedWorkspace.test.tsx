import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import en from '../../i18n/locales/en.json';
import { createConnectConsumerFixture } from '../../../dev/fixtures/connectConsumer';
mock.module('../../i18n/format', () => ({ formatDate: (date: string) => date }));
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, options?: Record<string, string>) => {
  const value = key.split('.').reduce((v: unknown, k) => v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined, en);
  return Object.entries(options ?? {}).reduce((text, [name, item]) => text.replace(`{{${name}}}`, item), typeof value === 'string' ? value : options?.defaultValue ?? key);
} }) }));
const { WorkspaceCenter, RemoteCatalogActions, RemoteWorkspaceProvider, RemoteConversationItem, useConnectedWorkspace, LocalTools } = await import('./ConnectedWorkspace');

function Workspace() {
  const remote = useConnectedWorkspace();
  return <>
    <aside>
      {remote?.rows.map(row => <RemoteConversationItem key={row.id} row={row} />)}
      <RemoteCatalogActions />
    </aside>
    <WorkspaceCenter>Local Chat</WorkspaceCenter>
    <LocalTools>Local tools</LocalTools>
  </>;
}

let root: Root, container: HTMLDivElement;
afterEach(async () => { if (root) await act(async () => root.unmount()); container?.remove(); });
const settle = async (check: () => boolean) => { const end = Date.now() + 5000; while (!check() && Date.now() < end) await act(async () => { await new Promise(done => setTimeout(done, 3)); }); expect(check()).toBe(true); };
async function mount(options: Parameters<typeof createConnectConsumerFixture>[0] = {}) {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  const fixture = createConnectConsumerFixture(options);
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
  const render = (enabled = true, archived = false, localId = 'local') =>
    act(async () => root.render(<StrictMode>
      <RemoteWorkspaceProvider ports={enabled ? fixture.ports : null} archived={archived} localId={localId}>
        <Workspace />
      </RemoteWorkspaceProvider>
    </StrictMode>));
  await render(false);
  expect(fixture.owner()).toBeUndefined();
  await render();
  await settle(() => Boolean(card('Alpha Chat 1') && card('Beta Chat 1')));
  return { fixture, render };
}
function card(text: string) {
  return [...document.querySelectorAll<HTMLButtonElement>('aside button')].find(b => b.textContent?.includes(text))!;
}
async function open(name: string) {
  await act(async () => card(name + ' Chat 1').click());
  await settle(() => document.body.textContent!.includes('instance:' + name.toLowerCase() + ' message'));
}

describe('Connected workspace', () => {
  it('switches between equal IDs without local actions or a dialog and releases subscriptions', async () => {
    const { fixture, render } = await mount();
    expect(fixture.owner()!.diagnostics().targets).toBe(2);
    expect(document.querySelector('[role="dialog"],select')).toBeNull();
    await open('Alpha');
    expect(document.body.textContent).not.toContain('Local tools');
    await open('Beta');
    expect(document.body.textContent).not.toContain('instance:alpha message');
    expect(document.querySelectorAll('img,video,iframe,a[href]')).toHaveLength(0);
    expect(document.body.textContent).toContain('<img src=');
    expect(document.querySelectorAll('[aria-current=true]')).toHaveLength(1);
    expect(fixture.owner()!.diagnostics().subscribers).toBe(3);
    await act(async () => document.querySelector<HTMLButtonElement>('header button')!.click());
    expect(document.activeElement).toBe(card('Beta Chat 1'));
    expect(document.body.textContent).toContain('Local Chat');
    expect(document.body.textContent).toContain('Local tools');
    expect(fixture.owner()!.diagnostics().subscribers).toBe(2);
    await render(false);
    expect(fixture.owner()!.diagnostics()).toMatchObject({ targets: 0, subscribers: 0 });
    expect(fixture.listeners.size).toBe(0);
    expect(card('Alpha Chat 1')).toBeUndefined();
  });
  it('returns to local content on local selection and reloads the remote archive filter', async () => {
    const { fixture, render } = await mount();
    await open('Alpha');
    await render(true, false, 'another-local');
    expect(document.body.textContent).toContain('Local Chat');
    await render(true, true, 'another-local');
    await settle(() => Boolean(card('Alpha Chat 1') && card('Beta Chat 1')));
    const reads = fixture.calls.flatMap(({ dispatch }) => dispatch.kind === 'submit'
      && dispatch.request.operation === 'conversations.catalog' ? [dispatch.request.body] : []);
    expect(reads.slice(-2)).toMatchObject([
      { filter: { archived: 'archived' } }, { filter: { archived: 'archived' } },
    ]);
  });
  it('removes protected DOM when hidden and retires it on account change', async () => {
    const { fixture } = await mount();
    await open('Alpha');
    await act(async () => { Object.defineProperty(document, 'hidden', { configurable: true, value: true }); document.dispatchEvent(new Event('visibilitychange')); });
    expect(document.body.textContent).not.toContain('Alpha Chat 1');
    expect(document.body.textContent).not.toContain('Alpha PC');
    expect(fixture.owner()!.diagnostics().subscribers).toBe(0);
    await act(async () => fixture.changeAccount());
    await act(async () => window.dispatchEvent(new Event('pageshow')));
    expect(fixture.listeners.size).toBe(0);
    expect(document.querySelectorAll('article')).toHaveLength(0);
  });
});

it('keeps B7 RAM passive offline, removes selection/copy paths, and strips protected DOM at authority expiry', async () => {
  let now=0; const timers=new Map<object,{at:number;run():void}>();
  const timer=(run:()=>void,ms:number)=> { const key={}; timers.set(key,{at:now+ms,run}); return ()=> { timers.delete(key); }; };
  const { fixture } = await mount({ authorityLifetimeMs: 30000, monotonicNow:()=>now, timer });
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Alpha Chat 1'))!.click());
  await settle(() => document.body.textContent!.includes('instance:alpha message'));
  const panel = document.querySelector('aside')!;
  const text = document.querySelector('article')!;
  const range = document.createRange(); range.selectNodeContents(text); window.getSelection()!.addRange(range);
  await act(async () => { Object.defineProperty(navigator, 'onLine', { configurable: true, value: false }); window.dispatchEvent(new Event('offline')); });
  expect(document.body.textContent).toContain('instance:alpha message'); expect(document.body.textContent).not.toContain('Alpha PC');
  expect(window.getSelection()!.toString()).toBe('');
  for (const event of ['copy','cut','dragstart']) expect(text.dispatchEvent(new Event(event, { bubbles:true, cancelable:true }))).toBe(false);
  expect(text.dispatchEvent(new KeyboardEvent('keydown', { key:'c', ctrlKey:true, bubbles:true, cancelable:true }))).toBe(false);
  expect([...panel.querySelectorAll<HTMLButtonElement>('button')].filter(b => b.textContent !== 'Close').every(b => b.disabled)).toBe(true);
  expect(document.querySelectorAll('img,video,iframe,a[href]')).toHaveLength(0);
  await act(async () => { now=30000; for(const [key,value] of [...timers]) if(value.at<=now) { timers.delete(key); value.run(); } });
  await settle(() => !document.body.textContent!.includes('instance:alpha message'));
  expect(document.body.textContent).not.toContain('Alpha Chat 1'); expect(document.querySelector('article')).toBeNull();
  expect(document.body.textContent).not.toContain('Local Chat');
  expect(document.body.textContent).not.toContain('Local tools');
  expect(fixture.owner()!.diagnostics().subscribers).toBe(3);
  await act(async () => document.querySelector<HTMLButtonElement>('header button')!.click());
  expect(document.body.textContent).toContain('Local Chat');
  expect(fixture.owner()!.diagnostics().subscribers).toBe(2);
});

it('revalidates a pagehide/pageshow return without visibilitychange and removes the lifecycle listeners', async () => {
  const additions=spyOn(window,'addEventListener'), removals=spyOn(window,'removeEventListener');
  try {
    const {fixture}=await mount({authorityLifetimeMs:30000});
    const before=fixture.calls.filter(c=>c.dispatch.kind==='negotiate').length;
    await act(async ()=>window.dispatchEvent(new Event('pagehide')));
    expect(document.body.textContent).not.toContain('Alpha Chat 1'); expect(document.body.textContent).not.toContain('Alpha PC');
    expect(fixture.owner()!.diagnostics()).toMatchObject({targets:0,subscribers:0});
    await act(async ()=>window.dispatchEvent(new Event('pageshow')));
    await settle(()=>document.body.textContent!.includes('Alpha Chat 1'));
    expect(fixture.calls.filter(c=>c.dispatch.kind==='negotiate')).toHaveLength(before + 2);
    const lifecycleAdded=additions.mock.calls.filter(([type])=>type==='pageshow' || type==='pagehide');
    expect(lifecycleAdded.length).toBeGreaterThan(0);
    await act(async ()=>root.unmount());
    const lifecycleRemoved=removals.mock.calls.filter(([type])=>type==='pageshow' || type==='pagehide');
    expect(lifecycleRemoved).toEqual(lifecycleAdded); expect(fixture.listeners.size).toBe(0);
    const count=fixture.calls.length; window.dispatchEvent(new Event('pageshow')); expect(fixture.calls).toHaveLength(count);
  } finally { additions.mockRestore(); removals.mockRestore(); }
});
