import { expect, it } from 'bun:test';
import { macroServerContract as contract } from '../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import type { Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import active from '../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-mandate-read-active.json';
import pending from '../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-mandate-revoke-pending.json';
import applied from '../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-mandate-revoke-applied.json';
import { database, observed, serverExample } from '../services/operateServerInbox.testSupport';
import { selectOperateServerRows } from '../services/operateServerInbox';
import type { MandatePort } from '../services/operateMandates';
import { createOperateServerInboxStore } from './operateServerInboxStore';

function setup(storage: ReturnType<typeof database> | null = null, generation = 1) {
  const store = createOperateServerInboxStore(() => observed, storage);
  const { current: [binding], reads: [{ snapshot }] } = serverExample();
  binding.generation = snapshot.rights.generation = generation;
  const calls: Wire[] = [];
  const read = structuredClone(active);
  const deployment = snapshot.deployments[0];
  const schedule = { nextAtMs: Date.parse('2026-03-29T06:00:00Z'), timeZone: 'Europe/Paris' };
  const inventory = { ...snapshot, deployments: [{ ...deployment, mandateRead: undefined, schedule }] };
  const relay = { lose: false, missing: false, alter: (_receipt: Wire) => {} };
  let original: Wire;
  const mandates: MandatePort = {
    contract, permissions: snapshot.rights.permissions,
    capabilities: ['macro-server-mandates-1', 'macro-server-receipts-1'],
    isCurrent: () => true,
    async sealed(request) {
      calls.push(request);
      return { ...read, request_id: request.request_id };
    },
    async relay(request) {
      calls.push(request);
      const submit = request.operation === 'mandate.revoke';
      if (submit) {
        original = request;
        if (relay.lose) throw new Error('lost');
      } else if (relay.missing) {
        const { contract, account_id, instance_id, operation, request_id } = request;
        return { contract, account_id, instance_id, operation, request_id, type: 'error', retryable: false, code: 'not_found' };
      }
      const response = structuredClone(submit ? pending : applied);
      const { receipt } = response.result;
      receipt.operation_id = original.body.operation_id;
      receipt.parameters_sha256 = contract.parametersDigest(original);
      if (!submit) relay.alter(receipt);
      return { ...response, request_id: request.request_id };
    },
  };
  const port = { binding, mandates, read: async () => structuredClone(inventory),
    async syncRevocations() {} };
  const rows = () => selectOperateServerRows(store.inbox.getState(), {}, observed);
  const row = () => {
    const first = rows()[0];
    if (first?.kind !== 'deployment') throw new Error('Missing deployment');
    return first;
  };
  return { stream: store.connect(port), store, port, calls, read, relay, row, rows, schedule };
}

it('reads the sealed mandate and accepts one relay revocation while the instance is offline', async () => {
  const { stream, calls, row, schedule } = setup();
  expect(await stream.refresh()).toBe(true);
  expect(row()).toMatchObject({ mandate: 'allowed', schedule, canRevoke: true });
  stream.lost();
  const old = row();
  expect(old).toMatchObject({ offline: true, canRevoke: true, canLaunch: false });
  const result = stream.revoke(old);
  expect(row()).toMatchObject({ mandate: 'pending', canLaunch: false, canSchedule: false, canRevoke: false, canReadRevocationReceipt: true });
  expect(await stream.revoke(old)).toBe(false);
  expect(await result).toBe(true);
  expect(row().mandate).toBe('pending');
  expect(await stream.receipt(row())).toBe(true);
  expect(row().mandate).toBe('revoked');
  expect(await stream.refresh()).toBe(true);
  expect(row().mandate).toBe('revoked');
  expect(calls.map(c => c.operation)).toEqual(['mandate.read', 'mandate.revoke', 'operation.read', 'mandate.read']);
  expect(calls[2].body).toEqual({ operation: 'mandate.revoke', operation_id: calls[1].body.operation_id });
  expect(new Set(calls.map(c => c.request_id)).size).toBe(4);
});

