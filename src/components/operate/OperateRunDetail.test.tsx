import { afterEach, expect, it } from 'bun:test';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import i18n from '../../i18n';
import type { DetailCursor, DetailPart, DetailRequest, DetailResult, DetailRow } from '../../services/operateRunDetail';
import { selectOperateServerRows } from '../../services/operateServerInbox';
import { observed, serverExample } from '../../services/operateServerInbox.testSupport';
import { OperateRunDetail } from './OperateRunDetail';

const text = (key: string, values = {}) => i18n.t(`agsdl.inbox.server.detail.${key}`, { ns: 'agsdl', ...values }) as string;
const next: DetailCursor = { content_sha256: 'a'.repeat(64), part: 0, offset: 6 };
const part = (index: number, section: DetailPart['section'], value: string, request: DetailRequest | null = null): DetailPart =>
  ({ index, section, text: value, redacted: false, request });
const ready = (parts: DetailPart[], following: DetailCursor | null = null): DetailResult =>
  ({ state: 'ready', page: { observedAtMs: observed, parts, next: following } });
const question: DetailRequest = { id: 'ask', threadIds: ['thread-b'], kind: 'approval', state: 'resolved', outcome: 'refused',
  openedAtMs: observed, closedAtMs: observed, withheld: true };

let root: Root | undefined;
let host: HTMLElement;
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; host.remove(); });

async function mount(answers: (DetailResult | Promise<DetailResult>)[], options: { expanded?: boolean; offline?: boolean } = {}) {
  const example = serverExample();
  example.reads[0].canReadDetail = true;
  const row = selectOperateServerRows(example, {}, observed).find((item): item is DetailRow => item.kind === 'run')!;
  const asked: (DetailCursor | null)[] = [];
  const read = async (_row: DetailRow, cursor: DetailCursor | null) => { asked.push(cursor); return answers.shift()!; };
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const render = (change: Partial<DetailRow> = {}) => act(async () => root!.render(
    <StrictMode><OperateRunDetail row={{ ...row, ...change } as DetailRow} read={read} expanded={options.expanded} /></StrictMode>,
  ));
  await render({ offline: !!options.offline });
  const press = (key: string) => act(async () => [...host.querySelectorAll('button')].find(item => item.textContent === text(key))!.click());
  return { asked, press, render, row };
}

it('shows agent text as is, joins pages and explains what stays hidden', async () => {
  const report = '# Rapport\n<img src="https://example.test/x">';
  const { asked, press } = await mount([ready([part(0, 'report', report.slice(0, 6))], next),
    ready([{ ...part(0, 'report', report.slice(6)), redacted: true }, part(1, 'prompt', '', question), part(2, 'comment', 'Trop tôt', question)])]);
  await press('open');
  expect(host.textContent).toContain('# Rapp');
  await press('more');
  expect(asked).toEqual([null, next]);
  expect(host.querySelector('.whitespace-pre-wrap')?.textContent).toBe(report);
  expect(host.querySelector('img')).toBeNull();
  for (const shown of [text('thread', { number: 1 }), text('outcome.refused'), text('noText'), text('withheld'), text('section.comment'), text('redacted')]) {
    expect(host.textContent).toContain(shown);
  }
  await press('close');
  expect(host.textContent).toBe(text('open'));
});

it('starts again after a change, keeps the text during an outage and drops it with a deletion or the access', async () => {
  for (const state of ['gone', 'denied'] as const) {
    const { asked, press } = await mount([ready([part(0, 'report', 'ancien')], next), { state: 'changed' }, ready([part(0, 'report', 'nouveau')], next),
      { state: 'failed' }, { state }]);
    await press('open');
    await press('more');
    expect(asked).toEqual([null, next, null]);
    expect(host.querySelector('.whitespace-pre-wrap')?.textContent).toBe('nouveau');
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(text('changed'));
    await press('more');
    expect(host.textContent).toContain('nouveau');
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(text('failed'));
    await press('refresh');
    expect(host.textContent).not.toContain('nouveau');
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(text(state));
    await act(async () => root!.unmount());
    host.remove();
  }
  await mount([]);
});

