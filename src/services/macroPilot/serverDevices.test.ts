import { expect, it } from 'bun:test';
import type { Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import capabilitiesFixture from '../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-capabilities-personal.json';
import confirmation from '../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-association-confirm.json';
import offer from '../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-association-read.json';
import rightsFixture from '../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-rights-read.json';
import { database } from '../operateServerInbox.testSupport';
import { desktopServerContract as contract } from './macroServerContract';
import { deviceLabel, keyCheck, readDeviceCode, readServerCode, writeDeviceCode, type DeviceCode } from './serverAccessCodes';
import { accessPermissions, createServerDevices } from './serverDevices';
import type { LiveServer } from './serverSession';

const now = Date.parse('2026-01-10T07:01:00Z');
const { binding } = confirmation.result.receipt.result;
const { machine_id, label, platform, architecture } = offer.result.offer.machine;
const association = { binding, machine: { machine_id, label, platform, architecture } };
const owner = { account_id: rightsFixture.result.account_id, session_id: rightsFixture.result.session_id, device_id: rightsFixture.result.device_id };
const code: DeviceCode = { relay_origin: 'https://relay.example', account_id: owner.account_id, session_id: 'session-laptop-2', device_id: 'device-laptop-2',
  label: 'Portable é', public_key: Buffer.alloc(32, 5).toString('base64url') };
const rowKey = JSON.stringify([code.session_id, code.device_id]);

/** Applies `rights.set` like the instance: receipts first, then generations. */
function setup(storage = database(), remote = { devices: new Map<string, Wire>(), receipts: new Map<string, Wire>() }) {
  const test = { lose: undefined as undefined | 'request' | 'answer', refuse: undefined as string | undefined, current: true, actor: owner };
  const sent: Wire[] = [];
  const live: LiveServer = {
    contract, label, binding, generation: 1, permissions: [...rightsFixture.result.permissions],
    get scope() { return { relayOrigin: 'https://relay.example', ...test.actor }; },
    capabilities: { result: { ...structuredClone(capabilitiesFixture.result), expires_at: '2026-01-10T07:05:00Z' } },
    isCurrent: () => test.current,
    relay: async () => { throw new Error('unexpected'); },
    async sealed(request) {
      sent.push(structuredClone(request));
      const { body } = request;
      const base = { contract: 'macro-server-1', request_id: request.request_id, account_id: request.account_id, instance_id: request.instance_id, operation: request.operation };
      const error = (name: string) => ({ ...base, type: 'error', code: name, retryable: false });
      if (request.operation === 'operation.read') {
        const receipt = remote.receipts.get(body.operation_id);
        return receipt ? { ...base, type: 'response', result: { receipt } } : error('not_found');
      }
      if (test.lose === 'request') throw new Error('lost');
      if (test.refuse) return error(test.refuse);
      let receipt = remote.receipts.get(body.operation_id);
      const replayed = !!receipt;
      if (!receipt) {
        const id = JSON.stringify([body.session_id, body.device_id]);
        if ((remote.devices.get(id)?.generation ?? 0) !== body.expected_generation) return error('stale_revision');
        const rights = { account_id: request.account_id, session_id: body.session_id, device_id: body.device_id, instance_id: request.instance_id,
          generation: body.expected_generation + 1, state: body.permissions.length ? 'granted' : 'revoked', permissions: body.permissions };
        remote.devices.set(id, rights);
        receipt = { operation_id: body.operation_id, operation: request.operation, actor: test.actor, instance_id: request.instance_id,
          parameters_sha256: contract.parametersDigest(request), state: 'applied', recorded_at: '2026-01-10T07:01:00Z', completed_at: '2026-01-10T07:01:00Z',
          result: rights, failure: null };
        remote.receipts.set(body.operation_id, receipt);
      }
      if (test.lose === 'answer') throw new Error('lost');
      return { ...base, type: 'response', result: { receipt, replayed } };
    },
  };
  const devices = createServerDevices(() => ({ live, association }), storage, () => now);
  return { devices, live, test, sent, storage, remote, row: () => devices.snapshot().rows[0] };
}

it('authorizes a device from its code, then removes it with the right generations', async () => {
  const { devices, sent, remote, row, storage } = setup();
  const pasted = readDeviceCode(writeDeviceCode(code).replace(/(.{40})/g, '$1\n'))!;
  expect(pasted).toEqual(code);
  expect(await devices.grant(pasted, 'use')).toBe('applied');
  expect(row()).toMatchObject({ label: 'Portable é', access: 'use', state: 'granted' });
  expect(sent[0].body).toMatchObject({ expected_generation: 0, device_encryption_public_key: code.public_key });
  expect(sent[0].body.permissions).not.toContain('devices.manage');
  expect(readServerCode(devices.serverCode(rowKey)!)).toMatchObject({ session_id: code.session_id, binding, machine: association.machine });

  // A restart keeps the generation that the removal must name.
  const next = setup(storage, remote);
  expect(await next.devices.load()).toBe('applied');
  expect(await next.devices.revoke(rowKey)).toBe('applied');
  expect(next.sent[0].body).toMatchObject({ expected_generation: 1, permissions: [], device_encryption_public_key: null });
  expect(remote.devices.get(rowKey)).toMatchObject({ state: 'revoked', generation: 2 });
  expect(next.row().state).toBe('revoked');
  expect(await next.devices.grant(code, 'read')).toBe('applied');
  expect(next.sent[1].body.expected_generation).toBe(2);
});

it('finds a lost answer by its receipt, without sending the change again', async () => {
  const { devices, test, sent, row } = setup();
  test.lose = 'answer';
  expect(await devices.grant(code, 'full')).toBe('unknown');
  expect(row()).toMatchObject({ state: 'unknown', access: 'full' });
  // No second change while the first one is uncertain.
  expect(await devices.revoke(rowKey)).toBe('unknown');
  expect(await devices.grant(code, 'read')).toBe('unknown');
  test.lose = undefined;
  expect(await devices.check(rowKey)).toBe('applied');
  expect(sent.map(item => item.operation)).toEqual(['rights.set', 'operation.read']);
  expect(row().state).toBe('granted');
});

it('resends the same operation only after the server reports no trace of it', async () => {
  const { devices, test, sent, row } = setup();
  test.lose = 'request';
  expect(await devices.grant(code, 'read')).toBe('unknown');
  expect(await devices.resend(rowKey)).toBe('unknown');
  expect(sent).toHaveLength(1);
  expect(await devices.check(rowKey)).toBe('unknown');
  expect(row().state).toBe('missing');
  test.lose = undefined;
  expect(await devices.resend(rowKey)).toBe('applied');
  expect(sent.at(-1)!.body).toEqual(sent[0].body);
});

it('finishes an interrupted change from a later session of this computer', async () => {
  const first = setup();
  first.test.lose = 'request';
  await first.devices.grant(code, 'read');
  const next = setup(first.storage, first.remote);
  next.test.actor = { ...owner, session_id: 'session-owner-2', device_id: 'device-owner-2' };
  await next.devices.load();
  expect(next.row().state).toBe('unknown');
  await next.devices.check(rowKey);
  expect(await next.devices.resend(rowKey)).toBe('applied');
  expect(next.sent.at(-1)!.body.operation_id).not.toBe(first.sent[0].body.operation_id);
  expect(first.remote.devices.get(rowKey)!.generation).toBe(1);
});

it.each([['stale_revision', 'changed'], ['stale_rights', 'rights'], ['validation_failed', 'refused']] as const)('forgets a change refused with %s', async (refusal, outcome) => {
  const { devices, test } = setup();
  test.refuse = refusal;
  expect(await devices.grant(code, 'read')).toBe(outcome);
  expect(devices.snapshot().rows).toEqual([]);
});

it('never acts on this computer, another account or without the right to manage devices', async () => {
  const { devices, live, test, sent } = setup();
  expect(devices.accepts({ ...code, session_id: owner.session_id })).toBe(false);
  expect(devices.accepts({ ...code, account_id: 'account-other' })).toBe(false);
  expect(devices.accepts({ ...code, relay_origin: 'https://other.example' })).toBe(false);
  expect(await devices.grant({ ...code, account_id: 'account-other' }, 'read')).toBe('unavailable');
  live.permissions = live.permissions.filter(right => right !== 'devices.manage');
  expect(devices.canManage()).toBe(false);
  expect(await devices.grant(code, 'read')).toBe('unavailable');
  test.current = false;
  expect(await devices.load()).toBe('unavailable');
  expect(sent).toEqual([]);
});

it('only offers rights that this computer holds', () => {
  const held = rightsFixture.result.permissions;
  expect(accessPermissions('read', held)).toEqual(['server.read', 'deployments.read', 'runs.read']);
  expect(accessPermissions('full', held)).toEqual(held);
  expect(accessPermissions('use', held)).not.toContain('providers.manage');
  const { devices, live } = setup();
  expect(devices.levels()).toEqual(['read', 'use', 'full']);
  live.permissions = ['server.read', 'devices.manage'];
  expect(devices.levels()).toEqual(['read', 'full']);
});

it('refuses altered codes and shows a check that follows the key', () => {
  const text = writeDeviceCode(code);
  for (const other of ['', text.slice(0, -4), text.replace('device', 'access'), writeDeviceCode({ ...code, label: 'x\u202ey' }),
    writeDeviceCode({ ...code, public_key: 'short' }), writeDeviceCode({ ...code, extra: 1 } as DeviceCode)]) expect(readDeviceCode(other), other).toBeNull();
  expect(keyCheck(code.public_key)).toMatch(/^([0-9a-f]{4} ){3}[0-9a-f]{4}$/);
  expect(keyCheck(code.public_key)).not.toBe(keyCheck(Buffer.alloc(32, 6).toString('base64url')));
  expect(deviceLabel('  a\u202e\n ')).toBe('a');
  expect(deviceLabel('')).toBe('Macro Desktop');
});
