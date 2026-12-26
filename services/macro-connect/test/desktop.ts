// The client of Desktop, unchanged, for the tests of the service and for the
// recipe with the installed server. Only Tauri is replaced: network, settings,
// vault and the key of the device.
import { createHash } from 'node:crypto';
import type { Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { desktopServerContract } from '../../../src/services/macroPilot/macroServerContract';
import { MacroPilotNativeClient, type PilotClientDependencies } from '../../../src/services/macroPilot/nativeClient';
import type { ServerAssociation } from '../../../src/services/macroPilot/serverAssociation';
import { createServerSession, type ServerSurfaces } from '../../../src/services/macroPilot/serverSession';
import type { RevocationStorage } from '../../../src/services/operateRevocationJournal';
import type { Login, SyntheticAccounts } from './accounts';

type Awaitable<T> = T | Promise<T>;
export interface DeviceKey {
  readonly public: string;
  seal(recipientPublicKey: string, associatedData: string, message: string): Awaitable<{ encapsulatedKey: string; ciphertext: string }>;
  open(senderPublicKey: string, encapsulatedKey: string, associatedData: string, ciphertext: string): Awaitable<string>;
}

/** What survives a restart of Desktop. */
export function newComputer(origin: string, accounts: Pick<SyntheticAccounts, 'sessions'>, { token, device }: Login) {
  const { account, device_session } = accounts.sessions.get(token)!;
  const settings = new Map<string, string>();
  const storage: RevocationStorage = {
    async dbGetAppSetting(key) {
      const value_json = settings.get(key);
      return value_json === undefined ? null : { key, value_json, updated_at: '' };
    },
    async dbCompareAndSwapAppSetting({ key, valueJson, expectedValueJson }) {
      const applied = (settings.get(key) ?? null) === expectedValueJson;
      if (applied) settings.set(key, valueJson);
      return { applied };
    },
  };
  return { settings, storage, vault: new Map([[`session_token:${device.session_id}`, token]]), key: undefined as Awaitable<DeviceKey> | undefined,
    values: { macro_pilot_native_v1: { configurationId: 'config:test-01', relayOrigin: origin, account, deviceSession: device_session, pendingSecretCleanup: [] } } as Record<string, unknown> };
}
export type Computer = ReturnType<typeof newComputer>;

interface Options {
  fetch(url: string, init: RequestInit): Promise<Response>;
  newKey(): Awaitable<DeviceKey>;
  /** The answer to this operation arrives, but Desktop never reads it. */
  lose?(operation: string): boolean;
  surfaces?: ServerSurfaces;
}

export function startDesktop(computer: Computer, { fetch, newKey, lose = () => false, surfaces }: Options) {
  const name = (scope: { kind: string; resource_id: string }) => `${scope.kind}:${scope.resource_id}`;
  const client = new MacroPilotNativeClient({
    fetch: (async (input, init) => {
      const { method, headers, body, signal } = init!;
      const response = await fetch(String(input), { method, headers, body, signal, redirect: 'error' });
      if (body && lose((JSON.parse(String(body)) as Wire).operation)) { await response.arrayBuffer(); throw new Error('lost reply'); }
      return response;
    }) as PilotClientDependencies['fetch'],
    getStateSnapshot: async () => structuredClone({ schemaVersion: 1, values: computer.values }),
    setStateValue: async (key, value) => { computer.values[key] = structuredClone(value); return { schemaVersion: 1, values: computer.values }; },
    secretRead: async scope => computer.vault.get(name(scope)) ?? null,
    secretWrite: async (scope, value) => { computer.vault.set(name(scope), value); },
    secretDelete: async scope => { computer.vault.delete(name(scope)); },
    vaultActivate: async () => ({ generation: '1', status: 'ready' }),
    vaultInvalidate: async () => ({ generation: '2', status: 'ready' }),
    serverDeviceKey: async (_scope, _generation, create) => {
      if (create) computer.key ??= newKey();
      return (await computer.key)?.public ?? null;
    },
    serverSeal: async (_scope, _generation, { recipientPublicKey, associatedData, message }) =>
      (await computer.key)!.seal(recipientPublicKey, associatedData, message),
    serverOpen: async (_scope, _generation, { senderPublicKey, encapsulatedKey, associatedData, ciphertext }) =>
      (await computer.key)!.open(senderPublicKey, encapsulatedKey, associatedData, ciphertext),
    randomBytes: size => crypto.getRandomValues(new Uint8Array(size)),
    sha256: async value => new Uint8Array(createHash('sha256').update(value).digest()),
    now: () => new Date(),
  });
  let association: ServerAssociation | null = null;
  const session = createServerSession({
    transport: client.serverTransport(), contract: desktopServerContract, storage: computer.storage,
    surfaces: surfaces ?? { online: () => {}, offline: () => {}, closed: () => {} },
    publish: value => { association = value; },
  });
  return { client, session, stop: session.start(), association: () => association, phase: () => association?.snapshot().phase };
}
export type Desktop = ReturnType<typeof startDesktop>;

export async function until<T>(read: () => T, what: string, limit = 8_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + limit;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}
