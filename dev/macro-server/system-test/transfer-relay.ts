// Relay, device and model of the recipe `transfer.sh`. They run beside the two
// virtual machines, which only reach them through SSH tunnels. Use Macro Connect with
// synthetic accounts or the original test relay. All keys are synthetic.
import { spawn } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { ArchitectPublication } from '../../../src/services/architectPublication';
import { resolvePublicationTarget } from '../../../src/services/architectPublicationTargets';
import { withPublicationTransfer, type PublicationPort } from '../../../src/services/architectPublicationTransfer';
import { desktopServerContract } from '../../../src/services/macroPilot/macroServerContract';
import { createServerChannel } from '../../../src/services/macroPilot/serverChannel';
import { ServerProviders, type ServerProvidersPort } from '../../../src/services/macroPilot/serverProviders';
import { confirmationRequest, parseAssociationLink } from '../../../src/services/macroPilot/serverRecord';
import { deviceClient } from '../relay/device';
import { TestRelay } from '../relay/relay';

const [directory, recipe, mode] = process.argv.slice(2);
const MODEL = 'synthetic-model';
const SETTINGS = '{"schemaVersion":1,"hiddenAgentIds":[],"workingFolderMode":"perExecution"}';
type Name = 'source' | 'target';
/** The two machines never share a key, so each request tells who sent it. */
const KEYS: Record<Name, string> = { source: 'synthetic-key-source-0001', target: 'synthetic-key-target-0002' };

