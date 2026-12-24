// The client of Desktop, unchanged, against the service: session token, link,
// HMAC, HPKE and receipt. The space is the double of the recipe, not Rust.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { TestRelay } from '../../../dev/macro-server/relay/relay';
import { keyPair, open, seal, type KeyPair } from '../../../dev/macro-server/relay/hpke';
import { TestSpace } from '../../../dev/macro-server/relay/space';
import { desktopServerContract } from '../../../src/services/macroPilot/macroServerContract';
import { MacroPilotNativeClient, type PilotClientDependencies } from '../../../src/services/macroPilot/nativeClient';
import type { ServerAssociation } from '../../../src/services/macroPilot/serverAssociation';
import { createServerSession } from '../../../src/services/macroPilot/serverSession';
import { Harness, type Login } from './support';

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

async function until<T>(read: () => T, what: string): Promise<NonNullable<T>> {
  const deadline = Date.now() + 8_000;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

/** What survives a restart of Desktop. */
function newComputer({ token, device }: Login) {
  const { account, device_session } = connect.accounts.sessions.get(token)!;
  return { settings: new Map<string, string>(), vault: new Map([[`session_token:${device.session_id}`, token]]), key: undefined as KeyPair | undefined,
    values: { macro_pilot_native_v1: { configurationId: 'config:test-01', relayOrigin: connect.origin, account, deviceSession: device_session, pendingSecretCleanup: [] } } as Record<string, unknown> };
}

function desktop(computer: ReturnType<typeof newComputer>, lose: (operation: string) => boolean = () => false) {
  const name = (scope: { kind: string; resource_id: string }) => `${scope.kind}:${scope.resource_id}`;
  const client = new MacroPilotNativeClient({
    // One public origin in production. Here a router would send /pilot/v1 to the account service.
    fetch: (async (input, init) => {
      const url = String(input);
      const target = url.startsWith(`${connect.origin}/pilot/v1/`) ? url.replace(connect.origin, connect.accounts.origin) : url;
      const { method, headers, body, signal } = init!;
      const response = await fetch(target, { method, headers, body, signal, redirect: 'error', tls: { ca: connect.certificate } });
      if (body && lose(JSON.parse(String(body)).operation)) { await response.arrayBuffer(); throw new Error('lost reply'); }
      const echoed = new Headers(response.headers);
      echoed.set('x-request-id', new Headers(headers).get('x-request-id')!);
      return new Response(response.body, { status: response.status, headers: echoed });
    }) as PilotClientDependencies['fetch'],
    getStateSnapshot: async () => structuredClone({ schemaVersion: 1, values: computer.values }),
    setStateValue: async (key, value) => { computer.values[key] = structuredClone(value); return { schemaVersion: 1, values: computer.values }; },
    secretRead: async scope => computer.vault.get(name(scope)) ?? null,
    secretWrite: async (scope, value) => { computer.vault.set(name(scope), value); },
    secretDelete: async scope => { computer.vault.delete(name(scope)); },
    vaultActivate: async () => ({ generation: '1', status: 'ready' }),
    vaultInvalidate: async () => ({ generation: '2', status: 'ready' }),
    serverDeviceKey: async (_scope, _generation, create) => {
      if (create) computer.key ??= keyPair();
      return computer.key?.public ?? null;
    },
    serverSeal: async (_scope, _generation, { recipientPublicKey, associatedData, message }) => seal(computer.key!, recipientPublicKey, associatedData, message),
    serverOpen: async (_scope, _generation, { senderPublicKey, encapsulatedKey, associatedData, ciphertext }) =>
      open(computer.key!, senderPublicKey, encapsulatedKey, associatedData, ciphertext),
    randomBytes: size => crypto.getRandomValues(new Uint8Array(size)),
    sha256: async value => new Uint8Array(createHash('sha256').update(value).digest()),
    now: () => new Date(),
  });
  const app = { client, association: null as ServerAssociation | null, phase: () => app.association?.snapshot().phase, session: null as unknown as ReturnType<typeof createServerSession>, stop: () => {} };
  app.session = createServerSession({
    transport: client.serverTransport(), contract: desktopServerContract,
    storage: {
      async dbGetAppSetting(key) {
        const value_json = computer.settings.get(key);
        return value_json === undefined ? null : { key, value_json, updated_at: '' };
      },
      async dbCompareAndSwapAppSetting({ key, valueJson, expectedValueJson }) {
        const applied = (computer.settings.get(key) ?? null) === expectedValueJson;
        if (applied) computer.settings.set(key, valueJson);
        return { applied };
      },
    },
    surfaces: { online: () => {}, offline: () => {}, closed: () => {} },
    publish: association => { app.association = association; },
  });
  app.stop = app.session.start();
  return app;
}

test('Desktop associates a server, reads it sealed, and finds a lost receipt after a restart', async () => {
  const computer = newComputer(connect.accounts.open());
  const first = desktop(computer, operation => operation === 'association.confirm');
  await first.client.initialize();
  const link = await space.offer();
  await until(() => first.client.getState().status === 'connected', 'account');
  expect(await first.session.openLink(link)).toBe('opened');
  await until(() => first.phase() === 'review', 'review');
  await first.association!.confirm();
  expect(first.phase()).not.toBe('online');
  first.stop();

  const second = desktop(computer);
  await second.client.initialize();
  await until(() => second.phase() === 'online', 'online');
  expect(space.requests.map(({ operation }) => operation)).toContain('capabilities.read');
  second.stop();
  expect(connect.dump()).not.toContain(space.secret);
});
