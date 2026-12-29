import { interruptedDelivery } from '../services/macroPilot/serverSession.testSupport';
import { expect, it } from 'bun:test';
import { macroServerContract as contract } from '../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import type { Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import active from '../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-mandate-read-active.json';
import daily from '../../contracts/macro-pilot/v2/macro-server/fixtures/schedule/valid/response-schedule-create-daily.json';
import suspended from '../../contracts/macro-pilot/v2/macro-server/fixtures/lifecycle/valid/response-deployment-suspend.json';
import resumed from '../../contracts/macro-pilot/v2/macro-server/fixtures/lifecycle/valid/response-deployment-resume.json';
import cleared from '../../contracts/macro-pilot/v2/macro-server/fixtures/lifecycle/valid/response-schedule-clear.json';
import { database, serverExample } from '../services/operateServerInbox.testSupport';
import { selectOperateServerRows } from '../services/operateServerInbox';
import type { LifecycleOperation } from '../services/operateLifecycle';
import type { MandatePort } from '../services/operateMandates';
import { createOperateServerInboxStore } from './operateServerInboxStore';

const examples: Record<string, Wire> = { 'deployment.suspend': suspended, 'deployment.resume': resumed, 'schedule.clear': cleared,
  'schedule.create': daily };
const start = Date.parse(daily.result.receipt.recorded_at);
const next = { nextAtMs: daily.result.receipt.result.first_at_ms, timeZone: 'Europe/Paris' };

/** A server that applies each operation once, to the state that the next inventory gives. */
function setup(storage: ReturnType<typeof database> | null = null) {
  const { current: [binding], reads: [{ snapshot }] } = serverExample();
  const item = snapshot.deployments[0];
  item.schedule = next;
  const calls: Wire[] = [];
  const receipts = new Map<string, Wire>();
  const server = { now: start, lose: false, drop: false, offline: false, error: '', alter: (_receipt: Wire) => {} };
  const mandates: MandatePort = {
    contract, usage: 'personal', permissions: snapshot.rights.permissions, isCurrent: () => true,
    capabilities: ['macro-server-lifecycle-1', 'macro-server-schedules-1', 'macro-server-launch-1', 'macro-server-receipts-1', 'macro-server-mandates-1'],
    async relay() { throw new Error('unexpected relay call'); },
    async sealed(request) {
      const { request_id, account_id, instance_id, operation, body } = request;
      if (operation === 'mandate.read') return { ...active, request_id,
        result: { ...active.result, observed_at: new Date(server.now).toISOString(),
          departures: server.now < Date.parse(active.result.mandate.expires_at) ? 'allowed' : 'expired' } };
      calls.push(request);
      const refuse = (code: string) => ({ contract: 'macro-server-1', type: 'error', request_id, account_id, instance_id,
        operation, code, retryable: false });
      if (operation === 'operation.read') {
        if (server.offline) throw new Error('offline');
        const receipt = structuredClone(receipts.get(body.operation_id));
        if (!receipt) return refuse('not_found');
        server.alter(receipt);
        return { contract: 'macro-server-1', type: 'response', request_id, account_id, instance_id, operation, result: { receipt } };
      }
      if (server.drop) throw new Error('never arrived');
      if (server.error) return refuse(server.error);
      const replayed = receipts.has(body.operation_id);
      if (!replayed) {
        const at = new Date(server.now).toISOString();
        const receipt = { ...structuredClone(examples[operation].result.receipt), operation_id: body.operation_id,
          parameters_sha256: contract.parametersDigest(request), recorded_at: at, completed_at: at };
        receipts.set(body.operation_id, receipt);
        if (operation === 'deployment.suspend') item.state = 'suspended';
        if (operation === 'deployment.resume') item.state = 'active';
        if (operation === 'schedule.clear') item.schedule = undefined;
        if (operation === 'schedule.create') item.schedule = next;
        server.now += 1000;
      }
      if (server.lose) throw new Error('lost');
      return { contract: 'macro-server-1', type: 'response', request_id, account_id, instance_id, operation,
        result: { receipt: receipts.get(body.operation_id), replayed } };
    },
  };
  const read = async () => ({ ...structuredClone(snapshot), observedAtMs: server.now });
  function open() {
    const store = createOperateServerInboxStore(() => server.now, storage);
    const stream = store.connect({ binding, mandates, read, async syncRevocations() {} });
    const row = () => {
      const first = selectOperateServerRows(store.inbox.getState(), {}, server.now)[0];
      if (first?.kind !== 'deployment') throw new Error('Missing deployment');
      return first;
    };
    return { stream, row };
  }
  return { ...open(), open, server, calls, mandates, item, snapshot, binding };
}

