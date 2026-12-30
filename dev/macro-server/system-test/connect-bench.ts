// Everything around the installed server in the recipe `ONLY=connect service.sh`,
// or the local native IPC recipe: the real service of services/macro-connect in
// its own process, synthetic accounts behind `/me`, and the client of Desktop.
// The disposable relay of `../relay` takes no part. In the VM, commands come
// from root over a private Unix socket. Locally the journey runs in process.
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServerSurfaces } from '../../../src/composition/macroServerSurfaces';
import { createServerDevices, type DeviceAccess } from '../../../src/services/macroPilot/serverDevices';
import { readDeviceCode } from '../../../src/services/macroPilot/serverAccessCodes';
import { selectOperateServerRows } from '../../../src/services/operateServerInbox';
import { createArchitectLaunchStore } from '../../../src/stores/useArchitectLaunchStore';
import type { OperateServerConnection } from '../../../src/stores/useMacroServerStore';
import type { Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { freePort, SyntheticAccounts, type Login } from '../../../services/macro-connect/test/accounts';
import { newComputer, startDesktop, until } from '../../../services/macro-connect/test/desktop';
import { ephemeralCertificate } from '../relay/certificate';
import { recipeDevice } from './recipe-device';
import { reportCommands } from './service-reports';

const [directory, recipe] = process.argv.slice(2);
// Static imports load the schemas. Stop before opening sockets or writing files.
if (directory === '--check-schemas' && !recipe) process.exit(0);
const PREFIX = '/pilot/v2/macro-server';
const certificate = ephemeralCertificate();
const tls = { ca: certificate.cert };
const accounts = new SyntheticAccounts(certificate);
writeFileSync(`${directory}/relay.pem`, certificate.cert, { mode: 0o644 });
writeFileSync(`${directory}/connect.key`, certificate.key, { mode: 0o600 });

// The one public origin, that the server and Desktop both use. It only routes,
// and notes what an operator of the service could see.
/** Credentials and ciphertexts, that the service must never write. */
const secrets = new Set<string>();
const operations = new Map<string, number>();
let sessions = 0;
const router = Bun.serve({
  hostname: '127.0.0.1', port: 0, tls: certificate, development: false,
  async fetch(request, server) {
    // The service holds a poll for 25 seconds and a delivery for 60.
    server.timeout(request, 0);
    const { pathname, search } = new URL(request.url);
    const origin = pathname.startsWith('/pilot/v1/') ? accounts.origin
      : pathname.startsWith(PREFIX) ? `https://127.0.0.1:${service.port}` : null;
    if (!origin) return new Response(null, { status: 404 });
    const headers = new Headers(request.headers);
    headers.delete('host');
    const sent = await request.text();
    let reply: Response;
    let text: string;
    try {
      reply = await fetch(origin + pathname + search, { method: request.method, headers, body: sent || undefined,
        redirect: 'manual', signal: request.signal, tls });
      text = await reply.text();
    } catch { return new Response(null, { status: 502 }); }
    if (sent && pathname.startsWith(PREFIX)) {
      const { operation, ciphertext } = JSON.parse(sent) as Wire;
      if (ciphertext) secrets.add(ciphertext);
      if (reply.ok && pathname.endsWith('/messages')) operations.set(operation, (operations.get(operation) ?? 0) + 1);
    }
    if (reply.ok && /\/(sessions|offers)$/.test(pathname)) {
      const { session_token, offer_token } = JSON.parse(text) as Wire;
      secrets.add(session_token ?? offer_token);
      if (session_token) sessions++;
    }
    const answered = new Headers(reply.headers);
    for (const name of ['content-length', 'content-encoding', 'transfer-encoding']) answered.delete(name);
    return new Response(reply.status === 204 ? null : text, { status: reply.status, headers: answered });
  },
});
// freePort releases its probe immediately. Bind both ephemeral listeners
// first so neither can take the port intended for the Connect child.
const service = { directory: `${directory}/connect`, port: freePort() };
mkdirSync(service.directory, { mode: 0o700 });
const origin = `https://127.0.0.1:${router.port}`;
writeFileSync(`${directory}/origin`, origin, { mode: 0o644 });

// The service runs from its sources, with its documented configuration alone.
const program = (name: string, ...args: string[]) => Bun.spawn([process.execPath, '--no-env-file', `services/macro-connect/src/${name}.ts`, ...args], {
  cwd: recipe === '--native' ? process.cwd() : directory, stdout: 'pipe', stderr: 'pipe',
  env: {
    MACRO_CONNECT_DATABASE: `${service.directory}/connect.db`,
    ...(name === 'main' && {
      MACRO_CONNECT_ORIGIN: origin, MACRO_CONNECT_ACCOUNT_ORIGIN: accounts.origin, MACRO_CONNECT_ACCOUNT_CA: `${directory}/relay.pem`,
      MACRO_CONNECT_PORT: String(service.port), MACRO_CONNECT_TLS_CERT: `${directory}/relay.pem`, MACRO_CONNECT_TLS_KEY: `${directory}/connect.key`,
    }),
  },
});
let running: ReturnType<typeof program> | null = null;
let failures: Promise<string>[] = [];
async function startService() {
  if (running) throw new Error('already running');
  running = program('main');
  failures.push(new Response(running.stderr as ReadableStream).text());
  const first = await (running.stdout as ReadableStream<Uint8Array>).getReader().read();
  if (first.done) throw new Error(`the service did not start: ${await failures.at(-1)}`);
}
await startService();

if (recipe === '--native') {
  try {
    const { nativeJourney } = await import('./connect-native');
    const providers = await nativeJourney(directory, origin, { accounts }, tls, process.argv.slice(4));
    if (!sessions || !operations.has('mandate.sync')) throw new Error('missing Connect session or mandate sync');
    console.log(`Desktop IPC → Connect → personal space → two ${providers} providers passed`);
  } finally {
    running!.kill();
    await running!.exited;
    await router.stop(true);
    await accounts.stop();
  }
  process.exit(0);
}

function newDesktop(login: Login) {
  const computer = newComputer(origin, accounts, login);
  // The key outlives a restart of Desktop, as it does in the vault.
  let rust: Awaited<ReturnType<typeof recipeDevice>>;
  let operate: OperateServerConnection | null = null;
  const start = (lose?: (operation: string) => boolean) => startDesktop(computer, {
    lose, fetch: (url, init) => fetch(url, { ...init, tls }),
    newKey: async () => rust = await recipeDevice(recipe),
    surfaces: createServerSurfaces({
      storage: computer.storage, architect: createArchitectLaunchStore(computer.storage),
      // The reports are published by `service-reports.ts`, not from the local library.
      preview: async () => { throw new Error('unavailable'); }, mcpSource: () => { throw new Error('unavailable'); },
      settings: () => {}, publish: value => { operate = value; }, publicationFailed: () => {},
    }),
  });
  let app = start((operation) => operation === 'association.confirm');
  const live = () => {
    const current = app.session.current();
    if (!current) throw new Error(`no server: ${app.phase()}, ${app.client.getState().status}`);
    return current.live;
  };
  return {
    login, computer, live, app: () => app, archive: (model: Wire) => rust.archive(model),
    devices: () => createServerDevices(app.session.current, computer.storage),
    async open() {
      await app.client.initialize();
      await until(() => app.client.getState().status === 'connected', 'account');
    },
    async restart() {
      app.stop();
      app = start();
      await this.open();
      return until(() => app.phase() === 'online' && 'online', 'the server in Desktop', 45_000);
    },
    async exchange(request: Wire): Promise<Wire> {
      const { contract, sealed } = live();
      const answer = await sealed(request);
      const checked = contract.validateExchange(request, answer);
      if (!checked.valid) throw new Error(`invalid answer: ${checked.code}`);
      return answer;
    },
    ask(operation: string, body: Wire): Promise<Wire> {
      const { scope, binding, generation } = live();
      return this.exchange({ contract: 'macro-server-1', type: 'request', request_id: crypto.randomUUID(), account_id: scope.account_id,
        instance_id: binding.instance_id, operation, body, ...(operation !== 'rights.read' && { rights_generation: generation }) });
    },
    /** Works without any earlier read, that a crash of Macro Server may have lost. */
    stream() {
      if (!operate) throw new Error('no Operate');
      return operate.stream;
    },
    /** The only deployment, as Operate shows it. */
    operate() {
      if (!operate) throw new Error('no Operate');
      const { inbox, stream } = operate;
      const row = selectOperateServerRows(inbox.getState(), {}, Date.now()).find(item => item.kind === 'deployment');
      if (row?.kind !== 'deployment') throw new Error('no deployment');
      return { stream, row };
    },
  };
}
type Device = ReturnType<typeof newDesktop>;

const owner = newDesktop(accounts.open());
secrets.add(owner.login.token);
let second: Device;
const refusal = async (work: () => Promise<unknown>) => {
  try { await work(); return 'accepted'; } catch (error) { return (error as { code?: string }).code ?? 'no server'; }
};

const commands: Record<string, (input: Wire) => Promise<unknown>> = {
  /** Open and confirm the link that the space printed. Desktop loses the answer. */
  async associate({ fragment }) {
    secrets.add(new URLSearchParams(fragment).get('secret')!);
    await owner.open();
    const opened = await owner.app().session.openLink(`${origin}/#${fragment}`);
    if (opened !== 'opened') throw new Error(opened);
    await until(() => owner.app().phase() === 'review', 'review');
    await owner.app().association()!.confirm();
    return owner.app().phase();
  },
  /** Close Desktop and start it again on the same computer. */
  async desktop() { return [owner.app().phase(), await owner.restart()]; },
  /** One sealed request of the owner's device, and the opened answer. */
  async call({ operation, body }) {
    const answer = await owner.ask(operation, body);
    return answer.type === 'error' ? { error: answer.code } : answer.result;
  },
  /** Why the service refuses the owner's device. */
  async refused() { return refusal(async () => owner.ask('inventory.read', {})); },
  /** Let another device in, with the two codes that its owner carries. */
  async share({ access }: Wire) {
    second = newDesktop(accounts.open(owner.login.device.account_id));
    secrets.add(second.login.token);
    await second.open();
    const { code } = (await second.app().session.accessCode('Second computer'))!;
    const devices = owner.devices();
    await devices.load();
    const granted = await devices.grant(readDeviceCode(code)!, access as DeviceAccess);
    const answer = devices.serverCode(devices.snapshot().rows[0].key)!;
    const accepted = await second.app().session.acceptAccess(answer);
    await until(() => second.app().phase() === 'online', 'the second device', 20_000);
    return [granted, accepted, second.live().permissions];
  },
  /** What the second device obtains: a read, then a right that it does not have. */
  async secondDevice() {
    const read = await refusal(async () => second.ask('inventory.read', {}));
    return [read, await refusal(async () => second.ask('run.stop', { operation_id: crypto.randomUUID(), run_id: 'run-missing' })), second.app().client.getState().status];
  },
  /** The account service ends the session of the second device. */
  async closeSecondDevice() { accounts.sessions.delete(second.login.token); return 'closed'; },
  /** Revoke the mandate from Operate, then read its receipt or the inventory again. */
  async revoke() {
    const { stream, row } = owner.operate();
    const accepted = await stream.revoke(row);
    return [accepted, owner.operate().row.mandate];
  },
  async receipt() {
    const { stream, row } = owner.operate();
    await stream.receipt(row);
    return owner.operate().row.mandate;
  },
  async refresh() {
    await owner.app().association()!.refresh();
    const refreshed = await owner.stream().refresh();
    if (refreshed && owner.operate().row.offline) throw new Error('offline deployment');
    return [owner.app().phase(), refreshed];
  },
  async stopService({ signal }) {
    const child = running!;
    running = null;
    child.kill(signal);
    await child.exited;
    return child.signalCode ?? child.exitCode;
  },
  async startService() { await startService(); return 'started'; },
  async admin({ args }) {
    const child = program('admin', ...args);
    const [output, errors, code] = await Promise.all([new Response(child.stdout as ReadableStream).text(),
      new Response(child.stderr as ReadableStream).text(), child.exited]);
    if (code !== 0) throw new Error(errors);
    return output.trim().split('\n').map(line => line.startsWith('{') ? JSON.parse(line) : line);
  },
  async state() { return { sessions, operations: Object.fromEntries(operations), routes: [...new Set(accounts.requests)] }; },
  async account() { return owner.login.device.account_id; },
  /** Search the raw files of the service. The instance shows that the search works. */
  async stored() {
    const files = readdirSync(service.directory).map(name => readFileSync(`${service.directory}/${name}`, 'latin1'));
    const found = (text: string) => files.some(file => file.includes(text));
    return [found(owner.live().binding.instance_id), secrets.size > 8, [...secrets].filter(found).length];
  },
  /** Everything that the stopped processes of the service wrote on their error output. */
  async failures() { return (await Promise.all(running ? failures.slice(0, -1) : failures)).join(''); },
  ...reportCommands({
    relayOrigin: origin, device: owner.login.device, settingsPort: async () => owner.live(),
    exchange: request => owner.exchange(request), ask: (operation, body) => owner.ask(operation, body), archive: owner.archive,
  }),
};

const socket = `${directory}/control.sock`;
Bun.serve({
  unix: socket, development: false,
  async fetch(request, server) {
    server.timeout(request, 0);
    const input = await request.json() as Wire;
    try {
      return Response.json((await commands[input.do](input)) ?? null);
    } catch (error) {
      return Response.json({ failed: String(error) });
    }
  },
});
chmodSync(socket, 0o600);
console.log('ready');
