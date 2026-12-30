import { expect, it } from 'bun:test';
import { macroServerContract as contract } from '../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import type { Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import active from '../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-mandate-read-active.json';
import daily from '../../contracts/macro-pilot/v2/macro-server/fixtures/schedule/valid/request-schedule-create-daily.json';
import applied from '../../contracts/macro-pilot/v2/macro-server/fixtures/schedule/valid/response-schedule-create-daily.json';
import repeated from '../../contracts/macro-pilot/v2/macro-server/fixtures/schedule/valid/response-schedule-create-repeated-hour.json';
import lookup from '../../contracts/macro-pilot/v2/macro-server/fixtures/schedule/valid/response-operation-read-schedule.json';
import { database, serverExample } from '../services/operateServerInbox.testSupport';
import { selectOperateServerRows } from '../services/operateServerInbox';
import { localDailyTiming } from '../services/operateSchedules';
import type { MandatePort } from '../services/operateMandates';
import { createOperateServerInboxStore } from './operateServerInboxStore';

const timing = { firstAtMs: daily.body.timing.first_at_ms, timeZone: daily.body.timing.time_zone };
const now = Date.parse(applied.result.receipt.recorded_at);
const expected = { scheduleId: 'schedule-0001', nextAtMs: timing.firstAtMs, timeZone: timing.timeZone };

function setup(storage: ReturnType<typeof database> | null = null) {
  const { current: [binding], reads: [{ snapshot }] } = serverExample();
  snapshot.observedAtMs = now;
  const item = snapshot.deployments[0];
  const calls: Wire[] = [];
  const server = { lose: false, missing: false, offline: false, result: applied.result.receipt.result,
    alter: (_receipt: Wire) => {}, now };
  let original: Wire;
  const mandates: MandatePort = {
    contract, usage: 'personal', permissions: snapshot.rights.permissions, isCurrent: () => true,
    capabilities: ['macro-server-schedules-1', 'macro-server-receipts-1', 'macro-server-mandates-1'],
    async relay() { throw new Error('unexpected relay call'); },
    async sealed(request) {
      if (request.operation === 'mandate.read') return { ...active, request_id: request.request_id,
        result: { ...active.result, observed_at: new Date(now).toISOString() } };
      calls.push(request);
      const submit = request.operation === 'schedule.create';
      if (submit) {
        original = request;
        if (server.lose) throw new Error('lost');
      } else {
        if (server.offline) throw new Error('offline');
        if (server.missing) {
          const { contract, account_id, instance_id, operation, request_id } = request;
          return { contract, account_id, instance_id, operation, request_id, type: 'error', retryable: false, code: 'not_found' };
        }
      }
      const response = structuredClone(submit ? applied : lookup);
      const { receipt } = response.result;
      receipt.operation_id = original.body.operation_id;
      receipt.parameters_sha256 = contract.parametersDigest(original);
      receipt.result = { ...server.result };
      server.alter(receipt);
      return { ...response, request_id: request.request_id };
    },
  };
  const port = { binding, mandates, read: async () => structuredClone(snapshot),
    async syncRevocations() {} };
  function open() {
    const store = createOperateServerInboxStore(() => server.now, storage);
    const stream = store.connect(port);
    const row = () => {
      const first = selectOperateServerRows(store.inbox.getState(), {}, server.now)[0];
      if (first?.kind !== 'deployment') throw new Error('Missing deployment');
      return first;
    };
    return { stream, row };
  }
  return { ...open(), open, server, calls, mandates, item, snapshot, binding };
}

