import { expect, it } from 'bun:test';
import { macroServerContract as contract } from '../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import type { Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import active from '../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-mandate-read-active.json';
import launch from '../../contracts/macro-pilot/v2/macro-server/fixtures/launch/valid/request-run-launch.json';
import applied from '../../contracts/macro-pilot/v2/macro-server/fixtures/launch/valid/response-run-launch.json';
import rejected from '../../contracts/macro-pilot/v2/macro-server/fixtures/launch/valid/response-run-launch-rejected.json';
import pending from '../../contracts/macro-pilot/v2/macro-server/fixtures/launch/valid/response-operation-read-launch-pending.json';
import unknown from '../../contracts/macro-pilot/v2/macro-server/fixtures/launch/valid/response-operation-read-launch-unknown.json';
import busy from '../../contracts/macro-pilot/v2/macro-server/fixtures/launch/valid/error-launch-deployment-busy.json';
import { database, observed, serverExample } from '../services/operateServerInbox.testSupport';
import { interruptedDelivery } from '../services/macroPilot/serverSession.testSupport';
import { selectOperateServerRows } from '../services/operateServerInbox';
import type { MandatePort } from '../services/operateMandates';
import { createOperateServerInboxStore } from './operateServerInboxStore';
import { serverTarget } from '../services/operateServerSelection';
import { serverTask } from '../services/operateAgent/server';
import { actionTools, decision, type Proposal } from '../services/operateAgent/actions';
import { invalidTool, taskMcp } from '../services/operateAgent/task';

function setup(storage = database()) {
  const { current: [binding], reads: [{ snapshot }] } = serverExample();
  const item = snapshot.deployments[0];
  const calls: Wire[] = [];
  const server = { submit: applied as Wire | null, read: applied as Wire | null, alter: (_receipt: Wire) => {},
    beforeSend: () => {}, now: observed };
  const mandates: MandatePort = {
    contract, usage: 'personal', permissions: snapshot.rights.permissions, isCurrent: () => true,
    capabilities: ['macro-server-launch-1', 'macro-server-receipts-1', 'macro-server-mandates-1'],
    async relay() { throw new Error('unexpected relay call'); },
    async sealed(request) {
      if (request.operation === 'mandate.read') return { ...active, request_id: request.request_id,
        result: { ...active.result, mandate: { ...active.result.mandate,
          deployment_id: item.deployment_id, deployment_revision: item.revision } } };
      calls.push(request);
      const submit = request.operation === 'run.launch';
      if (submit) server.beforeSend();
      const response = structuredClone(submit ? server.submit : server.read);
      if (!response) throw new Error('lost');
      if (response.result) {
        const { receipt } = response.result;
        receipt.operation_id = request.body.operation_id;
        receipt.parameters_sha256 = contract.parametersDigest(calls[0]);
        if (receipt.result) receipt.result.deployment_revision = calls[0].body.expected_revision;
        if (submit) response.result.replayed = false;
        else delete response.result.replayed;
        server.alter(receipt);
      }
      return { ...response, operation: request.operation, request_id: request.request_id };
    },
  };
  function open(store = createOperateServerInboxStore(() => server.now, storage)) {
    const stream = store.connect({ binding, mandates, read: async () => structuredClone(snapshot), async syncRevocations() {} });
    const row = () => {
      const first = selectOperateServerRows(store.inbox.getState(), {}, server.now)[0];
      if (first?.kind !== 'deployment') throw new Error('Missing deployment');
      return first;
    };
    return { stream, row, store };
  }
  return { ...open(), open, server, calls, mandates, item, snapshot, binding, storage };
}