const sent = (calls: Wire[]) => calls.map(call => call.operation);

it('suspends, resumes and clears the displayed revision, then shows the state the server confirms', async () => {
  const { stream, row, calls } = setup();
  await stream.refresh();
  expect(row()).toMatchObject({ state: 'active', canLaunch: true, lifecycleActions: ['deployment.suspend', 'schedule.clear'] });
  const old = row();
  const pending = stream.changeDeployment(old, 'deployment.suspend');
  expect(row()).toMatchObject({ state: 'active', lifecycleActions: [], lifecycle: { operation: 'deployment.suspend', state: 'sending' } });
  expect(await stream.changeDeployment(old, 'deployment.suspend')).toBe(false);
  expect(await pending).toBe(true);
  expect(calls[0].body).toEqual({ operation_id: expect.any(String), deployment_id: old.deploymentId, expected_revision: old.revision });
  expect(row()).toMatchObject({ state: 'suspended', offline: false, schedule: next, canLaunch: false, canSchedule: false,
    lifecycle: undefined, lifecycleActions: ['deployment.resume', 'schedule.clear'] });
  expect(await stream.changeDeployment(row(), 'deployment.suspend')).toBe(false);
  expect(await stream.changeDeployment(row(), 'deployment.resume')).toBe(true);
  expect(row()).toMatchObject({ state: 'active', schedule: next, canLaunch: true });
  expect(await stream.changeDeployment(row(), 'schedule.clear')).toBe(true);
  expect(row()).toMatchObject({ state: 'active', schedule: undefined, canLaunch: true, canSchedule: true, lifecycleActions: ['deployment.suspend'] });
  expect(sent(calls)).toEqual(['deployment.suspend', 'deployment.resume', 'schedule.clear']);
});

it('lets a schedule be agreed again once its own receipt is superseded by a cleared inventory', async () => {
  for (const elsewhere of [false, true]) {
    const { stream, row, item, server, open } = setup(database());
    item.schedule = undefined;
    await stream.refresh();
    const timing = { firstAtMs: next.nextAtMs, timeZone: next.timeZone };
    expect((await stream.createDaily(row(), timing))?.nextAtMs).toBe(next.nextAtMs);
    await stream.refresh();
    if (elsewhere) {
      item.schedule = undefined;
      server.now += 1000;
      await stream.refresh();
    } else expect(await stream.changeDeployment(row(), 'schedule.clear')).toBe(true);
    expect(row()).toMatchObject({ schedule: undefined, canSchedule: true });
    stream.close();
    const later = open();
    await later.stream.refresh();
    expect(later.row().schedule).toBeUndefined();
    expect((await later.stream.createDaily(later.row(), timing))?.nextAtMs).toBe(next.nextAtMs);
  }
});

it('recovers a lost answer from the receipt after a restart, without sending the command again', async () => {
  const { stream, row, server, calls, open, binding, snapshot } = setup(database());
  await stream.refresh();
  server.lose = server.offline = true;
  expect(await stream.changeDeployment(row(), 'deployment.suspend')).toBe(false);
  expect(row()).toMatchObject({ state: 'active', lifecycleActions: [], canReadLifecycleReceipt: true, canResendLifecycle: false,
    lifecycle: { operation: 'deployment.suspend', state: 'uncertain' } });
  stream.close();
  server.offline = false;
  Object.assign(binding, { session_id: 'session-next', generation: 2 });
  Object.assign(snapshot.rights, { session_id: binding.session_id, generation: 2 });
  const later = open();
  expect(await later.stream.refresh()).toBe(true);
  expect(later.row()).toMatchObject({ state: 'suspended', lifecycle: undefined, lifecycleActions: ['deployment.resume', 'schedule.clear'] });
  expect(sent(calls)).toEqual(['deployment.suspend', 'operation.read', 'operation.read']);
});

