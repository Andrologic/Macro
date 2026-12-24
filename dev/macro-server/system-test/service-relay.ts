// Relay and device of the recipe `service.sh`, inside its virtual machine only.
// The relay is the disposable one of `../relay`. It listens on the loopback and
// is not Macro Connect. The commands come from root, over a private Unix socket.
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { chmodSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { associationTranscript, type Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { macroServerContract as rules } from '../../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import { deviceClient } from '../relay/device';
import { TestRelay } from '../relay/relay';

const [directory, recipe] = process.argv.slice(2);
// Short polls keep the recipe short. `poll` restores the real duration.
const relay = new TestRelay({ pollMs: 1_000 });
writeFileSync(`${directory}/relay.pem`, relay.certificate, { mode: 0o644 });
writeFileSync(`${directory}/origin`, relay.origin, { mode: 0o644 });

// Hold the answers of the space on demand, and count its sessions.
const serve = relay['serve'].bind(relay);
let sessions = 0;
let held = 0;
let release: (() => void) | undefined;
let gate: Promise<void> | undefined;
relay['serve'] = async request => {
  if (gate && request.url.endsWith('/result')) {
    held++;
    await gate;
  }
  const response = await serve(request);
  if (request.url.endsWith('/sessions') && response.ok) sessions++;
  return response;
};

// The Rust side seals and opens the messages of the device. It answers in order.
const child = spawn(recipe, ['--exact', 'cli::recipe::device', '--ignored', '--nocapture'], {
  stdio: ['pipe', 'pipe', 'inherit'], env: {},
});
child.on('exit', () => process.exit(1));
const waiting: ((line: string) => void)[] = [];
const next = () => new Promise<string>(resolve => waiting.push(resolve));
const key = next();
createInterface({ input: child.stdout }).on('line', line => {
  if (line.startsWith('@')) waiting.shift()!(line.slice(1));
});
const device = relay.openDevice('account-recipe');
const post = deviceClient(relay, device.session_id);
let binding: Wire;
async function deviceCrypto(work: Wire): Promise<Wire> {
  const answer = next();
  child.stdin.write(`${JSON.stringify({ ...work, binding, device })}\n`);
  return JSON.parse(await answer);
}

const base = { contract: 'macro-server-1', type: 'request', account_id: device.account_id };

const commands: Record<string, (input: Wire) => Promise<unknown>> = {
  /** Confirm the link that the space printed. */
  async associate({ fragment }) {
    const link = new URLSearchParams(fragment);
    const request: Wire = {
      ...base, request_id: crypto.randomUUID(), operation: 'association.confirm',
      body: {
        association_id: link.get('association_id'), offer_sha256: link.get('offer_sha256'),
        operation_id: crypto.randomUUID(), device_encryption_public_key: await key,
      },
    };
    request.body.confirmation_hmac = createHmac('sha256', link.get('secret')!).update(associationTranscript(request)).digest('hex');
    const answer = await post('messages', request);
    binding = answer.result.receipt.result.binding;
    return binding.instance_id;
  },
  /** What the association confirmed. Public identifiers and keys only. */
  async confirmed() { return { binding, device }; },
  // Construct all synthetic secrets on the device side. Nothing sensitive
  // has to be passed to a shell command or printed in a failure report.
  async mcp() {
    const written = await commands.call({ operation: 'connections.add', body: {
      operation_id: 'operation-mcp-recipe', connection_id: 'conn_mcp', expected_generation: 0,
      declaration: { origin: 'library-recipe/report', server: 'reports', secret_name: 'RECIPE_TOKEN',
        delivery: { kind: 'bearer' }, destination: 'https://mcp.example.test/mcp', protocol: 'auto', read_tools: ['read-reports'] },
      secret: 'synthetic-key-mcp-0004',
    } }) as Wire;
    if (written.generation !== 1) throw new Error('MCP setup failed');
    const state = await commands.call({ operation: 'connections.read', body: {} }) as Wire;
    if (JSON.stringify(state).includes('synthetic-key-')) throw new Error('secret in MCP read');
    return state.connections[0].state;
  },
  async providers() {
    const configure = {
      operation: 'providers.configure',
      body: {
        operation_id: 'operation-providers-recipe', expected_generation: 0,
        default_model: 'first/synthetic-model',
        providers: ['first', 'second'].map((name, index) => ({
          connection_id: 'conn_' + name, provider_id: 'provider-' + name,
          destination: 'https://' + name + '.example.test/v1', protocol: 'chat-completions',
          models: [{ name: name + '/synthetic-model', model_id: 'synthetic-model', efforts: [] }],
          key: { expected_generation: 0, value: 'synthetic-key-' + name + '-000' + (index + 1) },
        })),
      },
    };
    const first = await commands.call(configure) as Wire;
    if (first.generation !== 1) throw new Error('configure failed');
    const renewed = await commands.call({ operation: 'providers.renew', body: {
      operation_id: 'operation-renewal-recipe', connection_id: 'conn_first',
      expected_generation: 1, key: 'synthetic-key-renewed-0003',
    } }) as Wire;
    if (renewed.generation !== 2) throw new Error('renew failed');
    const replay = await commands.call(configure) as Wire;
    if (replay.generation !== 1) throw new Error('receipt lost');
    const state = await commands.call({ operation: 'providers.read', body: {} }) as Wire;
    if (JSON.stringify(state).includes('synthetic-key-')) throw new Error('secret in read');
    return state.connections.map((item: Wire) => [item.connection_id, item.generation, item.state]).sort();
  },
  /** One sealed request of the owner's device, and the opened answer. */
  async call({ operation, body }) {
    const request = {
      ...base, request_id: crypto.randomUUID(), instance_id: binding.instance_id,
      operation, body, ...(operation !== 'rights.read' && { rights_generation: 1 }),
    };
    const valid = rules.validateMessage(request);
    if (!valid.valid) throw new Error(`invalid request: ${valid.code}`);
    const outcome = await post('deliveries', await deviceCrypto({ seal: request }));
    if (outcome.outcome !== 'answered') return { refused: outcome.code };
    const answer = await deviceCrypto({ open: outcome.message });
    const exchange = rules.validateExchange(request, answer);
    if (!exchange.valid) throw new Error(`invalid answer: ${exchange.code}`);
    return answer.type === 'error' ? { error: answer.code } : answer.result;
  },
  async hold() {
    held = 0;
    gate = new Promise(resolve => { release = resolve; });
  },
  async release() {
    gate = undefined;
    release?.();
  },
  async poll({ ms }) { (relay as unknown as { pollMs: number }).pollMs = ms; },
  async state() { return { sessions, held }; },
};

const socket = `${directory}/control.sock`;
Bun.serve({
  unix: socket, development: false,
  async fetch(request, server) {
    // An answer may be held on purpose.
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