it('recovers a lost response by receipt alone and validates the original target, digest and actor', async () => {
  for (const change of [{ actor: { ...pending.result.receipt.actor, device_id: 'other-device' } },
    { parameters_sha256: 'a'.repeat(64) }, { result: { ...applied.result.receipt.result, mandate_id: 'wrong-mandate' } }]) {
    const { stream, calls, relay, row } = setup();
    await stream.refresh();
    relay.lose = true;
    relay.alter = receipt => Object.assign(receipt, change);
    expect(await stream.revoke(row())).toBe(false);
    expect(row().mandate).toBe('pending');
    expect(await stream.resend(row())).toBe(false);
    relay.alter = () => {};
    expect(await stream.receipt(row())).toBe(true);
    expect(row().mandate).toBe('revoked');
    expect(calls.map(c => c.operation)).toEqual(['mandate.read', 'mandate.revoke', 'operation.read', 'operation.read']);
  }
});

it('resends only after a correlated missing receipt with the same operation and a fresh request', async () => {
  const { stream, calls, relay, row } = setup();
  await stream.refresh();
  stream.lost();
  relay.lose = relay.missing = true;
  expect(await stream.revoke(row())).toBe(false);
  const missing = row();
  expect(missing).toMatchObject({ offline: true, revocationRetryId: calls[1].request_id, canRevoke: false });
  expect(await stream.resend({ ...missing, activeRun: { id: 'old-run', label: 'Previous' } })).toBe(false);
  const resend = stream.resend(missing);
  expect(row().revocationRetryId).toBeUndefined();
  expect(await stream.resend(missing)).toBe(false);
  expect(await resend).toBe(false);
  expect(calls.slice(3).map(c => c.operation)).toEqual(['mandate.revoke', 'operation.read']);
  expect(await stream.resend(missing)).toBe(false);
  relay.lose = false;
  expect(await stream.resend(row())).toBe(true);
  expect(calls[3].body).toEqual(calls[1].body);
  expect(calls[3].request_id).not.toBe(calls[1].request_id);
  expect(calls[5].body).toEqual(calls[1].body);
  expect(row().revocationRetryId).toBeUndefined();
  expect(await stream.resend(row())).toBe(false);
  await stream.receipt(row());
  expect(await stream.resend(row())).toBe(false);
});

it('rechecks receipt access after persisting a relay retry and keeps the original operation', async () => {
  const { stream, port, calls, row, relay } = setup(database());
  await stream.refresh();
  relay.lose = relay.missing = true;
  await stream.revoke(row());
  const capabilities = port.mandates.capabilities;
  const retry = stream.resend(row());
  port.mandates.capabilities = ['macro-server-mandates-1'];
  expect(await retry).toBe(false);
  expect(row().revocationRetryId).toBeUndefined();
  port.mandates.capabilities = capabilities;
  await stream.refresh();
  expect(calls.filter(c => c.operation === 'mandate.revoke')).toHaveLength(1);
  expect(calls.at(-2)?.body.operation_id).toBe(calls[1].body.operation_id);
  expect(row().revocationRetryId).toBeDefined();
});

it('retries a missing revocation explicitly with renewed rights and the same operation', async () => {
  const storage = database();
  const { stream, store, port, calls, relay, row } = setup(storage);
  await stream.refresh();
  relay.lose = relay.missing = true;
  expect(await stream.revoke(row())).toBe(false);
  const prior = row();
  const original = calls[1];
  stream.close();

  const snapshot = await port.read();
  port.binding.generation = snapshot.rights.generation = 2;
  const next = store.connect({ ...port, read: async () => snapshot });
  expect(await next.refresh()).toBe(true);
  expect(await next.receipt(row())).toBe(false);
  expect(calls.slice(3).map(c => [c.operation, c.rights_generation])).toEqual([
    ['operation.read', 2], ['mandate.read', 2], ['operation.read', 2],
  ]);
  const missing = row();
  expect(missing).toMatchObject({ mandate: 'pending', canLaunch: false, canRevoke: false,
    revocationRetryId: original.request_id });
  expect(await next.revoke(missing)).toBe(false);
  expect(await next.resend(prior)).toBe(false);

  relay.lose = false;
  const retry = next.resend(missing);
  expect(await next.resend(missing)).toBe(false);
  expect(await retry).toBe(true);
  const submissions = calls.filter(c => c.operation === 'mandate.revoke');
  expect(submissions).toHaveLength(2);
  const resent = submissions[1];
  expect(resent.body).toEqual(original.body);
  expect(resent.request_id).not.toBe(original.request_id);
  expect(resent.rights_generation).toBe(2);
  expect(JSON.parse([...storage.values.values()][0]).entries).toMatchObject([
    { generation: 2, request_id: resent.request_id, operation_id: original.body.operation_id, state: 'pending' },
  ]);
  relay.missing = false;
  expect(await next.receipt(row())).toBe(true);
  expect(row().mandate).toBe('revoked');
});

