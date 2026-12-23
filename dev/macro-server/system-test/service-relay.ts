// Relay and device of the recipe `service.sh`, inside its virtual machine only.
// The relay is the disposable one of `../relay`. It listens on the loopback and
// is not Macro Connect. The commands come from root, over a private Unix socket.
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { chmodSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { associationTranscript, type Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { macroServerContract as rules } from '../../../contracts/macro-pilot/v2/macro-server/validate.mjs';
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
    const answer = await relay.confirmThroughSpace(device.session_id, request);
    binding = answer.result.receipt.result.binding;
    return binding.instance_id;
  },
  /** What the association confirmed. Public identifiers and keys only. */
  async confirmed() { return { binding, device }; },
  /** One sealed request of the owner's device, and the opened answer. */
  async call({ operation, body }) {
    const request = {
      ...base, request_id: crypto.randomUUID(), instance_id: binding.instance_id,
      operation, body, ...(operation !== 'rights.read' && { rights_generation: 1 }),
    };
    const valid = rules.validateMessage(request);
    if (!valid.valid) throw new Error(`invalid request: ${valid.code}`);
    const outcome = await relay.submit(device.session_id, await deviceCrypto({ seal: request }));
    if (outcome.outcome !== 'answered') return { refused: outcome.code, source: outcome.source };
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