it('sends the same operation again only on request, once the server has no receipt', async () => {
  const { stream, row, server, calls } = setup(database());
  await stream.refresh();
  server.drop = true;
  expect(await stream.changeDeployment(row(), 'schedule.clear')).toBe(false);
  expect(row()).toMatchObject({ schedule: next, lifecycle: { state: 'missing' }, canReadLifecycleReceipt: false, canResendLifecycle: true });
  expect(await stream.changeDeployment(row(), 'receipt')).toBe(false);
  await stream.refresh();
  expect(sent(calls)).toEqual(['schedule.clear', 'operation.read', 'operation.read']);
  server.drop = false;
  expect(await stream.changeDeployment(row(), 'resend')).toBe(true);
  expect(calls[3].body).toEqual(calls[0].body);
  expect(calls[3].request_id).not.toBe(calls[0].request_id);
  expect(row()).toMatchObject({ schedule: undefined, lifecycle: undefined });
});

it('ignores a receipt of another effect', async () => {
  for (const change of [{ parameters_sha256: 'a'.repeat(64) }, { result: { ...suspended.result.receipt.result, deployment_revision: 2 } }]) {
    const { stream, row, server } = setup();
    await stream.refresh();
    server.lose = true;
    server.alter = receipt => Object.assign(receipt, change);
    expect(await stream.changeDeployment(row(), 'deployment.suspend')).toBe(false);
    expect(row().lifecycle?.state).toBe('uncertain');
    server.alter = () => {};
    expect(await stream.changeDeployment(row(), 'receipt')).toBe(true);
    expect(row().state).toBe('suspended');
  }
});

it('reads the state again after a stale command and reports a refusal without retrying', async () => {
  const { stream, row, server, calls, item } = setup();
  await stream.refresh();
  item.state = 'suspended';
  server.error = 'stale_revision';
  expect(await stream.changeDeployment(row(), 'deployment.suspend')).toBe(false);
  expect(row()).toMatchObject({ state: 'suspended', lifecycle: { state: 'stale' }, lifecycleActions: ['deployment.resume', 'schedule.clear'] });
  server.error = 'mandate_revoked';
  expect(await stream.changeDeployment(row(), 'deployment.resume')).toBe(false);
  expect(row()).toMatchObject({ state: 'suspended', lifecycle: { operation: 'deployment.resume', state: 'refused' } });
  expect(sent(calls)).toEqual(['deployment.suspend', 'deployment.resume']);
});

it('requires each right, the capability, the receipts and a valid mandate to resume', async () => {
  type Context = ReturnType<typeof setup>;
  const only = (...permissions: string[]) => (ctx: Context) => {
    ctx.mandates.permissions = ctx.snapshot.rights.permissions = ['deployments.read', ...permissions];
  };
  const both: LifecycleOperation[] = ['deployment.resume', 'schedule.clear'];
  for (const [change, expected] of [
    [() => {}, both],
    [only('deployments.activate'), ['deployment.resume']],
    [only('schedules.manage'), ['schedule.clear']],
    [only('deployments.publish'), []],
    [({ mandates }) => { mandates.usage = 'invited'; }, []],
    [({ mandates }) => { mandates.capabilities = mandates.capabilities.filter(name => name !== 'macro-server-lifecycle-1'); }, []],
    [({ mandates }) => { mandates.capabilities = mandates.capabilities.filter(name => name !== 'macro-server-receipts-1'); }, []],
    [({ item }) => { item.revocation = 'pending'; }, []],
    // Clearing only removes departures.
    [({ server }) => { server.now = Date.parse(active.result.mandate.expires_at); }, ['schedule.clear']],
  ] as [(ctx: Context) => void, LifecycleOperation[]][]) {
    const ctx = setup();
    ctx.item.state = 'suspended';
    change(ctx);
    await ctx.stream.refresh();
    const row = ctx.row();
    expect(row.lifecycleActions).toEqual(expected);
    for (const operation of both) if (!expected.includes(operation)) expect(await ctx.stream.changeDeployment(row, operation)).toBe(false);
    ctx.stream.lost();
    for (const operation of both) expect(await ctx.stream.changeDeployment(row, operation)).toBe(false);
    expect(ctx.calls).toEqual([]);
  }
});

it('does not send after a disconnection during the durable write', async () => {
  const { stream, row, calls } = setup(database());
  await stream.refresh();
  const pending = stream.changeDeployment(row(), 'deployment.suspend');
  stream.lost();
  expect(await pending).toBe(false);
  expect(calls).toEqual([]);
  await stream.refresh();
  expect(row()).toMatchObject({ lifecycle: undefined, lifecycleActions: ['deployment.suspend', 'schedule.clear'] });
});