it('blocks relay retries for a mismatched lookup, different actor, older grant or changed mandate revision', async () => {
  for (const change of ['lookup', 'session', 'generation', 'device', 'revision']) {
    const { stream, store, port, calls, row, relay, read } = setup(null, 2);
    await stream.refresh();
    relay.lose = relay.missing = true;
    await stream.revoke(row());
    const prior = row();
    const snapshot = await port.read();
    const deliver = port.mandates.relay;
    if (change === 'lookup') port.mandates.relay = async request =>
      ({ ...await deliver(request), request_id: 'other-request' });
    if (change === 'session') port.binding.session_id = 'session-next';
    if (change === 'device') port.binding.device_id = 'device-next';
    if (change === 'generation') port.binding.generation--;
    if (change === 'revision') read.result.mandate.revision++;
    const { session_id, device_id, generation } = port.binding;
    Object.assign(snapshot.rights, { session_id, device_id, generation });
    const next = store.connect({ ...port, read: async () => snapshot });
    expect(await next.refresh()).toBe(true);
    expect(row()).toMatchObject({ canReadRevocationReceipt: true, canRevoke: false, canLaunch: false });
    expect(row().revocationRetryId).toBeUndefined();
    expect(await next.resend(prior)).toBe(false);
    expect(await next.resend(row())).toBe(false);
    expect(calls.filter(c => c.operation === 'mandate.revoke')).toHaveLength(1);
  }
});

it('reconciles an earlier session with current rights without replaying its mutation', async () => {
  const { stream, store, port, calls, row } = setup();
  await stream.refresh();
  await stream.revoke(row());
  const old = row();
  port.binding.generation++;
  port.binding.session_id = 'session-new';
  expect(await stream.receipt(old)).toBe(false);
  expect(store.inbox.getState().current).toEqual([]);
  const snapshot = await port.read();
  Object.assign(snapshot.rights, { generation: 2, session_id: 'session-new' });
  const next = store.connect({ ...port, read: async () => snapshot });
  expect(await next.refresh()).toBe(true);
  expect(row().mandate).toBe('revoked');
  expect(calls.slice(2).map(c => [c.operation, c.rights_generation])).toEqual([['operation.read', 2], ['mandate.read', 2]]);
  expect(await next.revoke(old)).toBe(false);
});

it('closes on an identity change during delivery and never queries the new account', async () => {
  const { stream, port, rows, calls, row } = setup();
  await stream.refresh();
  const relay = port.mandates.relay;
  port.mandates.relay = async request => {
    const response = await relay(request);
    port.mandates.isCurrent = () => false;
    return response;
  };
  expect(await stream.revoke(row())).toBe(false);
  expect(rows()).toEqual([]);
  expect(calls).toHaveLength(2);
});

it('rejects mismatched mandates and stale rows and requires the live permission and capability', async () => {
  const { stream, port, read, row, calls, rows } = setup();
  read.result.mandate.space_id = 'another-space';
  expect(await stream.refresh()).toBe(false);
  expect(rows()).toEqual([]);
  read.result.mandate.space_id = port.binding.space_id;
  await stream.refresh();
  const old = row();
  read.result.mandate.revision++;
  await stream.refresh();
  expect(await stream.revoke(old)).toBe(false);
  port.mandates.permissions = ['deployments.read'];
  expect(await stream.revoke(row())).toBe(false);
  port.mandates.permissions = ['deployments.read', 'mandates.revoke'];
  port.mandates.capabilities = ['macro-server-mandates-1'];
  expect(await stream.revoke(row())).toBe(false);
  expect(calls.every(c => c.operation === 'mandate.read')).toBe(true);
});