it('uses the next local wall time and the workstation IANA name', () => {
  const today = new Date(2026, 0, 10, 8, 0);
  expect(localDailyTiming(8, 0, today.getTime())).toEqual({
    firstAtMs: new Date(2026, 0, 11, 8, 0).getTime(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  expect(localDailyTiming(24, 0)).toBeUndefined();
});

it('seals one daily request for the displayed revision and never starts a run', async () => {
  const { stream, row, calls } = setup();
  await stream.refresh();
  const old = row();
  expect(old.canSchedule).toBe(true);
  const first = stream.createDaily(old, timing);
  expect(row().canSchedule).toBe(false);
  expect(await stream.createDaily(old, timing)).toBeUndefined();
  expect(await first).toEqual(expected);
  expect(calls).toEqual([{ ...daily, request_id: expect.any(String),
    body: { ...daily.body, operation_id: expect.any(String) } }]);
  await stream.refresh();
  expect(row()).toMatchObject({ schedule: expected, canSchedule: false, canLaunch: false });
  expect(await stream.createDaily(row(), timing)).toBeUndefined();
  expect(calls).toHaveLength(1);
});

it('uses the earlier confirmed instant for a repeated local hour after a lost response', async () => {
  const { stream, server, row, calls } = setup();
  server.lose = true;
  server.result = repeated.result.receipt.result;
  await stream.refresh();
  const firstAtMs = server.result.first_at_ms + 3600000;
  const result = await stream.createDaily(row(), { ...timing, firstAtMs });
  expect(result?.nextAtMs).toBe(server.result.first_at_ms);
  expect(row().schedule).toEqual(result);
  expect(calls.map(c => c.operation)).toEqual(['schedule.create', 'operation.read']);
  expect(calls[1].body).toEqual({ operation: 'schedule.create', operation_id: calls[0].body.operation_id });
});

it('requires a current personal capability, both permissions and eligible deployment', async () => {
  for (const change of [
    ({ mandates }: ReturnType<typeof setup>) => { mandates.usage = 'invited'; },
    ({ mandates }: ReturnType<typeof setup>) => { delete mandates.usage; },
    ({ mandates }: ReturnType<typeof setup>) => { mandates.capabilities = ['macro-server-mandates-1']; },
    ({ mandates }: ReturnType<typeof setup>) => { mandates.permissions = ['deployments.read']; },
    ({ snapshot }: ReturnType<typeof setup>) => { snapshot.rights.permissions = ['deployments.read']; },
    ({ item }: ReturnType<typeof setup>) => { item.state = 'suspended'; },
    ({ item }: ReturnType<typeof setup>) => { item.revocation = 'pending'; },
    ({ item }: ReturnType<typeof setup>) => { item.schedule = expected; },
    ({ server }: ReturnType<typeof setup>) => { server.now = Date.parse(active.result.mandate.expires_at); },
  ]) {
    const ctx = setup();
    change(ctx);
    await ctx.stream.refresh();
    expect(ctx.row().canSchedule).toBe(false);
    expect(await ctx.stream.createDaily(ctx.row(), { ...timing, firstAtMs: now + 86400000 })).toBeUndefined();
    expect(ctx.calls).toEqual([]);
  }
});

it('blocks invalid times, old revisions, offline writes and live capability loss', async () => {
  const { stream, row, calls, mandates } = setup();
  await stream.refresh();
  const old = row();
  for (const invalid of [{ firstAtMs: now }, { timeZone: 'Unknown/Zone' }, { timeZone: '+01:00' }]) {
    expect(await stream.createDaily(old, { ...timing, ...invalid })).toBeUndefined();
  }
  expect(await stream.createDaily({ ...old, revision: 2 }, timing)).toBeUndefined();
  mandates.capabilities = ['macro-server-receipts-1'];
  expect(await stream.createDaily(old, timing)).toBeUndefined();
  stream.lost();
  expect(await stream.createDaily(old, timing)).toBeUndefined();
  expect(calls).toEqual([]);
});

it('does not trust an unrelated receipt or repeat an uncertain mutation', async () => {
  for (const change of [{ actor: { ...applied.result.receipt.actor, device_id: 'other-device' } },
    { parameters_sha256: 'a'.repeat(64) }, { result: { ...applied.result.receipt.result, deployment_revision: 2 } },
    { result: { ...applied.result.receipt.result, first_at_ms: timing.firstAtMs + 1 } }]) {
    const { stream, server, row, calls } = setup();
    server.lose = true;
    server.alter = receipt => Object.assign(receipt, change);
    await stream.refresh();
    expect(await stream.createDaily(row(), timing)).toBeUndefined();
    expect(row().schedule).toBeUndefined();
    expect(await stream.resendSchedule(row())).toBeUndefined();
    server.alter = () => {};
    expect(await stream.scheduleReceipt(row())).toEqual(expected);
    expect(calls.map(c => c.operation)).toEqual(['schedule.create', 'operation.read', 'operation.read']);
  }
});

it('resends only after not_found with a fresh request and unchanged operation and timing', async () => {
  const { stream, server, row, calls } = setup();
  server.lose = server.missing = true;
  await stream.refresh();
  expect(await stream.createDaily(row(), timing)).toBeUndefined();
  const missing = row();
  expect(missing.scheduleRecovery).toEqual({ ...timing, requestId: calls[0].request_id, action: 'resend' });
  expect(await stream.createDaily(missing, timing)).toBeUndefined();
  expect(await stream.resendSchedule({ ...missing, scheduleRecovery: { ...missing.scheduleRecovery!, timeZone: 'UTC' } })).toBeUndefined();
  const retry = stream.resendSchedule(missing);
  expect(row().scheduleRecovery).toBeUndefined();
  expect(await stream.resendSchedule(missing)).toBeUndefined();
  expect(await retry).toBeUndefined();
  expect(await stream.resendSchedule(missing)).toBeUndefined();
  server.lose = false;
  expect(await stream.resendSchedule(row())).toEqual(expected);
  expect(calls[2].body).toEqual(calls[0].body);
  expect(calls[2].request_id).not.toBe(calls[0].request_id);
  expect(await stream.resendSchedule(row())).toBeUndefined();
  expect(calls[4].body).toEqual(calls[0].body);
  expect(calls).toHaveLength(5);
});

it('requires new consent when the first instant passes and rejects stale confirmations', async () => {
  const { stream, server, row, calls } = setup();
  server.lose = server.missing = true;
  await stream.refresh();
  const initial = row();
  await stream.createDaily(initial, { ...timing, firstAtMs: now + 60_000 });
  const resend = row();
  expect(resend.scheduleRecovery?.action).toBe('resend');
  server.now += 60_000;
  expect(row().scheduleRecovery?.action).toBe('replace');
  expect(await stream.resendSchedule(resend)).toBeUndefined();
  expect(await stream.createDaily(initial, timing)).toBeUndefined();
  expect(await stream.createDaily(resend, timing)).toBeUndefined();
  server.lose = false;
  const replace = row();
  const creating = stream.createDaily(replace, timing);
  expect(await stream.createDaily(replace, timing)).toBeUndefined();
  expect(await creating).toEqual(expected);
  expect(calls.map(c => c.operation)).toEqual(['schedule.create', 'operation.read', 'schedule.create']);
  expect(calls[2].body).toEqual({ ...daily.body, operation_id: calls[0].body.operation_id });
  expect(calls[2].request_id).not.toBe(calls[0].request_id);
});

it('requires a current correlated not_found and a new confirmation after a session change', async () => {
  const { stream, server, row, calls, binding, snapshot, open, mandates } = setup(database());
  server.lose = server.missing = true;
  await stream.refresh();
  await stream.createDaily(row(), { ...timing, firstAtMs: now + 60_000 });
  stream.close();
  Object.assign(binding, { session_id: 'session-next', generation: 2 });
  Object.assign(snapshot.rights, { session_id: binding.session_id, generation: 2 });
  const deliver = mandates.sealed;
  mandates.sealed = async request => {
    const response = await deliver(request);
    return request.operation === 'operation.read' ? { ...response, request_id: 'wrong-request' } : response;
  };
  const next = open();
  expect(await next.stream.refresh()).toBe(true);
  const stale = next.row();
  expect(stale.scheduleRecovery).toBeUndefined();
  expect(await next.stream.createDaily(stale, timing)).toBeUndefined();
  mandates.sealed = deliver;
  await next.stream.scheduleReceipt(stale);
  expect(next.row().scheduleRecovery?.action).toBe('replace');
  expect(await next.stream.resendSchedule(next.row())).toBeUndefined();
  expect(await next.stream.createDaily(stale, timing)).toBeUndefined();
  server.lose = false;
  server.alter = receipt => { receipt.actor.session_id = binding.session_id; };
  expect(await next.stream.createDaily(next.row(), timing)).toEqual(expected);
  const requests = calls.filter(c => c.operation === 'schedule.create');
  expect(requests).toHaveLength(2);
  expect(requests[1].rights_generation).toBe(2);
  expect(requests[1].body).toEqual({ ...daily.body, operation_id: requests[0].body.operation_id });
});

it('recovers the verified original after a replacement conflicts and Desktop restarts', async () => {
  const { stream, server, row, calls, binding, snapshot, open, mandates } = setup(database());
  server.lose = server.missing = true;
  await stream.refresh();
  await stream.createDaily(row(), timing);
  stream.close();
  binding.session_id = snapshot.rights.session_id = 'session-next';
  const next = open();
  await next.stream.refresh();
  const deliver = mandates.sealed;
  mandates.sealed = async request => {
    if (request.operation !== 'schedule.create') return deliver(request);
    calls.push(request);
    const { contract, account_id, instance_id, operation, request_id } = request;
    return { contract, account_id, instance_id, operation, request_id, type: 'error', retryable: false, code: 'operation_conflict' };
  };
  server.offline = true;
  await next.stream.createDaily(next.row(), { firstAtMs: now + 60_000, timeZone: 'UTC' });
  expect(calls.slice(-2).map(c => c.operation)).toEqual(['schedule.create', 'operation.read']);
  expect(calls.at(-2)?.body.operation_id).toBe(calls[0].body.operation_id);
  expect(next.row()).toMatchObject({ canSchedule: false, canReadScheduleReceipt: true });
  next.stream.close();
  server.offline = server.missing = false;
  const restored = open();
  server.alter = receipt => { receipt.actor.device_id = 'other-device'; };
  expect(await restored.stream.refresh()).toBe(true);
  expect(restored.row().schedule).toBeUndefined();
  server.alter = () => {};
  expect(await restored.stream.scheduleReceipt(restored.row())).toEqual(expected);
  expect(restored.row().schedule).toEqual(expected);
});

it('never offers recovery after a pending or unknown receipt even if it later goes missing', async () => {
  for (const state of ['pending', 'unknown']) {
    const { stream, server, row, calls, open } = setup(database());
    await stream.refresh();
    server.alter = receipt => Object.assign(receipt, { state, completed_at: null, result: null });
    await stream.createDaily(row(), timing);
    stream.close();
    server.missing = true;
    const next = open();
    expect(await next.stream.refresh()).toBe(true);
    expect(next.row()).toMatchObject({ canSchedule: false, canReadScheduleReceipt: true });
    expect(next.row().scheduleRecovery).toBeUndefined();
    expect(await next.stream.resendSchedule(next.row())).toBeUndefined();
    expect(await next.stream.createDaily(next.row(), timing)).toBeUndefined();
    expect(calls.map(c => c.operation)).toEqual(['schedule.create', 'operation.read']);
  }
});

it('restores by receipt under a new grant even after departure and retains the confirmation', async () => {
  const { stream, server, row, calls, open, binding, snapshot } = setup(database());
  server.lose = server.offline = true;
  await stream.refresh();
  await stream.createDaily(row(), timing);
  stream.close();
  server.offline = false;
  server.now = timing.firstAtMs + 100000;
  Object.assign(binding, { session_id: 'session-next', generation: 2 });
  Object.assign(snapshot.rights, { session_id: binding.session_id, generation: 2 });
  for (let i = 0; i < 2; i++) {
    const next = open();
    expect(await next.stream.refresh()).toBe(true);
    expect(next.row().schedule).toEqual(expected);
    next.stream.close();
  }
  expect(calls.map(c => c.operation)).toEqual(['schedule.create', 'operation.read', 'operation.read']);
  expect(calls[2].rights_generation).toBe(2);
});

it('fences concurrent Desktop writers before delivery', async () => {
  const { stream, row, calls, open } = setup(database());
  const second = open();
  await stream.refresh();
  await second.stream.refresh();
  expect(await stream.createDaily(row(), timing)).toEqual(expected);
  expect(await second.stream.createDaily(second.row(), timing)).toBeUndefined();
  expect(calls).toHaveLength(1);
});

it('skips a missing local time and chooses the first occurrence of a repeated hour', () => {
  const prior = process.env.TZ;
  try {
    process.env.TZ = 'Europe/Paris';
    expect(localDailyTiming(2, 30, Date.parse('2026-03-28T15:00:00Z'))).toEqual({
      timeZone: 'Europe/Paris', firstAtMs: Date.parse('2026-03-30T00:30:00Z'),
    });
    expect(localDailyTiming(2, 30, Date.parse('2026-10-24T15:00:00Z'))).toEqual({
      timeZone: 'Europe/Paris', firstAtMs: Date.parse('2026-10-25T00:30:00Z'),
    });
  } finally {
    if (prior === undefined) delete process.env.TZ;
    else process.env.TZ = prior;
  }
});

it('does not send after disconnect during the durable write', async () => {
  const storage = database();
  const { stream, row, calls } = setup(storage);
  await stream.refresh();
  const pending = stream.createDaily(row(), timing);
  stream.lost();
  expect(await pending).toBeUndefined();
  expect(calls).toEqual([]);
});

it('binds a weekly move to the observed schedule, and checks its receipt after a disconnect without creating twice', async () => {
  const { item, stream, row, calls, server, open } = setup(database());
  item.scheduleGuarded = true;
  item.schedule = { ...expected, scheduleId: 'schedule-before', repeat: { kind: 'daily' } };
  const repeat = { kind: 'weekly' as const, weekdays: [0, 1, 2, 3, 4, 5, 6] };
  await stream.refresh();
  const old = row();
  expect(old.canSetSchedule).toBe(true);
  server.lose = server.offline = true;
  expect(await stream.setSchedule(old, { ...timing, repeat })).toBeUndefined();
  expect(calls[0].body).toMatchObject({ expected_revision: old.revision, expected_schedule_id: 'schedule-before',
    timing: { repeat } });
  expect(row().canSetSchedule).toBe(false);
  expect(row().canReadScheduleReceipt).toBe(true);
  stream.close();
  server.offline = false;
  item.schedule = { ...expected, repeat };
  const restored = open();
  expect(await restored.stream.refresh()).toBe(true);
  expect(restored.row().schedule).toEqual(item.schedule);
  expect(restored.row().canSetSchedule).toBe(true);
  await restored.stream.setSchedule(old, { ...timing, repeat });
  expect(calls.map(c => c.operation)).toEqual(['schedule.create', 'operation.read', 'operation.read']);
});

it('preserves one-shot intent and never offers a daily retry after a missing receipt', async () => {
  const { item, stream, row, calls, server } = setup();
  item.scheduleGuarded = true;
  server.lose = server.missing = true;
  await stream.refresh();
  await stream.setSchedule(row(), { ...timing, repeat: { kind: 'once' } });
  expect(calls[0].body).toMatchObject({ expected_schedule_id: null, timing: { repeat: { kind: 'once' } } });
  expect(row().scheduleRecovery).toBeUndefined();
  await stream.resendSchedule(row());
  await stream.createDaily(row(), timing);
  expect(calls.map(c => c.operation)).toEqual(['schedule.create', 'operation.read']);
});
