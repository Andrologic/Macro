import { expect, it } from 'bun:test';
import { macroServerContract as contract } from '../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import type { Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import active from '../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-mandate-read-active.json';
import pending from '../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-mandate-revoke-pending.json';
import applied from '../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-mandate-revoke-applied.json';
import { observed, serverExample } from '../services/operateServerInbox.testSupport';
import { selectOperateServerRows } from '../services/operateServerInbox';
import type { MandatePort } from '../services/operateMandates';
import { createOperateServerInboxStore } from './operateServerInboxStore';

function setup() {
  const store = createOperateServerInboxStore(() => observed);
  const { current: [binding], reads: [{ snapshot }] } = serverExample();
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
    async syncRevocations() {}, async launch() {} };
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
  expect(row()).toMatchObject({ mandate: 'pending', canLaunch: false, canSchedule: false, canRevoke: false });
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
  relay.lose = relay.missing = true;
  expect(await stream.revoke(row())).toBe(false);
  relay.lose = false;
  expect(await stream.resend(row())).toBe(true);
  expect(calls[3].body).toEqual(calls[1].body);
  expect(calls[3].request_id).not.toBe(calls[1].request_id);
  expect(await stream.resend(row())).toBe(false);
  await stream.receipt(row());
  expect(await stream.resend(row())).toBe(false);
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
    launch: port.launch, read: async () => snapshot });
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
