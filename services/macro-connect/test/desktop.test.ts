// The client of Desktop, unchanged, against the service: session token, link,
// HMAC, HPKE and receipt. The space is the double of the recipe, not Rust.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { TestRelay } from '../../../dev/macro-server/relay/relay';
import { keyPair, open, seal } from '../../../dev/macro-server/relay/hpke';
import { TestSpace } from '../../../dev/macro-server/relay/space';
import { newComputer, startDesktop, until, type Computer } from './desktop';
import { Harness } from './support';

let connect: Harness;
let space: TestSpace;
beforeEach(() => {
  connect = new Harness();
  // It only uses the origin and the certificate of its relay.
  space = new TestSpace(connect as unknown as TestRelay);
});
afterEach(async () => {
  await space.stop();
  expect(connect.failures).toEqual([]);
  await connect.stop();
});

const desktop = (computer: Computer, lose?: (operation: string) => boolean) => startDesktop(computer, {
  lose,
  // One public origin in production, where a router sends /pilot/v1 to the account
  // service. The new Response hides the other address, that the client refuses.
  async fetch(url, init) {
    const target = url.startsWith(`${connect.origin}/pilot/v1/`) ? url.replace(connect.origin, connect.accounts.origin) : url;
    const { body, status, headers } = await fetch(target, { ...init, tls: { ca: connect.certificate } });
    return new Response(body, { status, headers });
  },
  newKey: () => {
    const pair = keyPair();
    return { public: pair.public, seal: (recipient, associated, message) => seal(pair, recipient, associated, message),
      open: (sender, encapsulated, associated, ciphertext) => open(pair, sender, encapsulated, associated, ciphertext) };
  },
});

test('Desktop associates a server, reads it sealed, and finds a lost receipt after a restart', async () => {
  const computer = newComputer(connect.origin, connect.accounts, connect.accounts.open());
  const first = desktop(computer, operation => operation === 'association.confirm');
  await first.client.initialize();
  const link = await space.offer();
  await until(() => first.client.getState().status === 'connected', 'account');
  expect(await first.session.openLink(link)).toBe('opened');
  await until(() => first.phase() === 'review', 'review');
  await first.association()!.confirm();
  expect(first.phase()).not.toBe('online');
  first.stop();

  const second = desktop(computer);
  await second.client.initialize();
  await until(() => second.phase() === 'online', 'online');
  expect(space.requests.map(({ operation }) => operation)).toContain('capabilities.read');
  second.stop();
  expect(connect.dump()).not.toContain(space.secret);
});

test('Desktop distinguishes a withdrawn device from a signed-out account and reads restored rights', async () => {
  const login = connect.accounts.open();
  const app = desktop(newComputer(connect.origin, connect.accounts, login));
  try {
    await app.client.initialize();
    const link = await space.offer();
    await until(() => app.client.getState().status === 'connected', 'account');
    await app.session.openLink(link);
    await until(() => app.phase() === 'review', 'review');
    await app.association()!.confirm();
    await until(() => app.phase() === 'online', 'online');

    await space.publishAccess(null);
    const count = space.requests.length;
    await app.association()!.refresh();
    expect(app.phase()).toBe('denied');
    expect(space.requests.length).toBe(count);
    expect(app.client.getState().status).toBe('connected');

    await space.publishAccess(['server.read']);
    await app.association()!.refresh();
    expect(app.phase()).toBe('online');
    const live = app.session.current()!.live;
    expect(live.permissions).toEqual(['server.read']);
    const before = space.requests.length;
    await expect(live.sealed({
      contract: 'macro-server-1', type: 'request', request_id: crypto.randomUUID(),
      account_id: live.scope.account_id, instance_id: live.binding.instance_id, rights_generation: live.generation,
      operation: 'run.stop', body: { operation_id: crypto.randomUUID(), run_id: 'run-missing' },
    })).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    expect(space.requests.length).toBe(before);
    expect(app.association()!.missingPermission).toBe('runs.stop');
    expect(app.phase()).toBe('online');
  } finally {
    app.stop();
  }
});

test('Desktop signs out once the account service ends its session', async () => {
  const login = connect.accounts.open();
  const app = desktop(newComputer(connect.origin, connect.accounts, login));
  await app.client.initialize();
  const link = await space.offer();
  await until(() => app.client.getState().status === 'connected', 'account');
  await app.session.openLink(link);
  await until(() => app.phase() === 'review', 'review');
  await app.association()!.confirm();
  await until(() => app.phase() === 'online', 'online');

  connect.accounts.sessions.delete(login.token);
  await app.association()!.refresh();
  await until(() => app.client.getState().status === 'signed_out', 'end of the session');
  expect(app.client.getState().sessionEndReason).toBe('session_revoked');
  expect(app.session.current()).toBeNull();
  app.stop();
});