it('uses the same launch journal from a task turn and only reads the lost receipt after reopening', async () => {
  const { stream, row, store, server, calls, open } = setup();
  server.submit = server.read = null;
  await stream.refresh();
  const target = serverTarget(row());
  const read = () => serverTask({ stream, inbox: store.inbox, watch: () => () => {} }, target, observed);
  const task = read()!;
  const proposals: Proposal[] = [];
  const mcp = taskMcp(actionTools(task, p => proposals.push(p)), read, task.scope, new AbortController().signal);
  const launch = 'mcp__macro_operate__propose_launch';
  expect(await mcp.onToolCall(launch, { approved: true })).toEqual(invalidTool);
  expect(await mcp.onToolCall(launch, {})).toMatchObject({ kind: 'interrupt' });
  expect(await mcp.onToolCall(launch, {})).toEqual(invalidTool);
  expect(calls).toHaveLength(0);
  const confirm = decision(read, task.scope, proposals[0]);
  expect(await Promise.all([confirm(true), confirm(true)])).toEqual(['unconfirmed', 'changed']);
  expect(read()?.commands?.some(c => c.kind === 'launch')).toBe(false);
  stream.close();
  const next = open();
  await next.stream.refresh();
  const reopened = () => serverTask({ stream: next.stream, inbox: next.store.inbox, watch: () => () => {} }, target, observed);
  server.read = applied;
  const recovery = taskMcp(actionTools(reopened()!, () => { throw new Error('unexpected proposal'); }),
    reopened, task.scope, new AbortController().signal);
  expect(await recovery.onToolCall('mcp__macro_operate__check_launch_receipt', {})).toMatchObject({ result: 'confirmed' });
  expect(reopened()?.launch).toEqual({ state: 'applied', runId: 'run-0001' });
  expect(calls.filter(c => c.operation === 'run.launch')).toHaveLength(1);
  expect(calls.slice(1).every(c => c.operation === 'operation.read' && c.body.operation_id === calls[0].body.operation_id)).toBe(true);
});

it('persists before sending, seals only the displayed revision once and leaves the schedule alone', async () => {
  const { stream, row, server, storage, item, calls } = setup();
  item.schedule = { nextAtMs: observed + 60000, timeZone: 'UTC' };
  let saved = '';
  server.beforeSend = () => { saved = [...storage.values.values()][0]; };
  await stream.refresh();
  const old = row();
  const first = stream.launch(old);
  expect(row().canLaunch).toBe(false);
  expect(await stream.launch(old)).toBe(false);
  expect(await first).toBe(true);
  expect(await stream.launch(old)).toBe(false);
  expect(calls).toEqual([{ ...launch, request_id: expect.any(String),
    body: { ...launch.body, operation_id: expect.any(String) } }]);
  expect(JSON.parse(saved).entries[0].attempts).toEqual([{ request: calls[0], response: null }]);
  expect(row()).toMatchObject({ schedule: item.schedule, launch: { state: 'applied', runId: 'run-0001' } });
});

it('only reads after loss, conflict or transient errors, even after not_found and a session change', async () => {
  for (const submit of [null, { code: 'operation_conflict', retryable: false }, { code: 'unavailable', retryable: true }]) {
    const { stream, row, server, calls, open, binding, snapshot, item } = setup();
    const { active_run_id: _, ...error } = busy;
    server.submit = submit && { ...error, ...submit };
    server.read = { ...error, code: 'not_found' };
    await stream.refresh();
    expect(await stream.launch(row())).toBe(false);
    expect(row()).toMatchObject({ canLaunch: false, canReadLaunchReceipt: true, launch: { state: 'uncertain' } });
    stream.close();
    snapshot.rights.session_id = binding.session_id = 'session-alice-02';
    item.state = 'suspended';
    item.revision++;
    const next = open();
    server.read = pending;
    await next.stream.refresh();
    expect(next.row().launch?.state).toBe('pending');
    server.read = unknown;
    await next.stream.launchReceipt(next.row());
    expect(next.row().launch?.state).toBe('unknown');
    expect(await next.stream.launch(next.row())).toBe(false);
    server.read = applied;
    expect(await next.stream.launchReceipt(next.row())).toBe(true);
    expect(next.row().canLaunch).toBe(false);
    expect(calls.map(c => c.operation)).toEqual(['run.launch', ...Array(4).fill('operation.read')]);
    for (const read of calls.slice(1)) expect(read.body).toEqual({ operation: 'run.launch', operation_id: calls[0].body.operation_id });
  }
});

