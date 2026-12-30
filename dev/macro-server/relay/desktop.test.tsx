// Desktop journey over the disposable relay: native Connect client, session,
// stores and React views are the ones of the application. See README.md for what
// stays simulated.
import { afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRoot, type Root } from 'react-dom/client';
import type { Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { ServerAssociationSection } from '../../../src/components/settings/views/ServerAssociationSection';
import { ServerProvidersSection } from '../../../src/components/settings/views/ServerProvidersSection';
import { ServerPairingSection } from '../../../src/components/settings/views/ServerPairingSection';
import OperateServerPanel from '../../../src/components/operate/OperateServerPanel';
import { closeServerItem, operateSelectionSnapshot, useOperateSelection } from '../../../src/services/operateWorkspace';
import { useOperateInboxStore } from '../../../src/stores/useOperateInboxStore';
import OperateServerNavigator from '../../../src/components/operate/OperateServerNavigator';
import ArchitectLaunchDialog from '../../../src/components/operate/ArchitectLaunchDialog';
import { startMacroServerSession } from '../../../src/composition/macroServerSession';
import i18n from '../../../src/i18n';
import { loadTranslation } from '../../../src/i18n/resources';
import { MacroPilotNativeClient, type PilotClientDependencies } from '../../../src/services/macroPilot/nativeClient';
import { useArchitectLaunchStore } from '../../../src/stores/useArchitectLaunchStore';
import { useMacroServerStore } from '../../../src/stores/useMacroServerStore';
import { installTauriRuntimeMock, removeTauriRuntimeMock } from '../../../src/test-utils/tauriRuntime';
import { keyPair, open, seal, type KeyPair } from './hpke';
import { PREFIX, TestRelay } from './relay';
import { nativeDependencies, startDesktopIpc } from './desktopIpc';
import { TestSpace } from './space';

const version = { blueprintId: 'daily-summary', number: 1 };
const archive = Buffer.from('synthetic archive');
const settings = '{"schemaVersion":1}';
const digest = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const server = (key: string) => i18n.t(`agsdl.inbox.server.${key}`, { ns: 'agsdl' }) as string;
const deploy = (key: string) => i18n.t(`agsdl.deploy.${key}`, { ns: 'agsdl' }) as string;

const binary = process.env.MACRO_DESKTOP_TEST_BIN;
let ipc: ReturnType<typeof startDesktopIpc> | undefined;
let directory: string;
let relay: TestRelay;
let space: TestSpace;
let computer: ReturnType<typeof newComputer>;
const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

/** What survives a restart of Desktop: database, vault and Connect state. */
function newComputer() {
  const file = join(directory, 'desktop.db');
  const { account_id, session_id, device_id } = relay.openDevice('account:github:583231');
  const token = relay.deviceToken(session_id);
  const account = { contract_version: '1.0', type: 'account', account_id,
    identity: { provider: 'github', subject: '583231', login: 'octocat' }, revision: 1 };
  const session = { contract_version: '1.0', type: 'device_session', ref: { type: 'session', account_id, session_id }, device_id,
    state: 'active', issued_at: new Date(Date.now() - 60_000).toISOString(), expires_at: new Date(Date.now() + 86_400_000).toISOString(), revision: 1 };
  return { file, token, account, session, vault: new Map([[`session_token:${session_id}`, token]]), device: undefined as KeyPair | undefined,
    values: { macro_pilot_native_v1: { configurationId: 'config:recipe-01', relayOrigin: relay.origin, account, deviceSession: session, pendingSecretCleanup: [] } } as Record<string, unknown> };
}

function database<T>(work: (db: Database) => T): T {
  const db = new Database(computer.file);
  try {
    db.run('CREATE TABLE IF NOT EXISTS app_settings(key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL)');
    return work(db);
  } finally { db.close(); }
}
const stored = () => database(db => JSON.stringify(db.query('SELECT * FROM app_settings').all()));

const commands: Record<string, (args: Wire) => unknown> = {
  db_upsert_session_context_state: ({ input }) => ({ ...input, updated_at: new Date().toISOString() }),
  state_set_value: ({ key, value }) => {
    computer.values[key] = structuredClone(value);
    return structuredClone({ schemaVersion: 1, values: computer.values });
  },
  db_get_app_setting: ({ key }) => database(db => db.query('SELECT * FROM app_settings WHERE key = ?').get(key)),
  db_compare_and_swap_app_setting: ({ key, expectedValueJson, valueJson }) => database(db => ({ applied: (expectedValueJson === null
    ? db.run('INSERT OR IGNORE INTO app_settings VALUES (?, ?, CURRENT_TIMESTAMP)', [key, valueJson])
    : db.run('UPDATE app_settings SET value_json = ? WHERE key = ? AND value_json = ?', [valueJson, key, expectedValueJson])).changes === 1 })),
  architect_launch_prepare: () => ({ version, startMessageRequired: false, permissions: { agents: {}, mcpServers: {} }, remoteMcp: {}, remoteMcpSetup: {} }),
  architect_list_projects: () => [{ id: 'samples', name: 'Examples' }],
  architect_list_blueprints: () => [{ id: version.blueprintId, name: 'Rapport', projectId: 'samples',
    archived: false, revision: 1, origin: null, conversationId: null }],
  architect_publication_source: () => ({ key: version, artifactId: 'artifact-1', archiveSha256: digest(archive), settingsSha256: digest(settings), settings }),
  architect_publication_archive: () => [...archive],
};

/** Requests of the device, by outcome for the network. */
type Loss = 'reply' | 'request';
async function desktop({ up = true, lose = () => undefined }: { up?: boolean; lose?: (operation: string) => Loss | undefined } = {}) {
  const network = { up, lose };
  const name = (scope: { kind: string; resource_id: string }) => `${scope.kind}:${scope.resource_id}`;
  const request = (async (input, init) => {
    const url = String(input);
    if (!network.up) throw new Error('offline');
    if (url.endsWith('/pilot/v1/me')) {
      return Response.json({ transport_version: '1.0', account: computer.account, device_session: computer.session },
        { headers: { 'x-request-id': new Headers(init?.headers).get('x-request-id')! } });
    }
    if (!url.startsWith(relay.origin + PREFIX)) throw new Error('unexpected request');
    const loss = init?.body ? network.lose(JSON.parse(String(init.body)).operation) : undefined;
    if (loss === 'request') throw new Error('lost request');
    const { method, headers, body, signal } = init!;
    const response = await fetch(url, { method, headers, body, signal, redirect: 'error', tls: { ca: relay.certificate } });
    if (loss === 'reply') { await response.arrayBuffer(); throw new Error('lost reply'); }
    return response;
  }) as PilotClientDependencies['fetch'];
  const client = new MacroPilotNativeClient({
    fetch: request,
    getStateSnapshot: async () => structuredClone({ schemaVersion: 1, values: computer.values }),
    setStateValue: async (key, value) => { computer.values[key] = structuredClone(value); return { schemaVersion: 1, values: computer.values }; },
    secretRead: async scope => computer.vault.get(name(scope)) ?? null,
    secretWrite: async (scope, value) => { computer.vault.set(name(scope), value); },
    secretDelete: async scope => { computer.vault.delete(name(scope)); },
    vaultActivate: async () => ({ generation: '1', status: 'ready' }),
    vaultInvalidate: async () => ({ generation: '2', status: 'ready' }),
    serverDeviceKey: async (_scope, _generation, create) => {
      if (create) computer.device ??= keyPair();
      return computer.device?.public ?? null;
    },
    serverSeal: async (_scope, _generation, { recipientPublicKey, associatedData, message }) => seal(computer.device!, recipientPublicKey, associatedData, message),
    serverOpen: async (_scope, _generation, { senderPublicKey, encapsulatedKey, associatedData, ciphertext }) =>
      open(computer.device!, senderPublicKey, encapsulatedKey, associatedData, ciphertext),
    ...(binary && nativeDependencies),
    randomBytes: size => crypto.getRandomValues(new Uint8Array(size)),
    sha256: async value => new Uint8Array(createHash('sha256').update(value).digest()),
    now: () => new Date(),
  });
  const stop = startMacroServerSession(client);
  const host = document.createElement('div');
  document.body.append(host);
  const root: Root = createRoot(host);
  function Application() {
    const selection = useOperateSelection();
    const association = useMacroServerStore(state => state.association);
    const providers = useMacroServerStore(state => state.providers);
    const publishing = useArchitectLaunchStore(state => state.window);
    return <>
      <ServerPairingSection />
      {association && <ServerAssociationSection service={association} />}
      {providers && <ServerProvidersSection service={providers} />}
      <OperateServerNavigator />
      {selection.kind === 'server' && <OperateServerPanel target={selection.server} />}
      {publishing && <ArchitectLaunchDialog />}
    </>;
  }
  root.render(<Application />);
  const app = { client, network, host, quit() { root.unmount(); closeServerItem(); stop(); host.remove(); running = undefined; } };
  running = app;
  // A fresh WebKit process must answer the first IPC before the UI assertions
  // start their timers. A failed initialization should fail the test directly.
  await client.initialize();
  return app;
}
let running: { quit(): void } | undefined;

async function until<T>(read: () => T, what: string): Promise<NonNullable<T>> {
  const deadline = Date.now() + 8_000;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}\n${document.body.textContent}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
const shows = (text: string) => until(() => document.body.textContent!.includes(text), text);
const button = (label: string) => [...document.querySelectorAll('button')].find(item => item.textContent?.trim() === label && !item.disabled);
const press = async (label: string) => (await until(() => button(label), `button ${label}`)).click();
const openCard = async (kind: 'request' | 'run') =>
  (await until(() => document.querySelector<HTMLButtonElement>(`[data-operate-server="${kind}"] [data-operate-open-thread]`), kind)).click();
const answerField = () => document.querySelector<HTMLInputElement>(`input[aria-label="${server('control.reply')}"]`);
async function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  field.focus();
  Object.getOwnPropertyDescriptor(field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}
const count = (operation: string) => space.requests.filter(item => item.operation === operation).length;

async function pair() {
  const link = await space.offer();
  await press(i18n.t('settings.serverDevices.start'));
  await type(await until(() => document.querySelector<HTMLInputElement>('input[type="password"]'), 'link field'), link);
  await press(i18n.t('common.continue'));
  await press(i18n.t('settings.server.confirm'));
}
const online = () => shows(i18n.t('settings.server.online'));

// A native scenario starts two independent desktop processes. Each UI action
// still has the same eight-second deadline, including after a restart.
setDefaultTimeout(binary ? 90_000 : 30_000);
beforeAll(async () => { i18n.addResourceBundle('en', 'translation', await loadTranslation('en'), true, true); });
async function restartNative() {
  if (!binary) return;
  await ipc?.stop();
  ipc = startDesktopIpc(binary, directory);
}

async function nativeSession() {
  const { configurationId: configuration_id, relayOrigin: relay_origin } = computer.values.macro_pilot_native_v1 as Wire;
  const owner_id = computer.session.ref.session_id;
  const { generation } = await nativeDependencies.vaultActivate({ configuration_id, relay_origin, owner_id });
  return { generation, scope: { configuration_id, relay_origin, resource_id: owner_id } };
}

async function devicePublicKey() {
  if (!binary) return computer.device?.public;
  const { generation, scope } = await nativeSession();
  const key = { ...scope, kind: 'server_device_key' as const };
  await expect(nativeDependencies.secretRead(key, generation)).rejects.toBe('invalid_scope');
  return nativeDependencies.serverDeviceKey(key, generation, false);
}

beforeEach(async () => {
  environment.IS_REACT_ACT_ENVIRONMENT = false;
  directory = mkdtempSync(join(tmpdir(), 'macro-test-desktop-'));
  relay = new TestRelay({ pollMs: 200 });
  space = new TestSpace(relay);
  computer = newComputer();
  await restartNative();
  installTauriRuntimeMock(async (command, args) => {
    if (ipc && !command.startsWith('architect_')) return ipc.invoke(command, args);
    if (!commands[command]) throw new Error(`unavailable: ${command}`);
    return commands[command](args ?? {});
  });
  if (binary) {
    await nativeDependencies.setStateValue('macro_pilot_native_v1', computer.values.macro_pilot_native_v1);
    const { generation, scope } = await nativeSession();
    await nativeDependencies.secretWrite({ ...scope, kind: 'session_token' }, computer.token, generation);
  }
});
afterEach(async () => {
  running?.quit();
  useOperateInboxStore.getState().setFilter({});
  useArchitectLaunchStore.setState({ window: null });
  await space?.stop();
  await relay?.stop();
  await ipc?.stop();
  ipc = undefined;
  removeTauriRuntimeMock();
  rmSync(directory, { recursive: true, force: true });
  environment.IS_REACT_ACT_ENVIRONMENT = true;
});

test('finds a confirmed server again when only the reply of its confirmation was lost', async () => {
  const first = await desktop({ lose: operation => operation === 'association.confirm' ? 'reply' : undefined });
  await pair();
  await shows(i18n.t('settings.server.recover'));
  const originalKey = await devicePublicKey();
  expect(originalKey).toBeTruthy();
  first.quit();
  await restartNative();

  // Desktop starts without a network, which returns later.
  const second = await desktop({ up: false });
  expect(second.client.getState().status).toBe('offline');
  second.network.up = true;
  await second.client.initialize();
  await online();
  await shows('Quel jour ?');
  expect(await devicePublicKey()).toBe(originalKey);
  expect(stored()).not.toContain(space.secret);
  expect(stored()).not.toContain('confirmation_hmac');
  expect(stored()).not.toContain(computer.token);
});

test('answers a text question, corrects a refused text and recovers its receipt after a restart', async () => {
  const first = await desktop();
  await pair();
  await online();
  await openCard('request');
  await type(await until(answerField, 'answer field'), 'Lu');
  // Reading the inventory again keeps the draft of the person who is typing.
  const reads = count('inventory.read');
  const refreshed = useMacroServerStore.getState().operate!.stream.refresh();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(answerField()?.value).toBe('Lu');
  expect(button(server('control.send'))).toBeUndefined();
  expect(await refreshed).toBe(true);
  expect(count('inventory.read')).toBeGreaterThan(reads);
  expect(answerField()?.value).toBe('Lu');

  // The engine refuses two characters. The question stays open.
  await press(server('control.send'));
  await shows(server('control.unsupported'));
  expect(space.delivered).toEqual([]);

  first.network.lose = operation => operation === 'question.answer' ? 'reply' : operation === 'operation.read' ? 'request' : undefined;
  await until(() => button(server('control.decline')), 'open question');
  await type(await until(answerField, 'answer field'), 'Lundi');
  await press(server('control.send'));
  await until(() => space.delivered.length, 'delivered answer');
  await shows(server('control.uncertain'));
  first.quit();
  await restartNative();
  expect(document.body.textContent).toBe('');
  expect(stored()).not.toContain('Lundi');

  await desktop();
  await shows(server('control.answered'));
  await openCard('run');
  await shows('Synthèse du jour disponible');
  expect(space.delivered).toEqual(['Lundi']);
  expect(count('question.answer')).toBe(2);
  expect(answerField()).toBeNull();
});

test('reads a whole thread, then the whole report after a restart, until the run is deleted', async () => {
  const first = await desktop();
  await pair();
  await online();
  await openCard('request');
  await shows('Précisez la semaine.');
  await type(await until(answerField, 'answer field'), 'Lundi');
  await press(server('control.send'));
  await shows('Synthèse du jour disponible');
  first.quit();
  await restartNative();

  const second = await desktop();
  await openCard('run');
  await press(server('detail.more'));
  await shows('Fin du rapport 😀');
  const shown = [...document.querySelectorAll('[data-operate-server] section .whitespace-pre-wrap')].map(item => item.textContent);
  expect(shown).toEqual([space.report, 'Quel jour ?\nPrécisez la semaine.', 'Lundi']);
  // The relay and the database of Desktop never hold the text.
  for (const text of ['Ligne du rapport', 'Précisez', 'Lundi']) expect(stored()).not.toContain(text);
  expect(space.requests.filter(item => item.operation === 'run.read').map(item => [item.body.thread_id !== null, item.body.cursor !== null]))
    .toEqual([[true, false], [false, false], [false, false], [false, true]]);

  space.deleted = true;
  // Settings also have a button with this name. This one waits for the inventory.
  (await until(() => [...document.querySelectorAll<HTMLButtonElement>('[data-operate-server] section button')]
    .find(item => item.textContent === server('detail.refresh') && !item.disabled), 'detail refresh')).click();
  await shows(server('detail.gone'));
  expect(document.body.textContent).not.toContain('Ligne du rapport');
  await useMacroServerStore.getState().operate!.stream.refresh();
  await until(() => !document.querySelector('[data-operate-server="run"]'), 'removed run');
  second.quit();
});

test('offers to answer again when the answer never left', async () => {
  const first = await desktop({ lose: operation => ['question.answer', 'operation.read'].includes(operation) ? 'request' : undefined });
  await pair();
  await online();
  await openCard('request');
  await type(await until(answerField, 'answer field'), 'Mardi');
  await press(server('control.send'));
  await shows(server('control.uncertain'));
  first.quit();
  await restartNative();

  await desktop();
  await shows(server('control.missing'));
  await openCard('request');
  expect(count('question.answer')).toBe(0);
  await type(await until(answerField, 'answer field'), 'Mardi');
  await press(server('control.send'));
  await shows(server('control.answered'));
  expect(space.delivered).toEqual(['Mardi']);
});

test('publishes from Architect and recovers the lost confirmation after a restart', async () => {
  const first = await desktop();
  await pair();
  await online();
  const publish = async () => {
    await until(() => useArchitectLaunchStore.getState().publication, 'publication service');
    useArchitectLaunchStore.getState().deploy(version, 'Rapport');
  };
  await publish();
  await press(deploy('prepare'));
  await until(() => button(deploy('confirm')), 'plan');
  first.network.lose = operation => operation === 'publication.confirm' ? 'reply' : undefined;
  await press(deploy('confirm'));
  await shows(deploy('unknown'));
  first.quit();
  await restartNative();
  useArchitectLaunchStore.setState({ window: null });

  await desktop();
  await publish();
  await press(deploy('check'));
  await shows(deploy('applied'));
  expect(count('publication.confirm')).toBe(1);
  // A local filter can hide every server card. The authenticated receipt
  // still opens exactly this deployment without issuing any other mutation.
  const filter = { query: 'not-in-the-inventory', systemId: 'other-local-system' };
  useOperateInboxStore.getState().setFilter(filter);
  await press(deploy('viewInOperate'));
  await until(() => document.querySelector('section h2')?.textContent?.includes('Rapport · v1'), 'deployment');
  expect(space.deployments).toHaveLength(1);
  expect(operateSelectionSnapshot()).toMatchObject({ kind: 'server', server: { kind: 'deployment',
    deploymentId: space.deployments[0].deployment_id, minimumRevision: 1 } });
  if (!binary) expect(computer.values.lastActiveMode).toBe('Implement');
  expect(count('run.launch')).toBe(0);
  expect(count('schedule.create')).toBe(0);
  await press(server('panel.back'));
  expect(useOperateInboxStore.getState().filter).toEqual(filter);
});

test('configures two providers, rotates a key and reads the default after a restart', async () => {
  const first = await desktop();
  await pair();
  await online();
  for (const alias of ['first', 'second']) {
    await press(i18n.t('settings.server.providers.add'));
    const form = await until(() => document.querySelector('input[placeholder="openai"]')?.closest('form'), 'provider form');
    await type(form.querySelector<HTMLInputElement>('input[placeholder="openai"]')!, alias);
    await type(form.querySelector<HTMLInputElement>('input[type="url"]')!, 'https://' + alias + '.example.test/v1');
    await type(form.querySelector('textarea')!, 'model-a');
    const key = form.querySelector<HTMLInputElement>('input[type="password"]')!;
    await type(key, 'synthetic-key-' + alias);
    await press(i18n.t('common.save'));
    await until(() => !form.isConnected, 'saved provider');
    expect(key.value).toBe('');
  }
  await press(i18n.t('settings.server.providers.rotate'));
  const field = await until(() => document.querySelector<HTMLInputElement>('form input[type="password"]'), 'replacement key');
  await type(field, 'synthetic-key-renewed');
  await press(i18n.t('settings.server.access.save'));
  await until(() => !field.isConnected, 'renewed key');
  expect([...space.providers.vault.values()]).toEqual(['synthetic-key-renewed', 'synthetic-key-second']);
  first.quit();
  await restartNative();
  await desktop();
  await online();
  await shows('second/model-a');
  const settings = useMacroServerStore.getState().providers!.snapshot().settings!;
  expect(settings.default_model).toBe('first/model-a');
  expect(settings.connections.map(item => item.generation)).toEqual([2, 1]);
  expect(count('providers.configure')).toBe(2);
  expect(count('providers.renew')).toBe(1);
  expect(stored() + document.body.innerHTML + JSON.stringify(settings)).not.toContain('synthetic-key-');
});
