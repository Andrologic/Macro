import { expect, it } from 'bun:test';
import { macroServerContract as contract } from '../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import type { Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import question from '../../contracts/macro-pilot/v2/macro-server/fixtures/control/valid/response-question-answer.json';
import approval from '../../contracts/macro-pilot/v2/macro-server/fixtures/control/valid/response-approval-accept.json';
import stop from '../../contracts/macro-pilot/v2/macro-server/fixtures/control/valid/response-operation-read-stop.json';
import pending from '../../contracts/macro-pilot/v2/macro-server/fixtures/control/valid/response-run-stop-pending.json';
import unsupported from '../../contracts/macro-pilot/v2/macro-server/fixtures/control/valid/error-answer-unsupported.json';
import { database, observed, serverExample } from '../services/operateServerInbox.testSupport';
import { selectOperateServerRows } from '../services/operateServerInbox';
import type { MandatePort } from '../services/operateMandates';
import { createOperateServerInboxStore } from './operateServerInboxStore';

function setup() {
  const { current: [binding], reads: [{ snapshot }] } = serverExample(
    ['server.read', 'runs.read', 'runs.stop', 'tools.approve', 'decisions.respond']);
  const storage = database();
  const calls: Wire[] = [];
  const run = snapshot.runs[1];
  run.id = 'run-0001';
  run.requests = [question, approval].map(({ result: { receipt } }, i) => ({
    id: receipt.result.request_id, threadId: receipt.result.thread_id,
    kind: i ? 'approval' : 'question', title: i ? 'Send report?' : 'Which day?',
  }));
  const server = { now: observed, reply: question as Wire | null, alter: (_receipt: Wire) => {}, saved: '' };
  const mandates: MandatePort = {
    contract, usage: 'personal', permissions: snapshot.rights.permissions, isCurrent: () => true,
    capabilities: ['macro-server-stop-1', 'macro-server-decisions-1', 'macro-server-receipts-1'],
    async relay() { throw new Error('unexpected relay call'); },
    async sealed(request) {
      calls.push(request);
      server.saved = [...storage.values.values()].join('');
      const response = structuredClone(server.reply);
      if (!response) throw new Error('lost');
      if (response.result) {
        const { receipt } = response.result;
        receipt.operation_id = request.body.operation_id;
        receipt.parameters_sha256 = contract.parametersDigest(calls.find(c => c.body.operation_id === receipt.operation_id)!);
        if (request.operation === 'operation.read') delete response.result.replayed;
        else response.result.replayed = false;
        server.alter(receipt);
      }
      return { ...response, operation: request.operation, request_id: request.request_id };
    },
  };
  function open() {
    const store = createOperateServerInboxStore(() => server.now, storage);
    const stream = store.connect({ binding, mandates, read: async () => structuredClone(snapshot), async syncRevocations() {} });
    function rows() {
      return selectOperateServerRows(store.inbox.getState(), {}, server.now);
    }
    const active = () => rows().find(row => row.kind === 'run' && row.runId === run.id);
    const requests = () => rows().filter(row => row.kind === 'request');
    return { stream, rows, requests, active, store };
  }
  return { ...open(), open, server, calls, mandates, run, snapshot, binding, storage };
}

it('reserves one salted operation per shared request and stores no answer, title, decision or salt', async () => {
  const { stream, requests, run, calls, storage, server } = setup();
  run.requests = [...run.requests, { ...run.requests[0], threadId: 'thread-other-01' }];
  await stream.refresh();
  const [first, decision, other] = requests();
  const text = 'é'.repeat(8192);
  const sent = stream.answer(first, { kind: 'text', text });
  expect(await stream.answer(other, { kind: 'decline' })).toBe(false);
  expect(await sent).toBe(true);
  expect(server.saved).toContain(calls[0].body.operation_id);
  expect(requests()[2].canRespond).toBe(false);
  server.reply = approval;
  expect(await stream.answer(decision, { kind: 'accept' })).toBe(true);
  expect(calls.map(c => c.operation)).toEqual(['question.answer', 'approval.resolve']);
  expect(calls[0].body).toMatchObject({ ...question.result.receipt.result, answer: { kind: 'text', text } });
  expect(calls[1].body.answer).toEqual({ kind: 'accept' });
  expect(calls[0].body.answer_salt).not.toBe(calls[1].body.answer_salt);
  const saved = [...storage.values.values()].join('');
  for (const c of calls) {
    expect(contract.validateMessage(c).valid).toBe(true);
    expect(saved).toContain(contract.parametersDigest(c));
    expect(saved).not.toContain(c.body.answer_salt);
  }
  for (const value of ['é', 'Which day?', 'accept', 'answer_salt', '"answer"']) expect(saved).not.toContain(value);
});