it('requires both capabilities, personal usage, live grants and a current eligible deployment', async () => {
  for (const change of [
    ({ mandates }: ReturnType<typeof setup>) => { mandates.usage = 'invited'; },
    ({ mandates }: ReturnType<typeof setup>) => { delete mandates.usage; },
    ({ mandates }: ReturnType<typeof setup>) => { mandates.capabilities = mandates.capabilities.slice(1); },
    ({ mandates }: ReturnType<typeof setup>) => { mandates.capabilities = mandates.capabilities.filter(c => !c.includes('receipts')); },
    ({ mandates }: ReturnType<typeof setup>) => { mandates.permissions = ['deployments.read']; },
    ({ snapshot }: ReturnType<typeof setup>) => { snapshot.rights.permissions = ['deployments.read']; },
    ({ item }: ReturnType<typeof setup>) => { item.activeRunId = 'running'; },
    ({ item }: ReturnType<typeof setup>) => { item.revocation = 'pending'; },
    ({ item }: ReturnType<typeof setup>) => { item.state = 'suspended'; },
    ({ server }: ReturnType<typeof setup>) => { server.now += 1000; },
  ]) {
    const ctx = setup();
    change(ctx);
    await ctx.stream.refresh();
    expect(ctx.row().canLaunch).toBe(false);
    expect(await ctx.stream.launch(ctx.row())).toBe(false);
    expect(ctx.calls).toEqual([]);
  }
});

it('rejects a stale command even when the new deployment and mandate agree', async () => {
  const { stream, row, item, calls } = setup();
  await stream.refresh();
  const old = row();
  item.revision++;
  await stream.refresh();
  expect(await stream.launch(old)).toBe(false);
  expect(calls).toEqual([]);
  expect(await stream.launch(row())).toBe(true);
  expect(calls[0].body.expected_revision).toBe(2);
});

it('closes on a competing journal write before sending', async () => {
  const { open, calls } = setup();
  const first = open();
  await first.stream.refresh();
  const other = open();
  await other.stream.refresh();
  await first.stream.launch(first.row());
  expect(await other.stream.launch(other.row())).toBe(false);
  expect(other.store.inbox.getState().reads).toEqual([]);
  expect(calls).toHaveLength(1);
});

it('keeps mismatched receipts unresolved and hides run identifiers without runs.read', async () => {
  for (const change of [{ actor: { ...applied.result.receipt.actor, device_id: 'other-device' } },
    { result: { ...applied.result.receipt.result, deployment_revision: 2 } }, { parameters_sha256: 'a'.repeat(64) }]) {
    const { stream, row, server, snapshot } = setup();
    server.alter = receipt => Object.assign(receipt, change);
    await stream.refresh();
    expect(await stream.launch(row())).toBe(false);
    expect(row().canLaunch).toBe(false);
    snapshot.rights.permissions = ['deployments.read', 'runs.launch'];
    server.alter = () => {};
    await stream.refresh();
    expect(row().launch?.state).toBe('applied');
    expect(row().launch?.runId).toBeUndefined();
    snapshot.rights.permissions = ['deployments.read'];
    await stream.refresh();
    expect(row().launch).toBeUndefined();
  }
});

it('allows a new explicit operation only after a definitive outcome', async () => {
  const { stream, row, server, calls } = setup();
  await stream.refresh();
  server.submit = busy;
  expect(await stream.launch(row())).toBe(false);
  expect(row()).toMatchObject({ canLaunch: true, launch: { state: 'busy', runId: busy.active_run_id } });
  server.submit = rejected;
  expect(await stream.launch(row())).toBe(false);
  expect(row()).toMatchObject({ canLaunch: true, launch: { state: 'rejected' } });
  server.submit = applied;
  expect(await stream.launch(row())).toBe(true);
  expect(new Set(calls.map(c => c.body.operation_id)).size).toBe(3);
});

it('rechecks live grants after persistence and clears a reservation that never reached the transport', async () => {
  const other = setup();
  other.item.deployment_id = 'deployment-other';
  other.server.submit = other.server.read = null;
  await other.stream.refresh();
  await other.stream.launch(other.row());
  expect(other.row().launch?.state).toBe('uncertain');
  const before = [...other.storage.values];

  const { stream, row, calls, mandates, open } = setup(other.storage);
  await stream.refresh();
  const permissions = mandates.permissions;
  const result = stream.launch(row());
  mandates.permissions = ['deployments.read'];
  expect(await result).toBe(false);
  mandates.permissions = permissions;
  const next = open();
  await next.stream.refresh();
  expect(next.row().canLaunch).toBe(true);
  expect(calls).toEqual([]);
  expect([...other.storage.values]).toEqual(before);
});