it('blocks departures from stale controls until a missing suspension is resolved', async () => {
  const { stream, row, server, calls, item } = setup(database());
  item.schedule = undefined;
  await stream.refresh();
  const before = row();
  expect(before).toMatchObject({ canLaunch: true, canSchedule: true });
  server.drop = true;
  expect(await stream.changeDeployment(before, 'deployment.suspend')).toBe(false);
  expect(row()).toMatchObject({ lifecycle: { state: 'missing' }, canLaunch: false, canSchedule: false });
  expect(await stream.launch(before)).toBe(false);
  expect(await stream.createDaily(before, { firstAtMs: next.nextAtMs, timeZone: next.timeZone })).toBeUndefined();
  expect(sent(calls)).toEqual(['deployment.suspend', 'operation.read']);
});

it('keeps unresolved changes blocking departures when receipt access is lost', async () => {
  const { stream, row, open, server, calls, item, snapshot, binding, mandates } = setup(database());
  item.schedule = undefined;
  await stream.refresh();
  server.drop = true;
  await stream.changeDeployment(row(), 'deployment.suspend');
  stream.close();
  binding.generation++;
  snapshot.rights.generation = binding.generation;
  mandates.permissions = snapshot.rights.permissions = snapshot.rights.permissions.filter(p => p !== 'deployments.activate');
  const later = open();
  await later.stream.refresh();
  expect(later.row()).toMatchObject({ canLaunch: false, canSchedule: false, lifecycle: undefined });
  expect(await later.stream.launch(later.row())).toBe(false);
  expect(await later.stream.createDaily(later.row(), { firstAtMs: next.nextAtMs, timeZone: next.timeZone })).toBeUndefined();
  expect(sent(calls)).toEqual(['deployment.suspend', 'operation.read']);
});

it('withdraws an unsent suspension before restoring with reduced rights', async () => {
  const { stream, row, open, calls, item, snapshot, binding, mandates } = setup(database());
  item.schedule = undefined;
  await stream.refresh();
  const pending = stream.changeDeployment(row(), 'deployment.suspend');
  stream.close();
  binding.generation++;
  snapshot.rights.generation = binding.generation;
  mandates.permissions = snapshot.rights.permissions = snapshot.rights.permissions.filter(p => p !== 'deployments.activate');
  const later = open();
  const refresh = later.stream.refresh();
  expect(await pending).toBe(false);
  expect(await refresh).toBe(true);
  expect(later.row()).toMatchObject({ lifecycle: undefined, canLaunch: true, canSchedule: true });
  expect(calls).toEqual([]);
});

for (const at of ['deviceKey', 'send'] as const) {
  it(`keeps only possibly sent suspensions on disconnect during ${at}`, async () => {
    const { stream, row, open, item, mandates, calls } = setup(database());
    item.schedule = undefined;
    await stream.refresh();
    const delivery = interruptedDelivery(at);
    const sealed = mandates.sealed;
    mandates.sealed = delivery.sealed;
    const pending = stream.changeDeployment(row(), 'deployment.suspend');
    await delivery.paused;
    stream.close();
    mandates.sealed = sealed;
    const later = open();
    const refresh = later.stream.refresh();
    if (at === 'send') await refresh;
    delivery.disconnect();
    expect(await pending).toBe(false);
    expect(await refresh).toBe(true);
    expect(delivery.sent.map(message => message.operation)).toEqual(at === 'send' ? ['deployment.suspend'] : []);
    expect(sent(calls)).toEqual(at === 'send' ? ['operation.read'] : []);
    expect(later.row()).toMatchObject({ canLaunch: at === 'deviceKey', canSchedule: at === 'deviceKey' });
  });
}

it('keeps a late suspension blocked when only its resend is refused', async () => {
  const { stream, row, server, calls, mandates, item } = setup(database());
  item.schedule = undefined;
  await stream.refresh();
  server.drop = true;
  await stream.changeDeployment(row(), 'deployment.suspend');
  expect(row().lifecycle?.state).toBe('missing');
  server.drop = false;
  await mandates.sealed(calls[0]); // Original delivery arrives after not_found.
  server.error = 'stale_rights';
  server.offline = true;
  expect(await stream.changeDeployment(row(), 'resend')).toBe(false);
  expect(row()).toMatchObject({ canLaunch: false, canSchedule: false, canReadLifecycleReceipt: true });
  server.offline = false;
  expect(await stream.changeDeployment(row(), 'receipt')).toBe(true);
  expect(row()).toMatchObject({ state: 'suspended', lifecycle: undefined });
});
