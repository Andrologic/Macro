import { afterEach, expect, it } from 'bun:test';
import { act } from 'react';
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

async function mount(answers: DetailResult[]) {
  const example = serverExample();
  example.reads[0].canReadDetail = true;
  const row = selectOperateServerRows(example, {}, observed).find((item): item is DetailRow => item.kind === 'run')!;
  const asked: (DetailCursor | null)[] = [];
  const read = async (_row: DetailRow, cursor: DetailCursor | null) => { asked.push(cursor); return answers.shift()!; };
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const render = (change: Partial<DetailRow> = {}) => act(async () => root!.render(<OperateRunDetail row={{ ...row, ...change } as DetailRow} read={read} />));
  await render();
  const press = (key: string) => act(async () => [...host.querySelectorAll('button')].find(item => item.textContent === text(key))!.click());
  return { asked, press, render };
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