it('withdraws a launch disconnected during persistence before another session restores the journal', async () => {
  const { stream, store, row, storage, server, calls, binding, snapshot, open } = setup();
  const { active_run_id: _, ...error } = busy;
  server.read = { ...error, code: 'not_found' };
  await stream.refresh();
  const saving = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const write = storage.dbCompareAndSwapAppSetting;
  storage.dbCompareAndSwapAppSetting = async params => {
    saving.resolve();
    await resume.promise;
    // Let a racing refresh read the first write if it doesn't wait for the withdrawal.
    if (params.expectedValueJson !== null) await new Promise(resolve => setTimeout(resolve, 0));
    return write(params);
  };
  const submission = stream.launch(row());
  await saving.promise;
  const operationId = row().launch!.operationId;
  stream.close();
  snapshot.rights.session_id = binding.session_id = 'session-alice-02';
  const rebound = open(store);
  const refresh = rebound.stream.refresh();
  resume.resolve();
  expect(await submission).toBe(false);
  expect(await refresh).toBe(true);
  expect(rebound.row().canLaunch).toBe(true);
  const next = open();
  await next.stream.refresh();
  expect(next.row().launch).toBeUndefined();
  expect(calls).toEqual([]);
  server.alter = receipt => { receipt.actor.session_id = binding.session_id; };
  expect(await next.stream.launch(next.row())).toBe(true);
  expect(calls.map(call => call.operation)).toEqual(['run.launch']);
  expect(calls[0].body.operation_id).not.toBe(operationId);
});

for (const at of ['deviceKey', 'send'] as const) {
  it(`restores only a possibly dispatched launch after disconnect during ${at}`, async () => {
    const { stream, store, row, storage, server, calls, binding, snapshot, open, mandates } = setup();
    const { active_run_id: _, ...error } = busy;
    server.read = { ...error, code: 'not_found' };
    await stream.refresh();
    const delivery = interruptedDelivery(at);
    const sealed = mandates.sealed;
    mandates.sealed = delivery.sealed;
    const submission = stream.launch(row());
    await delivery.paused;
    const operationId = row().launch!.operationId;
    expect([...storage.values.values()][0]).toContain(operationId);
    stream.close();
    snapshot.rights.session_id = binding.session_id = 'session-alice-02';
    mandates.sealed = sealed;
    const rebound = open(store);
    const refresh = rebound.stream.refresh();
    // A dispatched operation can already be looked up while its reply is outstanding.
    if (at === 'send') await refresh;
    else await new Promise(resolve => setTimeout(resolve, 0));
    delivery.disconnect();
    expect(await submission).toBe(false);
    expect(await refresh).toBe(true);
    expect(delivery.sent.map(message => message.operation)).toEqual(at === 'send' ? ['run.launch'] : []);
    expect(rebound.row().canLaunch).toBe(at === 'deviceKey');
    expect(rebound.row().launch?.operationId).toBe(at === 'send' ? operationId : undefined);
    expect(calls.map(request => request.operation)).toEqual(at === 'send' ? ['operation.read'] : []);
    const restart = open();
    await restart.stream.refresh();
    expect(restart.row().canLaunch).toBe(at === 'deviceKey');
    expect(restart.row().launch?.operationId).toBe(at === 'send' ? operationId : undefined);
  });
}

it('ignores a late reply on loss and reads the original receipt on reconnect', async () => {
  const { stream, row, calls, server } = setup();
  server.beforeSend = () => { stream.lost(); };
  await stream.refresh();
  expect(await stream.launch(row())).toBe(false);
  expect(row()).toMatchObject({ offline: true, canLaunch: false, launch: { state: 'uncertain' } });
  await stream.refresh();
  expect(row().launch?.state).toBe('applied');
  expect(calls.map(c => c.operation)).toEqual(['run.launch', 'operation.read']);
});

it('rejects a corrupt persisted receipt instead of unlocking another launch', async () => {
  const { stream, row, storage, open, calls } = setup();
  await stream.refresh();
  await stream.launch(row());
  const [key, json] = [...storage.values][0];
  const data = JSON.parse(json);
  data.entries[0].attempts[0].response.result.receipt.actor.session_id = 'session-foreign';
  storage.values.set(key, JSON.stringify(data));
  const next = open();
  expect(await next.stream.refresh()).toBe(false);
  expect(next.store.inbox.getState().reads).toEqual([]);
  expect(calls).toHaveLength(1);
});