it('reads again when the run ends and offers nothing without the right', async () => {
  const { asked, render, press } = await mount([ready([]), ready([part(0, 'report', 'terminé')])]);
  await render({ status: 'active' });
  await press('open');
  expect(host.textContent).toContain(text('empty'));
  await render({ status: 'active', offline: true });
  expect(asked).toHaveLength(1);
  await render({ status: 'succeeded' });
  expect(asked).toHaveLength(2);
  expect(host.textContent).toContain('terminé');
  await render({ canReadDetail: false });
  expect(host.textContent).toBe('');
  await render({ canReadDetail: true });
  expect(host.textContent).toBe(text('open'));
  expect(asked).toHaveLength(2);
});

const reader = (key: string) => i18n.t(`agsdl.inbox.server.reader.${key}`, { ns: 'agsdl' });

it('opens the expanded report once in StrictMode and keeps pagination across inventory refreshes', async () => {
  const { asked, render, press } = await mount([
    ready([part(0, 'report', 'first ')], next),
    ready([part(0, 'report', '<img src="https://example.test/x">')]),
  ], { expanded: true });
  expect(asked).toEqual([null]);
  expect(host.querySelector('[aria-expanded]')).toBeNull();
  expect(host.textContent).toContain('first');
  await render({ offline: true });
  expect(host.textContent).toContain(reader('retained'));
  expect(host.textContent).toContain('first');
  await press('more');
  await render({ observedAtMs: observed + 1 });
  expect(asked).toEqual([null]);
  await press('more');
  expect(asked).toEqual([null, next]);
  expect(host.querySelector('.whitespace-pre-wrap')?.textContent).toBe('first <img src="https://example.test/x">');
  expect(host.querySelector('img')).toBeNull();
});

it('waits for connectivity, retries an interrupted read and never restores content after access loss', async () => {
  let finish!: (result: DetailResult) => void;
  const late = new Promise<DetailResult>(resolve => { finish = resolve; });
  const { asked, render } = await mount([late, ready([part(0, 'report', 'new')])], { expanded: true, offline: true });
  expect(host.textContent).toContain(reader('offline'));
  expect(asked).toHaveLength(0);
  await render();
  expect(host.textContent).toContain(text('loading'));
  await render({ offline: true });
  await act(async () => finish(ready([part(0, 'report', 'stale')])));
  expect(host.textContent).not.toContain('stale');
  await render();
  expect(host.textContent).toContain('new');
  await render({ canReadDetail: false });
  expect(host.textContent).toBe(reader('unavailable'));
  expect(asked).toEqual([null, null]);
});

it('discards late pagination and old pages when the binding or selected run changes', async () => {
  let finish!: (result: DetailResult) => void;
  const late = new Promise<DetailResult>(resolve => { finish = resolve; });
  const { asked, render, press, row } = await mount([
    ready([part(0, 'report', 'previous')], next), late, ready([part(0, 'report', 'renewed')]),
    ready([part(0, 'report', 'different')]), ready([]),
  ], { expanded: true });
  await press('more');
  const binding = { ...row.binding };
  await render({ binding });
  await act(async () => finish({ state: 'changed' }));
  expect(host.textContent).toContain('renewed');
  expect(host.textContent).not.toContain('previous');
  expect(asked).toEqual([null, next, null]);
  await render({ binding, key: 'other', runId: 'other' });
  expect(host.textContent).toContain('different');
  expect(host.textContent).not.toContain('renewed');
  await render({ binding: { ...binding, session_id: 'new-session' }, key: 'other', runId: 'other', status: 'active' });
  expect(host.textContent).toContain(reader('pending'));
  expect(host.textContent).not.toContain('different');
  expect(asked).toEqual([null, next, null, null, null]);
});