it('recovers by reading only, even after removal and session change, and verifies actor, digest and target', async () => {
  const { stream, requests, run, calls, server, binding, snapshot, open } = setup();
  server.reply = null;
  await stream.refresh();
  expect(await stream.answer(requests()[0], { kind: 'decline' })).toBe(false);
  stream.close();
  run.requests = [];
  binding.session_id = snapshot.rights.session_id = 'session-alice-02';
  server.reply = question;
  const next = open();
  server.alter = receipt => { receipt.actor.session_id = binding.session_id; };
  await next.stream.refresh();
  const row = () => next.rows().find(r => r.kind === 'receipt')!;
  expect(row().control.state).toBe('uncertain');
  server.alter = receipt => { receipt.parameters_sha256 = '0'.repeat(64); };
  expect(await next.stream.controlReceipt(row())).toBe(false);
  server.alter = receipt => { receipt.result.thread_id = 'thread-other-01'; };
  expect(await next.stream.controlReceipt(row())).toBe(false);
  server.alter = () => {};
  expect(await next.stream.controlReceipt(row())).toBe(true);
  expect(row().control.state).toBe('applied');
  expect(calls.slice(1).length).toBe(5);
  for (const call of calls.slice(1)) {
    expect(call.operation).toBe('operation.read');
    expect(call.body).toEqual({ operation: 'question.answer', operation_id: calls[0].body.operation_id });
  }
});

it('requires a current personal grant, capability, receipt support and a fresh live row', async () => {
  for (const change of [
    ({ mandates }: ReturnType<typeof setup>) => { mandates.usage = 'invited'; },
    ({ mandates }: ReturnType<typeof setup>) => { mandates.capabilities = ['macro-server-stop-1']; },
    ({ mandates }: ReturnType<typeof setup>) => { mandates.capabilities = ['macro-server-receipts-1']; },
    ({ mandates }: ReturnType<typeof setup>) => { mandates.permissions = ['runs.read']; },
    ({ server }: ReturnType<typeof setup>) => { server.now += 300000; },
    ({ server }: ReturnType<typeof setup>) => { server.now--; },
    ({ stream }: ReturnType<typeof setup>) => { stream.lost(); },
  ]) {
    const test = setup();
    await test.stream.refresh();
    const row = test.active()!;
    if (row.kind !== 'run') throw new Error('missing run');
    change(test);
    expect(await test.stream.stop(row)).toBe(false);
    expect(test.calls).toHaveLength(0);
  }
});

it('keeps pending stops unconfirmed and rejects concurrent reservations from another window', async () => {
  const { stream, active, server, open, calls } = setup();
  const second = open();
  await Promise.all([stream.refresh(), second.stream.refresh()]);
  const row = active()!;
  const other = second.active()!;
  if (row.kind !== 'run' || other.kind !== 'run') throw new Error('missing run');
  server.reply = pending;
  expect(await stream.stop(row)).toBe(false);
  expect(active()).toMatchObject({ control: { state: 'pending' }, canStop: false, canReadControl: true });
  expect(await second.stream.stop(other)).toBe(false);
  expect(calls).toHaveLength(1);
  server.reply = stop;
  await stream.refresh();
  expect(active()).toMatchObject({ control: { state: 'applied' }, canStop: false });
});