/** Requests that reached the model, by machine: the effects outside of both. */
const calls: Record<Name | 'other', number> = { source: 0, target: 0, other: 0 };
const model = Bun.serve({
  hostname: '127.0.0.1', port: 0, development: false,
  async fetch(request) {
    const sender = (['source', 'target'] as const)
      .find(name => request.headers.get('authorization') === `Bearer ${KEYS[name]}`) ?? 'other';
    calls[sender]++;
    if (sender === 'other') return new Response(null, { status: 403 });
    const { messages } = await request.json() as Wire;
    const listed = messages.some((message: Wire) => message.role === 'tool');
    const [id, tool, input] = listed
      ? ['submit-1', 'agsdl_submit_result', { results: { report: `from the ${sender}` } }]
      : ['list-1', 'list', { path: '.' }];
    const chunk = { choices: [{ index: 0, finish_reason: 'tool_calls', delta: { tool_calls: [
      { index: 0, id, function: { name: tool, arguments: JSON.stringify(input) } }] } }] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  },
});

function testRelay() {
  const relay = new TestRelay({ pollMs: 1_000 });
  const device = relay.openDevice('account-recipe');
  return {
    ...device, origin: relay.origin, certificate: relay.certificate,
    post: deviceClient(relay, device.session_id),
    revoke: (id: string) => relay.revokeInstance(id),
    acknowledged: (id: string) => Boolean(relay['retired'].get(id)?.acknowledgedAt),
  };
}

async function localConnect() {
  const { Harness, signingKey } = await import('../../../services/macro-connect/test/support');
  const { Store } = await import('../../../services/macro-connect/src/store');
  const replacement = mode === 'in-place' ? signingKey() : undefined;
  if (replacement) writeFileSync(`${directory}/replacement.pub`, replacement.publicKey);
  const connect = new Harness({ pollMs: 1_000, replacementKey: replacement?.privateKey });
  const { device, token } = connect.accounts.open();
  const admin = new Store(connect.database);
  return {
    ...device, origin: connect.origin, certificate: connect.certificate,
    async post(route: 'messages' | 'deliveries', message: Wire) {
      const { status, body } = await connect.send('/device/' + route, message, token,
        { headers: { 'x-request-id': message.request_id } });
      if (status !== 200) throw new Error('device exchange failed: ' + status);
      return body;
    },
    revoke: (id: string) => admin.revokeInstance(id, connect.now()),
    acknowledged: (id: string) => admin.instance(id)?.acknowledgedAt != null,
  };
}

const relay = mode !== 'test' ? await localConnect() : testRelay();
writeFileSync(`${directory}/relay.pem`, relay.certificate);
writeFileSync(`${directory}/origin`, relay.origin);
writeFileSync(`${directory}/model-port`, String(model.port));

// The Rust side seals and opens the messages of the device. It answers in order.
const child = spawn(recipe, ['--exact', 'cli::recipe::device', '--ignored', '--nocapture'],
  { stdio: ['pipe', 'pipe', 'inherit'], env: {} });
child.on('exit', () => process.exit(1));
const waiting: ((line: string) => void)[] = [];
const next = () => new Promise<string>(resolve => waiting.push(resolve));
const key = next();
createInterface({ input: child.stdout }).on('line', line => {
  if (line.startsWith('@')) waiting.shift()!(line.slice(1));
});
async function deviceCrypto(work: Wire): Promise<Wire> {
  const answer = next();
  child.stdin.write(`${JSON.stringify(work)}\n`);
  return JSON.parse(await answer);
}

const { account_id, device_id, session_id, post } = relay;
const device = { account_id, device_id, session_id };
const channel = createServerChannel({
  negotiate: async () => ({ contracts: ['macro-server-1'] }),
  send: (_, route, message) => post(route, message),
  deviceKey: async () => key,
  async seal(_, input) {
    const { encapsulatedKey, ciphertext } = await deviceCrypto({ ...input });
    return { encapsulatedKey, ciphertext };
  },
  async open(_, input) { return (await deviceCrypto({ ...input })).message; },
}, {
  accountId: device.account_id, deviceId: device.device_id, sessionId: device.session_id,
  key: 'recipe', configurationId: 'recipe', epoch: 1, relayOrigin: relay.origin,
}, desktopServerContract, Date.now);

const bindings = {} as Record<Name, Wire>;
const reports = new Map<string, { archive: Uint8Array; deployment?: { deployment_id: string; revision: number } }>();

async function exchange(machine: Name, request: Wire): Promise<Wire> {
  const answer = await channel.sealed(request, bindings[machine]);
  if (!desktopServerContract.validateExchange(request, answer).valid) throw new Error('invalid answer');
  return answer;
}
const ask = (machine: Name, operation: string, body: Wire) => exchange(machine, {
  contract: 'macro-server-1', type: 'request', account_id: device.account_id, request_id: crypto.randomUUID(),
  instance_id: bindings[machine].instance_id, operation, body, ...(operation !== 'rights.read' && { rights_generation: 1 }),
});
async function result(machine: Name, operation: string, body: Wire): Promise<Wire> {
  const answer = await ask(machine, operation, body);
  if (answer.type === 'error') throw new Error(`${operation}: ${answer.code}`);
  return answer.result;
}
async function providers(machine: Name) {
  const { permissions } = await result(machine, 'rights.read', {});
  const port: ServerProvidersPort = { contract: desktopServerContract, scope: device, binding: bindings[machine], generation: 1,
    permissions, capabilities: await ask(machine, 'capabilities.read', {}), isCurrent: () => true,
    sealed: request => exchange(machine, request) };
  const service = new ServerProviders(port);
  await service.refresh();
  return service;
}
const states = (service: ServerProviders) => service.snapshot().settings?.connections.map(item => item.state);

const commands: Record<string, (input: Wire) => Promise<unknown>> = {
  /** Confirm the offer of a machine, always with the same account and device. */
  async associate({ machine, fragment }) {
    const link = parseAssociationLink(`${relay.origin}/#${fragment}`);
    if (!link) throw new Error('invalid association link');
    const request = confirmationRequest(link, device.account_id, await key);
    const answer = await channel.relay(request);
    if (!desktopServerContract.validateExchange(request, answer).valid || answer.type === 'error') throw new Error('invalid confirmation');
    bindings[machine as Name] = answer.result.receipt.result.binding;
    return 'confirmed';
  },
  async replaced() {
    const { source, target } = bindings;
    return source.machine_id === target.machine_id && source.space_id === target.space_id
      && source.account_id === target.account_id && source.instance_id !== target.instance_id
      && source.instance_signing_public_key !== target.instance_signing_public_key;
  },
  async distinct() {
    return (['machine_id', 'space_id', 'instance_id', 'instance_signing_public_key'] as const)
      .every(field => bindings.source[field] !== bindings.target[field]);
  },
  /** Declare the model on the source, or give another key to the restored declaration. */
  async connect({ machine }: Wire) {
    const service = await providers(machine);
    const before = states(service);
    const done = machine === 'source'
      ? await service.add({ alias: 'local', protocol: 'chat-completions', destination: `http://127.0.0.1:${model.port}/v1`,
        models: [MODEL], makeDefault: false }, KEYS.source)
      : await service.setKey(service.snapshot().settings!.connections[0].connection_id, KEYS.target);
    if (!done) throw new Error(`connection: ${service.snapshot().notice}`);
    return [before, states(service)];
  },
  /** First publication, or renewed approval of the version that the space already has. */
  async publish({ machine, report }: Wire) {
    if (!reports.has(report)) reports.set(report, { archive: Buffer.from((await deviceCrypto({ report: {} })).archive, 'base64') });
    const known = reports.get(report)!;
    const { permissions } = await result(machine, 'rights.read', {});
    const version = { blueprintId: `report-${report}`, number: 1 };
    const port: PublicationPort = {
      ...device, contract: desktopServerContract, server: 'Recipe', relayOrigin: relay.origin,
      instance_id: bindings[machine as Name].instance_id as string, space_id: bindings[machine as Name].space_id as string,
      library_id: 'library-recipe', permissions, rights_generation: 1,
      capabilities: await ask(machine, 'capabilities.read', {}), now: Date.now, id: () => crypto.randomUUID(),
      describe: () => ({ configuration: { start_message: null, inputs: [], connections: [] },
        missing: [{ key: 'orders', type: 'number' as const }], requiresMessage: false, target }),
      exchange: request => exchange(machine, request),
    };
    const target = await resolvePublicationTarget(port, version);
    const publication = new ArchitectPublication(withPublicationTransfer(port,
      async () => ({ archive: known.archive, settings: new TextEncoder().encode(SETTINGS) })), new Map());
    const prepared = await publication.prepare(version, new Map([['orders', '3']]));
    if (prepared.kind !== 'ready') return prepared;
    const { plan } = prepared.review;
    const state = await publication.confirm(version, prepared.review, plan.permissions.flatMap(item => item.approval_id ?? []));
    if (state.kind !== 'applied') return state;
    known.deployment = { deployment_id: plan.deployment.deployment_id, revision: plan.deployment.next_revision };
    return ['applied', plan.deployment.next_revision];
  },
  async schedule({ report, at }) {
    const { deployment_id, revision } = reports.get(report)!.deployment!;
    const { receipt } = await result('source', 'schedule.create', { operation_id: crypto.randomUUID(), deployment_id,
      expected_revision: revision, timing: { first_at_ms: at, time_zone: 'Europe/Paris', repeat: { kind: 'daily' } } });
    return [receipt.state, receipt.result?.first_at_ms === at];
  },
  /** Next departure that Desktop shows for a report. */
  async planned({ machine, report }: Wire) {
    const { deployments } = await result(machine, 'inventory.read', {});
    const found = deployments.find((item: Wire) => item.deployment_id === reports.get(report)!.deployment!.deployment_id);
    return found?.schedule?.next_at_ms ?? null;
  },
  async calls() { return [calls.source, calls.target, calls.other]; },
  async revoke() { relay.revoke(bindings.source.instance_id); return 'revoked'; },
  async acknowledged() { return relay.acknowledged(bindings.source.instance_id); },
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
