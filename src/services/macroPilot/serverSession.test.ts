import { expect, it } from 'bun:test';
import type { Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import revoke from '../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/request-rights-revoke.json';
import { database } from '../operateServerInbox.testSupport';
import { PilotClientError } from './clientError';
import { desktopServerContract as contract } from './macroServerContract';
import type { ServerAssociation } from './serverAssociation';
import { keyCheck, readDeviceCode, writeServerCode } from './serverAccessCodes';
import { parseAssociationLink } from './serverRecord';
import { createServerSession, type LiveServer } from './serverSession';
import { syntheticServer, until } from './serverSession.testSupport';

function desktop(remote = syntheticServer(), storage = database()) {
  const events: string[] = [];
  const shown: { association: ServerAssociation | null; server?: LiveServer } = { association: null };
  const session = createServerSession({
    transport: remote.transport, contract, storage, now: () => remote.test.now,
    uncertain: () => events.push('unknown'),
    publish: association => { shown.association = association; },
    surfaces: {
      online: server => { events.push('online'); shown.server = server; },
      offline: () => { events.push('offline'); },
      closed: () => { events.push('closed'); },
    },
  });
  const phase = () => shown.association?.snapshot().phase;
  return { remote, storage, session, events, shown, phase, stop: session.start() };
}

async function associate(setup = desktop()) {
  expect(await setup.session.openLink(setup.remote.link)).toBe('opened');
  await until(() => setup.phase() === 'review', 'review');
  await setup.shown.association!.confirm();
  return setup;
}

it('associates from a link, seals the reads and keeps the secret out of storage and messages', async () => {
  const { remote, storage, events, shown, phase, stop } = await associate();
  expect(phase()).toBe('online');
  expect(events).toEqual(['online']);
  expect(shown.server).toMatchObject({ generation: 1, label: remote.offer.machine.label,
    binding: { instance_id: 'instance-synthetic' }, scope: { relayOrigin: 'https://relay.example' } });
  expect(remote.opened.map(request => request.operation)).toEqual(['rights.read', 'capabilities.read']);
  // The relay only sees routing for the instance plane.
  expect(remote.sent.filter(item => item.route === 'deliveries').every(item => item.message.type === 'sealed')).toBe(true);
  const visible = JSON.stringify([...storage.values]) + JSON.stringify(remote.sent) + JSON.stringify([...remote.vault]);
  expect(visible).not.toContain(remote.secret);
  expect([...storage.values.values()].join()).not.toContain(remote.vault.get('key')!);
  expect([...storage.values.values()].join()).not.toContain('confirmation_hmac');
  stop();
});

it('finds the server again after a restart without another confirmation', async () => {
  const first = await associate();
  first.stop();
  expect(first.shown.association).toBeNull();
  first.remote.sent.length = 0;
  const { phase, events, stop } = desktop(first.remote, first.storage);
  await until(() => phase() === 'online', 'resumed server');
  expect(events).toEqual(['online']);
  expect(first.remote.sent.every(item => item.route === 'deliveries')).toBe(true);
  stop();
});

it('recovers a lost confirmation after a restart with the same operation', async () => {
  const setup = desktop();
  const { remote } = setup;
  remote.test.intercept = (request, reply) => {
    if (request.operation === 'association.confirm') throw new Error('lost answer');
    return reply;
  };
  await associate(setup);
  expect(setup.phase()).toBe('recover');
  setup.stop();
  remote.test.intercept = undefined;
  // The offer may expire meanwhile: its receipt was recorded in time.
  remote.test.now += 700_000;
  const { phase, stop } = desktop(remote, setup.storage);
  await until(() => phase() === 'online', 'recovered server');
  const confirmations = remote.sent.filter(item => item.message.operation === 'association.confirm').map(item => item.message);
  expect(confirmations).toHaveLength(2);
  expect(confirmations[1].body).toEqual(confirmations[0].body);
  stop();
});

it('recovers a lost confirmation as soon as Connect returns, without waiting for a retry', async () => {
  const setup = desktop();
  const { remote } = setup;
  remote.test.intercept = (request, reply) => {
    if (request.operation === 'association.confirm') throw new Error('lost answer');
    return reply;
  };
  await associate(setup);
  setup.stop();
  remote.test.intercept = undefined;
  remote.test.connected = false;
  const attempts = () => remote.sent.filter(item => item.message.operation === 'association.confirm').length;
  const { phase, stop } = desktop(remote, setup.storage);
  await until(() => attempts() === 2, 'offline attempt');
  expect(phase()).toBeUndefined();
  remote.test.connected = true;
  remote.notify();
  await until(() => phase() === 'online', 'recovered server');
  expect(attempts()).toBe(3);
  stop();
});

it('drops an interrupted confirmation that the relay never recorded', async () => {
  const setup = desktop();
  const { remote, storage } = setup;
  await setup.session.openLink(remote.link);
  await until(() => setup.phase() === 'review');
  remote.test.connected = false;
  await setup.shown.association!.confirm();
  setup.stop();
  remote.test.connected = true;
  remote.test.now += 700_000;
  const { shown, stop } = desktop(remote, storage);
  await until(() => [...storage.values.values()].at(-1) === undefined || ![...storage.values.values()].join().includes('pending'), 'cleared confirmation');
  expect(shown.association).toBeNull();
  stop();
});

it('does not trust an association changed in the local database', async () => {
  const first = await associate();
  first.stop();
  const [[name, value]] = first.storage.values;
  first.storage.values.set(name, value.replace('instance-synthetic', 'instance-other'));
  first.remote.sent.length = 0;
  const { phase, events, stop } = desktop(first.remote, first.storage);
  await until(() => phase() === 'invalid', 'refused record');
  expect(first.remote.sent).toEqual([]);
  expect(events).toEqual([]);
  stop();
});

it.each<[string, (reply: Wire) => void]>([
  ['another sender', reply => { reply.message.sender_public_key = reply.message.recipient_public_key; }],
  ['another operation', reply => { reply.message.operation = 'inventory.read'; }],
  ['a changed header', reply => { reply.message.expires_at = '2026-09-06T10:00:30.000Z'; }],
  ['an expired answer', reply => { reply.message.expires_at = '2026-09-06T09:00:00.000Z'; }],
  ['an unauthenticated refusal', reply => { delete reply.message; Object.assign(reply, { outcome: 'refused', code: 'forbidden' }); }],
  ['a clear answer', reply => { reply.message = { contract: 'macro-server-1', type: 'response' }; }],
])('stays offline on %s', async (_, alter) => {
  const setup = desktop();
  setup.remote.test.intercept = (request, reply) => { if (request.type === 'sealed') alter(reply); return reply; };
  await associate(setup);
  expect(setup.phase()).toBe('offline');
  expect(setup.shown.server).toBeUndefined();
  setup.stop();
});

it('closes everything when the Connect session changes', async () => {
  const { remote, events, shown, stop } = await associate();
  const server = shown.server!;
  expect(server.isCurrent()).toBe(true);
  remote.test.current = false;
  remote.notify();
  expect(events.at(-1)).toBe('closed');
  expect(shown.association).toBeNull();
  expect(server.isCurrent()).toBe(false);
  const sent = remote.sent.length;
  await expect(server.sealed({ contract: 'macro-server-1', type: 'request', operation: 'rights.read', request_id: 'request-stale-1',
    account_id: 'account-test', instance_id: 'instance-synthetic', body: {} })).rejects.toThrow('context_changed');
  expect(remote.sent).toHaveLength(sent);
  stop();
});

it('does not carry an open server over to renewed credentials', async () => {
  const { remote, events, shown, phase, stop } = await associate();
  const former = shown.server!;
  remote.test.epoch++;
  remote.notify();
  await until(() => phase() === 'online');
  expect(events).toEqual(['online', 'closed', 'online']);
  expect(shown.server).not.toBe(former);
  expect(former.isCurrent()).toBe(false);
  stop();
});

it('reports a lost server and returns as soon as Connect does', async () => {
  const { remote, events, phase, shown, stop } = await associate();
  remote.test.connected = false;
  remote.notify();
  await shown.association!.refresh();
  expect(phase()).toBe('offline');
  expect(events.at(-1)).toBe('offline');
  remote.test.connected = true;
  remote.notify();
  await until(() => phase() === 'online');
  expect(events.at(-1)).toBe('online');
  stop();
});

it('removes what was read once the instance withdraws the rights', async () => {
  const { remote, events, phase, shown, session, stop } = await associate();
  const former = shown.server!;
  remote.test.answer = request => request.operation === 'rights.read'
    ? { type: 'error', code: 'not_found', retryable: false } : undefined;
  await shown.association!.refresh();
  expect(phase()).toBe('denied');
  expect(events.at(-1)).toBe('closed');
  expect(former.isCurrent()).toBe(false);
  expect(session.current()).toBeNull();
  remote.test.answer = undefined;
  await shown.association!.refresh();
  expect(phase()).toBe('online');
  expect(session.current()?.live.isCurrent()).toBe(true);
  expect(former.isCurrent()).toBe(false);
  stop();
});

it('sends nothing to a relay that does not announce the contract', async () => {
  const setup = desktop();
  setup.remote.test.contracts = ['macro-pilot-2'];
  await setup.session.openLink(setup.remote.link);
  await until(() => setup.phase() === 'incompatible');
  expect(setup.remote.sent).toEqual([]);
  setup.stop();
});

it('refuses a link for another relay, a signed-out session and a malformed link', async () => {
  const { session, remote, shown, stop } = desktop();
  expect(await session.openLink(remote.link.replace('relay.example', 'other.example'))).toBe('relay_mismatch');
  expect(await session.openLink('macro')).toBe('invalid_link');
  for (const text of [remote.link.replace('https', 'http'), remote.link.replace('#', '?'), remote.link + '&secret=other',
    remote.link + '&extra=1', remote.link.slice(0, -1), remote.link.replace('https://', 'https://user@')]) {
    expect(parseAssociationLink(text), text).toBeNull();
  }
  expect(shown.association).toBeNull();
  remote.test.current = false;
  remote.notify();
  expect(await session.openLink(remote.link)).toBe('signed_out');
  expect(remote.sent).toEqual([]);
  stop();
});

it('cancelling a link shows the known server again, and forgetting removes it', async () => {
  const { remote, storage, session, phase, shown, events, stop } = await associate();
  const known = shown.association;
  await session.openLink(remote.link);
  // Already used: the known server keeps running under the refused link.
  await until(() => phase() === 'invalid');
  expect(shown.server!.isCurrent()).toBe(true);
  session.dismiss();
  expect(shown.association).toBe(known);
  await session.forget();
  expect(shown.association).toBeNull();
  expect(events.at(-1)).toBe('closed');
  expect([...storage.values.values()].join()).not.toContain('instance-synthetic');
  stop();
});

it('joins a server that another device already uses, once that device has answered', async () => {
  const first = await associate();
  const { live, association } = first.session.current()!;
  const { relayOrigin: relay_origin, ...holder } = live.scope;
  const answer = { relay_origin, ...holder, ...association };
  first.stop();

  // Same relay and instance, with nothing stored on this computer.
  const { session, phase, storage, remote, stop } = desktop(first.remote);
  await until(() => true);
  const own = (await session.accessCode('Bureau'))!;
  expect(readDeviceCode(own.code)).toMatchObject({ ...holder, label: 'Bureau', public_key: remote.vault.get('key') });
  expect(own.check).toBe(keyCheck(remote.vault.get('key')!));
  remote.sent.length = 0;
  expect(await session.acceptAccess('macro-access-1:broken')).toBe('invalid_code');
  expect(await session.acceptAccess(writeServerCode({ ...answer, session_id: 'session-other' }))).toBe('other_device');
  expect(await session.acceptAccess(writeServerCode({ ...answer, relay_origin: 'https://other.example' }))).toBe('other_device');
  expect(remote.sent).toEqual([]);
  expect(await session.acceptAccess(writeServerCode(answer))).toBe('accepted');
  await until(() => phase() === 'online');
  expect(await session.acceptAccess(writeServerCode(answer))).toBe('already_associated');
  stop();

  const restarted = desktop(remote, storage);
  await until(() => restarted.phase() === 'online', 'joined server after a restart');
  restarted.stop();
});

it('does not reach an instance with other keys, even from an accepted code', async () => {
  const first = await associate();
  const { live, association } = first.session.current()!;
  const { relayOrigin: relay_origin, ...holder } = live.scope;
  first.stop();
  const { session, phase, stop } = desktop(first.remote);
  const forged = { ...association, binding: { ...association.binding, instance_encryption_public_key: 'BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU' } };
  expect(await session.acceptAccess(writeServerCode({ relay_origin, ...holder, ...forged }))).toBe('accepted');
  await until(() => phase() === 'offline');
  expect(session.current()).toBeNull();
  stop();
});

async function withPublication() {
  const remote = syntheticServer();
  remote.test.extensions.push('macro-server-device-rights-1');
  const setup = await associate(desktop(remote));
  remote.test.generation = 2;
  await setup.shown.association!.refresh();
  remote.sent.length = 0;
  remote.test.intercept = (request, reply) => request.type === 'sealed'
    ? { contract: request.contract, outcome: 'refused', code: 'forbidden' } : reply;
  return setup;
}

it.each([
  { generation: 1 }, { device_id: 'device-other' }, { session_id: 'session-other' },
  { account_id: 'account-other' }, { instance_id: 'instance-other' }, { permissions: ['server.read'] },
])('ignores a stale, unrelated or inconsistent withdrawal %j', async patch => {
  const { remote, shown, phase, events, stop } = await withPublication();
  remote.test.published = { state: 'revoked', permissions: [], ...patch };
  await shown.association!.refresh();
  expect(remote.sent.map(item => item.route)).toEqual(['deliveries', 'rights']);
  expect(phase()).toBe('offline');
  expect(shown.association!.lastRead).toBeDefined();
  expect(events.slice(-2)).toEqual(['online', 'offline']);
  expect(shown.server!.isCurrent()).toBe(true);
  stop();
});

it('withdraws protected views only on a verified publication and never reuses a retired port', async () => {
  const { remote, shown, session, phase, stop } = await withPublication();
  const old = shown.server!;
  remote.test.published = { state: 'revoked', generation: 3, permissions: [] };
  await shown.association!.refresh();
  expect(phase()).toBe('denied');
  expect(shown.association!.lastRead).toBeUndefined();
  expect(session.current()).toBeNull();
  expect(remote.sent[1].message).toEqual({ contract: 'macro-server-1', extension: 'macro-server-device-rights-1',
    request_id: expect.any(String), instance_id: old.binding.instance_id });
  await expect(old.sealed({})).rejects.toThrow('context_changed');
  await expect(old.relay({})).rejects.toThrow('context_changed');
  expect(remote.sent).toHaveLength(2);
  remote.test.intercept = undefined;
  await shown.association!.refresh();
  expect(session.current()).toBeNull();
  remote.test.generation = 4;
  await shown.association!.refresh();
  expect(phase()).toBe('online');
  expect(old.isCurrent()).toBe(false);
  stop();
});

it.each([['unauthorized', 401], ['forbidden', 403]] as const)(
  'preserves an HTTP %s when a subsequent rights lookup cannot explain it',
  async (code, status) => {
    const { remote, shown, stop } = await withPublication();
    const live = shown.server!;
    const failure = new PilotClientError(code, status, false, 'original-delivery');
    remote.test.intercept = request => {
      if (request.type === 'sealed') throw failure;
      throw new PilotClientError('not_found', 404);
    };
    try {
      await expect(live.sealed({ ...revoke, account_id: live.scope.account_id, instance_id: live.binding.instance_id,
        rights_generation: live.generation })).rejects.toBe(failure);
      expect(remote.sent.filter(item => item.route === 'deliveries')).toHaveLength(1);
    } finally { stop(); }
  },
);

it('keeps the previous read offline if Connect cannot verify rights and blocks new instance commands', async () => {
  const { remote, shown, phase, stop } = await withPublication();
  const refuse = remote.test.intercept!;
  remote.test.intercept = (request, reply) => {
    if (request.extension) throw new Error('unavailable');
    return refuse(request, reply);
  };
  await shown.association!.refresh();
  expect(phase()).toBe('offline');
  expect(shown.server!.isCurrent()).toBe(true);
  await expect(shown.server!.sealed(revoke)).rejects.toThrow('offline');
  expect(remote.sent.map(item => item.route)).toEqual(['deliveries', 'rights']);
  stop();
});

it('distinguishes a missing read permission from withdrawal', async () => {
  const { remote, shown, phase, stop } = await withPublication();
  remote.test.published = { permissions: ['runs.read'] };
  await shown.association!.refresh();
  expect(phase()).toBe('restricted');
  expect(shown.association!.missingPermission).toBe('server.read');
  expect(shown.server!.isCurrent()).toBe(false);
  stop();
});

it('explains a missing action permission, reads the remaining grant and never replays the operation', async () => {
  const { remote, shown, phase, events, stop } = await withPublication();
  const old = shown.server!;
  remote.test.permissions = ['server.read', 'runs.read'];
  remote.test.generation++;
  const refuse = remote.test.intercept!;
  remote.test.intercept = (request, reply) => request.operation === 'rights.set' ? refuse(request, reply) : reply;
  await expect(old.sealed({ ...revoke, account_id: old.scope.account_id, instance_id: old.binding.instance_id,
    rights_generation: old.generation })).rejects.toThrow('unavailable');
  await until(() => phase() === 'online');
  expect(events).toContain('unknown');
  expect(shown.association!.missingPermission).toBe('devices.manage');
  expect(shown.server!.permissions).toEqual(remote.test.permissions);
  expect(remote.sent.map(item => item.message.operation ?? item.route)).toEqual(['rights.set', 'rights', 'rights.read', 'capabilities.read']);
  stop();
});

it('checks ordinary inventory before marking an older publication server offline', async () => {
  const { remote, phase, shown, stop } = await associate();
  const server = shown.server!;
  const request = { contract: 'macro-server-1', type: 'request', operation: 'inventory.read', request_id: 'request-legacy-01',
    account_id: server.scope.account_id, instance_id: server.binding.instance_id, rights_generation: server.generation,
    body: { publication_source: { library_id: 'library-test', system_id: 'system-test', version: 1 } } };
  remote.test.answer = message => message.operation === 'inventory.read' ? { result: {
    space_id: server.binding.space_id, server_label: 'Synthetic', observed_at: new Date(remote.test.now).toISOString(),
    rights: { account_id: server.scope.account_id, session_id: server.scope.session_id, device_id: server.scope.device_id,
      instance_id: server.binding.instance_id, generation: server.generation, state: 'granted', permissions: server.permissions },
    deployments: [], runs: [], runs_truncated: false,
  } } : undefined;
  remote.test.intercept = (message, reply) => message.request_id === request.request_id
    ? { contract: request.contract, outcome: 'refused', code: 'forbidden' } : reply;
  try {
    await expect(server.sealed(request)).rejects.toThrow('unavailable');
    expect(phase()).toBe('online');
    const reads = remote.opened.filter(message => message.operation === 'inventory.read');
    expect(reads.map(message => message.body)).toEqual([request.body, {}]);
    expect(reads[1].request_id).not.toBe(request.request_id);
  } finally { stop(); }
});