it('recovers through the relay when the instance remains unreachable and keeps the last schedule', async () => {
  const { stream, port, row, calls, schedule } = setup();
  await stream.refresh();
  await stream.revoke(row());
  port.syncRevocations = async () => { throw new Error('offline'); };
  expect(await stream.refresh()).toBe(false);
  expect(row()).toMatchObject({ mandate: 'revoked', offline: true, schedule, observedAtMs: observed });
  expect(calls.map(c => c.operation)).toEqual(['mandate.read', 'mandate.revoke', 'operation.read']);
});

it('does not resend after an unknown outcome or a later missing receipt', async () => {
  const { stream, row, relay, calls } = setup();
  await stream.refresh();
  relay.lose = true;
  relay.alter = receipt => Object.assign(receipt, { state: 'unknown', completed_at: null, result: null });
  expect(await stream.revoke(row())).toBe(false);
  relay.missing = true;
  expect(await stream.receipt(row())).toBe(false);
  expect(await stream.resend(row())).toBe(false);
  expect(row()).toMatchObject({ mandate: 'pending', canLaunch: false, canRevoke: false });
  expect(calls.filter(c => c.operation === 'mandate.revoke')).toHaveLength(1);
});

it('accepts a valid lookup immediately after a lost response and ignores a late reply on account change', async () => {
  const { stream, store, port, row, relay, rows, calls } = setup();
  await stream.refresh();
  relay.lose = true;
  const delayed = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const sealed = port.mandates.sealed;
  port.mandates.sealed = async request => {
    const response = await sealed(request);
    started.resolve();
    await delayed.promise;
    return response;
  };
  expect(await stream.revoke(row())).toBe(true);
  expect(row().mandate).toBe('revoked');
  expect(calls.map(c => c.operation)).toEqual(['mandate.read', 'mandate.revoke', 'operation.read']);
  const refresh = stream.refresh();
  await started.promise;
  expect(calls).toHaveLength(4);
  store.connect({ ...port, binding: { ...port.binding, account_id: 'other-account' } });
  delayed.resolve();
  expect(await refresh).toBe(false);
  expect(rows()).toEqual([]);
});

it('keeps the journal scoped across reconnects and closes the stream on a revoked grant', async () => {
  const { stream, port, store, row, rows, calls } = setup();
  await stream.refresh();
  await stream.revoke(row());
  const { reads: [{ snapshot }] } = serverExample();
  const cached = store.connect({ binding: port.binding, syncRevocations: port.syncRevocations,
    read: async () => snapshot });
  await cached.refresh();
  expect(row()).toMatchObject({ mandate: 'pending', canLaunch: false });
  const other = store.connect({ ...port, binding: { ...port.binding, account_id: 'other-account' } });
  expect(await other.refresh()).toBe(false);
  expect(calls).toHaveLength(2);
  snapshot.rights.state = 'revoked';
  const revoked = store.connect({ ...port, read: async () => snapshot });
  await revoked.refresh();
  expect(rows()).toEqual([]);
  expect(store.inbox.getState().current).toEqual([]);
  expect(await revoked.refresh()).toBe(false);
});

it('restores a pending operation across Desktop sessions and persists its verified outcome', async () => {
  const storage = database();
  const { port, stream, calls, row } = setup(storage);
  await stream.refresh();
  const relay = port.mandates.relay;
  let beforeSend = '';
  port.mandates.relay = async request => {
    beforeSend = [...storage.values.values()][0];
    return relay(request);
  };
  await stream.revoke(row());
  expect(beforeSend).toContain(calls[1].body.operation_id);
  expect(beforeSend).toContain('unverified');
  stream.close();
  const snapshot = await port.read();
  Object.assign(port.binding, { session_id: 'session-next', generation: 2 });
  Object.assign(snapshot.rights, { session_id: 'session-next', generation: 2 });
  const reopen = async () => {
    const store = createOperateServerInboxStore(() => observed, storage);
    const next = store.connect({ ...port, read: async () => snapshot });
    expect(await next.refresh()).toBe(true);
    expect(selectOperateServerRows(store.inbox.getState(), {}, observed)[0])
      .toMatchObject({ mandate: 'revoked', canLaunch: false, canRevoke: false });
    next.close();
  };
  await reopen();
  await reopen();
  expect(calls.slice(2).map(c => c.operation)).toEqual(['operation.read', 'mandate.read', 'mandate.read']);
  expect(calls[2].body.operation_id).toBe(calls[1].body.operation_id);
  expect(calls[2].rights_generation).toBe(2);
});

