import { expect, it } from 'bun:test';
import { macroServerContract as contract } from '../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import type { Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import inventory from '../../contracts/macro-pilot/v2/macro-server/fixtures/inventory/valid/response-inventory-read-runs.json';
import first from '../../contracts/macro-pilot/v2/macro-server/fixtures/details/valid/response-run-read-first.json';
import second from '../../contracts/macro-pilot/v2/macro-server/fixtures/details/valid/response-run-read-next.json';
import whole from '../../contracts/macro-pilot/v2/macro-server/fixtures/details/valid/response-run-read.json';
import thread from '../../contracts/macro-pilot/v2/macro-server/fixtures/details/valid/response-run-read-thread.json';
import type { MandatePort } from '../services/operateMandates';
import { appendDetail, type DetailRow } from '../services/operateRunDetail';
import { selectOperateServerRows } from '../services/operateServerInbox';
import { inventoryResult, observed, serverExample } from '../services/operateServerInbox.testSupport';
import { createOperateServerInboxStore } from './operateServerInboxStore';

async function setup(answer: (request: Wire) => Wire | Promise<Wire>, capabilities = ['macro-server-inventory-1', 'macro-server-details-1']) {
  const { rights } = inventory.result;
  const binding = { ...serverExample().current[0], generation: rights.generation };
  const listed = structuredClone(inventory) as Wire;
  const calls: Wire[] = [];
  const port: MandatePort = {
    contract, usage: 'personal', permissions: rights.permissions, capabilities, isCurrent: () => true,
    async relay() { throw new Error('Unexpected Connect request'); },
    async sealed(request) {
      if (request.operation === 'inventory.read') return { ...listed, result: inventoryResult(request, listed.result), request_id: request.request_id };
      calls.push(request);
      return { ...structuredClone(await answer(request)), request_id: request.request_id };
    },
  };
  const { connect, inbox } = createOperateServerInboxStore(() => observed, null);
  const stream = connect({ binding, mandates: port, async syncRevocations() {} });
  expect(await stream.refresh()).toBe(true);
  const rows = () => selectOperateServerRows(inbox.getState(), {}, observed);
  const row = (kind: DetailRow['kind'], id: string) => rows().find((item): item is DetailRow => item.kind === kind && 'runId' in item && item.runId === id)!;
  return { port, stream, calls, listed, row };
}
const { result: _result, ...envelope } = whole;
const refusal = (code: string) => () => ({ ...envelope, type: 'error', code, retryable: code === 'unavailable' });

it('reads pages in order, joins the cut text and addresses a single thread', async () => {
  const { stream, calls, row } = await setup(({ body }) => body.thread_id ? thread : body.cursor ? second : first);
  const run = row('run', 'run-0000');
  expect(run.canReadDetail).toBe(true);
  const one = await stream.readDetail(run, null);
  if (one.state !== 'ready') throw new Error(one.state);
  expect(one.page.next).toEqual({ content_sha256: first.result.content_sha256, part: 0, offset: 30 });
  const two = await stream.readDetail(run, one.page.next);
  if (two.state !== 'ready') throw new Error(two.state);
  const parts = appendDetail(appendDetail([], one.page), two.page);
  expect(parts.map(part => part.text)).toEqual([whole.result.parts[0].text]);
  expect(two.page.next).toMatchObject({ part: 1, offset: 0 });

  const asked = await stream.readDetail(row('request', 'run-0001'), null);
  expect(calls.at(-1)?.body).toEqual({ run_id: 'run-0001', thread_id: 'thread-analyst-01', cursor: null });
  expect(asked).toMatchObject({ state: 'ready', page: { parts: [{ request: { state: 'open' }, section: 'prompt' }, { section: 'choices' }] } });
});

it('tells a deletion, a change and a refused access apart from an outage', async () => {
  for (const [code, state] of [['not_found', 'gone'], ['stale_revision', 'changed'], ['forbidden', 'denied'], ['stale_rights', 'denied'],
    ['resource_limit', 'limit'], ['unavailable', 'failed']] as const) {
    const { stream, row } = await setup(refusal(code));
    expect(await stream.readDetail(row('run', 'run-0000'), null)).toEqual({ state });
  }
  const { stream, row } = await setup(() => { throw new Error('offline'); });
  expect(await stream.readDetail(row('run', 'run-0000'), null)).toEqual({ state: 'failed' });
});

it('rejects an answer about another run, space or version', async () => {
  for (const change of [{ run_id: 'run-0009' }, { space_id: 'space-other-01' }, { next: { part: 9, offset: 0 } }]) {
    const { stream, row } = await setup(() => ({ ...whole, result: { ...whole.result, ...change } }));
    expect(await stream.readDetail(row('run', 'run-0000'), null)).toEqual({ state: 'failed' });
  }
});

it('sends nothing without the capability and drops an answer that arrives after the access or the run is gone', async () => {
  const absent = await setup(() => whole, ['macro-server-inventory-1']);
  expect(absent.row('run', 'run-0000').canReadDetail).toBe(false);
  expect(await absent.stream.readDetail(absent.row('run', 'run-0000'), null)).toEqual({ state: 'denied' });
  expect(absent.calls).toHaveLength(0);

  const reduced = await setup(() => { reduced.port.permissions = ['server.read']; return whole; });
  expect(await reduced.stream.readDetail(reduced.row('run', 'run-0000'), null)).toEqual({ state: 'denied' });

  const deleted = await setup(async () => {
    deleted.listed.result.runs = deleted.listed.result.runs.filter((run: Wire) => run.run_id !== 'run-0000');
    await deleted.stream.refresh();
    return whole;
  });
  const row = deleted.row('run', 'run-0000');
  expect(await deleted.stream.readDetail(row, null)).toEqual({ state: 'gone' });
  expect(await deleted.stream.readDetail(row, null)).toEqual({ state: 'gone' });
  expect(deleted.calls).toHaveLength(1);
});