it('rejects invalid text and hidden approvals, allows explicit refusals and explains unsupported responses', async () => {
  const { stream, requests, server, calls, run } = setup();
  run.requests[1].title = null;
  await stream.refresh();
  for (const text of [' ', 'é'.repeat(8193)]) expect(await stream.answer(requests()[0], { kind: 'text', text })).toBe(false);
  expect(await stream.answer(requests()[0], { kind: 'accept' })).toBe(false);
  expect(await stream.answer(requests()[1], { kind: 'accept' })).toBe(false);
  expect(calls).toHaveLength(0);
  server.reply = unsupported;
  expect(await stream.answer(requests()[0], { kind: 'text', text: 'Monday' })).toBe(false);
  expect(requests()[0]).toMatchObject({ control: { state: 'unsupported' }, canRespond: true });
  server.reply = approval;
  expect(await stream.answer(requests()[1], { kind: 'refuse' })).toBe(true);
  expect(calls[1].body.answer).toEqual({ kind: 'refuse' });
});

it('withdraws an unsent reservation when the observation expires during CAS', async () => {
  const { stream, requests, calls, server, storage } = setup();
  const write = storage.dbCompareAndSwapAppSetting;
  storage.dbCompareAndSwapAppSetting = async args => {
    server.now = observed + 300000;
    return write(args);
  };
  await stream.refresh();
  expect(await stream.answer(requests()[0], { kind: 'decline' })).toBe(false);
  expect(calls).toHaveLength(0);
  expect(requests()[0].canRespond).toBe(false);
  expect(JSON.parse([...storage.values.values()][0]).entries).toEqual([]);
});

it('refreshes a stale request without claiming that the answer was accepted', async () => {
  const { stream, requests, calls, server, run, rows } = setup();
  await stream.refresh();
  server.reply = { ...unsupported, code: 'stale_revision' };
  run.requests = [];
  expect(await stream.answer(requests()[0], { kind: 'decline' })).toBe(false);
  expect(calls).toHaveLength(1);
  expect(requests()).toHaveLength(0);
  expect(rows().find(row => row.kind === 'receipt')?.control.state).toBe('stale');
});

it('reopens a request whose text the engine refused after recording it', async () => {
  const { stream, requests, server, calls } = setup();
  await stream.refresh();
  server.alter = receipt => { Object.assign(receipt, { state: 'rejected', result: null, failure: 'validation_failed' }); };
  expect(await stream.answer(requests()[0], { kind: 'text', text: 'Lu' })).toBe(false);
  expect(requests()[0]).toMatchObject({ control: { state: 'unsupported' }, canRespond: true });
  server.alter = () => {};
  expect(await stream.answer(requests()[0], { kind: 'text', text: 'Lundi' })).toBe(true);
  expect(calls.map(call => call.operation)).toEqual(['question.answer', 'question.answer']);
  expect(calls[0].body.operation_id).not.toBe(calls[1].body.operation_id);
});

it('keeps a request closed when another answer or a deadline came first', async () => {
  const { stream, requests, server } = setup();
  await stream.refresh();
  server.alter = receipt => { Object.assign(receipt, { state: 'rejected', result: null, failure: 'stale_revision' }); };
  expect(await stream.answer(requests()[0], { kind: 'text', text: 'Lundi' })).toBe(false);
  expect(requests()[0]).toMatchObject({ control: { state: 'rejected' }, canRespond: false });
});

it('offers a new answer after a restart only once the server denies any trace of the lost one', async () => {
  const { stream, requests, server, calls, open } = setup();
  await stream.refresh();
  server.reply = null;
  expect(await stream.answer(requests()[0], { kind: 'text', text: 'Lundi' })).toBe(false);
  expect(requests()[0]).toMatchObject({ control: { state: 'uncertain' }, canRespond: false });
  stream.close();
  const next = open();
  await next.stream.refresh();
  expect(next.requests()[0].canRespond).toBe(false);
  server.reply = { ...unsupported, code: 'not_found' };
  await next.stream.refresh();
  expect(next.requests()[0]).toMatchObject({ control: { state: 'missing' }, canRespond: true });
  // Nothing is sent again without the person.
  expect(calls.filter(call => call.operation === 'question.answer')).toHaveLength(1);
  // The denial is not kept: a late receipt still wins at the next reading.
  expect(server.saved).toContain('uncertain');
  server.reply = question;
  await next.stream.refresh();
  expect(next.requests()[0]).toMatchObject({ control: { state: 'applied' }, canRespond: false });
});