it('does not restore resend permission or downgrade an observed receipt to missing', async () => {
  for (const observedReceipt of [false, true]) {
    const storage = database();
    const { port, stream, calls, row, relay } = setup(storage);
    await stream.refresh();
    relay.lose = relay.missing = !observedReceipt;
    await stream.revoke(row());
    stream.close();
    const store = createOperateServerInboxStore(() => observed, storage);
    const next = store.connect(port);
    const deliver = port.mandates.relay;
    port.mandates.relay = async () => { throw new Error('offline'); };
    expect(await next.refresh()).toBe(true);
    const restored = selectOperateServerRows(store.inbox.getState(), {}, observed)[0];
    if (restored.kind !== 'deployment') throw new Error('Missing deployment');
    expect(restored).toMatchObject({ mandate: 'pending', canLaunch: false, canRevoke: false });
    expect(await next.resend(restored)).toBe(false);
    port.mandates.relay = deliver;
    relay.missing = true;
    relay.lose = false;
    expect(await next.receipt(restored)).toBe(false);
    expect(await next.resend(restored)).toBe(false);
    const checked = selectOperateServerRows(store.inbox.getState(), {}, observed)[0];
    if (checked.kind !== 'deployment') throw new Error('Missing deployment');
    expect(await next.resend(checked)).toBe(!observedReceipt);
    const submissions = calls.filter(c => c.operation === 'mandate.revoke');
    expect(submissions).toHaveLength(observedReceipt ? 1 : 2);
    expect(submissions.at(-1)?.body).toEqual(submissions[0].body);
  }
});

it('isolates the journal by relay, account, instance and space and stores no extra credentials', async () => {
  const storage = database();
  const { port, calls } = setup(storage);
  Object.assign(port.binding, { accessToken: 'secret-token' });
  const store = createOperateServerInboxStore(() => observed, storage);
  const stream = store.connect(port);
  await stream.refresh();
  const row = selectOperateServerRows(store.inbox.getState(), {}, observed)[0];
  if (row.kind !== 'deployment') throw new Error('Missing deployment');
  await stream.revoke(row);
  stream.close();
  expect(JSON.stringify([...storage.values])).not.toContain('secret-token');
  for (const change of [{ origin: 'https://other.example' }, { account_id: 'other-account' },
    { instance_id: 'other-instance' }, { space_id: 'other-space' }]) {
    const next = store.connect({ ...port, binding: { ...port.binding, ...change } });
    expect(await next.refresh()).toBe(false);
  }
  expect(calls.map(c => c.operation)).toEqual(['mandate.read', 'mandate.revoke']);
});

it('fails closed on a competing write or a corrupt journal before sending any mutation', async () => {
  const storage = database();
  const { stream, row, port, calls } = setup(storage);
  await stream.refresh();
  storage.dbCompareAndSwapAppSetting = async ({ key }) => {
    storage.values.set(key, '{');
    return { applied: false };
  };
  expect(await stream.revoke(row())).toBe(false);
  const store = createOperateServerInboxStore(() => observed, storage);
  expect(await store.connect(port).refresh()).toBe(false);
  expect(store.inbox.getState().reads).toEqual([]);
  expect(calls.map(c => c.operation)).toEqual(['mandate.read']);
});

it('waits for the outgoing journal write on reconnect and never sends from a closed stream', async () => {
  const storage = database();
  const { port, stream, store, row, calls, relay } = setup(storage);
  await stream.refresh();
  const write = storage.dbCompareAndSwapAppSetting;
  const delayed = Promise.withResolvers<void>();
  storage.dbCompareAndSwapAppSetting = async params => {
    await delayed.promise;
    return write(params);
  };
  const submission = stream.revoke(row());
  stream.close();
  relay.missing = true;
  const next = store.connect(port);
  const refresh = next.refresh();
  delayed.resolve();
  expect(await submission).toBe(false);
  expect(await refresh).toBe(true);
  expect(row()).toMatchObject({ mandate: 'pending', canLaunch: false });
  expect(calls.map(c => c.operation)).toEqual(['mandate.read', 'operation.read', 'mandate.read']);
});
