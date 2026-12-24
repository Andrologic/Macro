// Synthetic side of the tests. The account service is a separate HTTPS server,
// so the service under test keeps its only identity adapter.
import { Database } from 'bun:sqlite';
import { createHmac, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { associationTranscript, type Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { macroServerContract as rules } from '../../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import { ephemeralCertificate } from '../../../dev/macro-server/relay/relay';
import { ConnectAccountSessions } from '../src/accounts';
import { serveConnect } from '../src/http';
import { newToken, PREFIX, proofBytes, type Device, type Proof } from '../src/protocol';
import { Store } from '../src/store';

export const contract = 'macro-server-1';
export const id = (kind: string) => `${kind}-${randomUUID()}`;
export const iso = (time: number) => new Date(time).toISOString();
export const random = () => randomBytes(32).toString('base64url');
const publicKey = () => generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }).x!;
export function signingKey() {
  const pair = generateKeyPairSync('ed25519');
  return { privateKey: pair.privateKey, publicKey: pair.publicKey.export({ format: 'jwk' }).x! };
}

/** Two servers of the same test share one certificate, for 127.0.0.1 only. */
export const certificate = ephemeralCertificate();

export class SyntheticAccounts {
  readonly sessions = new Map<string, { account: Wire; device_session: Wire }>();
  /** Replaces the next answers. */
  override: (() => Response | Promise<Response>) | null = null;
  readonly requests: string[] = [];
  private readonly server = Bun.serve({
    hostname: '127.0.0.1', port: 0, tls: certificate,
    fetch: request => {
      this.requests.push(`${request.method} ${new URL(request.url).pathname}`);
      if (this.override) return this.override();
      const session = this.sessions.get(request.headers.get('authorization')?.slice(7) ?? '');
      return session ? Response.json({ transport_version: '1.0', ...session })
        : Response.json({ error: { code: 'session_revoked' } }, { status: 401 });
    },
  });
  readonly origin = `https://127.0.0.1:${this.server.port}`;

  open(account_id = `account:github:${Math.floor(Math.random() * 1e9)}`) {
    const device: Device = { account_id, session_id: id('session'), device_id: id('device') };
    const token = newToken();
    this.sessions.set(token, {
      account: { contract_version: '1.0', type: 'account', account_id, identity: { provider: 'github', subject: '1', login: 'octocat' }, revision: 1 },
      device_session: { contract_version: '1.0', type: 'device_session', ref: { type: 'session', account_id, session_id: device.session_id },
        device_id: device.device_id, state: 'active', issued_at: iso(Date.now() - 1_000), expires_at: iso(Date.now() + 86_400_000), revision: 1 },
    });
    return { device, token };
  }
  stop() { return this.server.stop(true); }
}
export type Login = ReturnType<SyntheticAccounts['open']>;

function freePort() {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const { port } = probe;
  void probe.stop(true);
  return port!;
}

/** The real service over HTTPS, on a real file that survives `restart`. */
export class Harness {
  readonly directory = mkdtempSync(join(tmpdir(), 'macro-connect-test-'));
  readonly database = join(this.directory, 'connect.db');
  readonly accounts = new SyntheticAccounts();
  readonly port = freePort();
  readonly origin = `https://127.0.0.1:${this.port}`;
  readonly certificate = certificate.cert;
  readonly failures: string[] = [];
  /** Added to the real clock, to reach an expiry without waiting. */
  skew = 0;
  now = () => Date.now() + this.skew;
  private store!: Store;
  private server!: ReturnType<typeof serveConnect>;

  constructor(private readonly options: { pollMs?: number; deliveryMs?: number; syncPage?: number } = {}) { this.start(); }

  private start() {
    this.running = true;
    this.store = new Store(this.database, { origin: this.origin, accountOrigin: this.accounts.origin });
    this.server = serveConnect({
      store: this.store, accounts: new ConnectAccountSessions(this.accounts.origin, certificate.cert, this.now),
      origin: this.origin, hostname: '127.0.0.1', port: this.port, tls: certificate, now: this.now,
      pollMs: 300, syncPage: 2, report: failure => this.failures.push(failure), ...this.options,
    });
  }
  private running = false;
  async halt() {
    if (!this.running) return;
    this.running = false;
    await this.server.stop();
    this.store.close();
  }
  async restart() { await this.halt(); this.start(); }
  async stop() {
    await this.halt();
    await this.accounts.stop();
    rmSync(this.directory, { recursive: true, force: true });
  }
  /** Every stored value, as an attacker with a copy of the file sees them. */
  dump(): string {
    const db = new Database(this.database, { readonly: true });
    try {
      const tables = db.query("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as { name: string }[];
      return JSON.stringify(tables.map(({ name }) => db.query(`SELECT * FROM ${name}`).all()));
    } finally { db.close(); }
  }

  async send(path: string, body?: unknown, token?: string, init: RequestInit = {}) {
    const response = await fetch(`${this.origin}${PREFIX}${path}`, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', tls: { ca: certificate.cert },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      ...init, headers: { ...(token && { authorization: `Bearer ${token}` }), ...init.headers },
    } as RequestInit);
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : null) as Wire };
  }

  prove(key: KeyObject, domain: Proof, challenge: Wire, subject: Wire, origin = this.origin) {
    return sign(null, proofBytes(domain, origin, challenge, subject), key).toString('base64url');
  }

  newOffer({ machine = { id: id('machine'), key: signingKey() }, spaceId = id('space'), key = signingKey(), usage = 'personal' } = {}) {
    const now = this.now();
    const offer: Wire = {
      association_id: id('association'),
      machine: { machine_id: machine.id, label: 'Synthetic server', signing_public_key: machine.key.publicKey, platform: 'ubuntu-24.04', architecture: 'aarch64' },
      space: { space_id: spaceId, usage, signing_public_key: key.publicKey, encryption_public_key: publicKey() },
      issued_at: iso(now), expires_at: iso(now + 10 * 60_000),
    };
    const subject = { association_id: offer.association_id, offer_sha256: rules.offerDigest(offer), machine_id: machine.id, space_id: spaceId };
    return { offer, subject, machine, key, secret: random() };
  }
  async registration({ offer, subject, machine, key }: NewOffer, change: (challenge: Wire) => Wire = () => ({})) {
    const challenge = (await this.send('/offers/challenges', { contract })).body;
    return { contract, challenge_id: challenge.challenge_id, offer, offer_sha256: subject.offer_sha256,
      machine_signature: this.prove(machine.key.privateKey, 'machine-offer-proof', challenge, subject),
      space_signature: this.prove(key.privateKey, 'space-offer-proof', challenge, subject), ...change(challenge) };
  }
  async register(created: NewOffer) {
    const { status, body } = await this.send('/offers', await this.registration(created));
    if (status !== 200) throw new Error(`offer refused: ${body.code}`);
    return body.offer_token as string;
  }

  confirmation({ device }: Login, { subject, secret }: NewOffer) {
    const request: Wire = {
      contract, type: 'request', request_id: id('request'), account_id: device.account_id, operation: 'association.confirm',
      body: { operation_id: id('operation'), association_id: subject.association_id, offer_sha256: subject.offer_sha256,
        device_encryption_public_key: publicKey(), confirmation_hmac: '' },
    };
    request.body.confirmation_hmac = createHmac('sha256', secret).update(associationTranscript(request)).digest('hex');
    return request;
  }
  /** What the space does with one confirmation. */
  async decide({ subject, secret }: NewOffer, offerToken: string) {
    const path = `/offers/${subject.association_id}`;
    let delivery: Wire | null = null;
    while (!delivery) delivery = (await this.send(`${path}/poll`, { contract }, offerToken)).body;
    const proof = createHmac('sha256', secret).update(associationTranscript(delivery.message)).digest('hex');
    const decision = { contract, delivery_id: delivery.delivery_id, accepted: proof === delivery.message.body.confirmation_hmac };
    return { delivery, decision, reply: await this.send(`${path}/decision`, decision, offerToken) };
  }
  message(login: Login, message: Wire) { return this.send('/device/messages', message, login.token); }

  async associate(login = this.accounts.open(), created = this.newOffer()) {
    const offerToken = await this.register(created);
    const request = this.confirmation(login, created);
    const [answer] = await Promise.all([this.message(login, request), this.decide(created, offerToken)]);
    if (answer.body.type !== 'response') throw new Error(`association refused: ${JSON.stringify(answer)}`);
    const { receipt } = answer.body.result;
    const { binding, rights } = receipt.result as Wire;
    return { ...created, ...login, login, offerToken, request, receipt, binding, rights,
      deviceKey: request.body.device_encryption_public_key as string, path: `/instances/${binding.instance_id}` };
  }

  async sessionProof({ path, binding, key }: Associated, generation: string, change: (challenge: Wire) => Wire = () => ({})) {
    const challenge = (await this.send(`${path}/sessions/challenges`, { contract })).body;
    const { account_id, instance_id, space_id } = binding;
    const subject = { account_id, instance_id, space_id, producer_generation: generation };
    return { contract, challenge_id: challenge.challenge_id, subject, signature: this.prove(key.privateKey, 'service-session-proof', challenge, subject), ...change(challenge) };
  }
  async open(target: Associated, generation = id('generation')) {
    const { status, body } = await this.send(`${target.path}/sessions`, await this.sessionProof(target, generation));
    if (status !== 200) throw new Error(`session refused: ${body.code}`);
    return body.session_token as string;
  }
  poll(target: Associated, token: string, init?: RequestInit) { return this.send(`${target.path}/deliveries/poll`, { contract }, token, init); }
  deliver(login: Login, envelope: Wire, init?: RequestInit) { return this.send('/device/deliveries', envelope, login.token, init); }

  request({ binding }: Associated, operation: string, body: Wire): Wire {
    return { contract, type: 'request', request_id: id('request'), account_id: binding.account_id, instance_id: binding.instance_id, operation, body };
  }
  /** The same, from a device, which names the generation of its rights. */
  command(target: Associated, operation: string, body: Wire): Wire {
    return { ...this.request(target, operation, body), rights_generation: target.rights.generation };
  }
  async publish(target: Associated, token: string, change: Wire) {
    return (await this.send(`${target.path}/messages`, this.request(target, 'rights.publish', { rights: { ...target.rights, ...change } }), token)).body;
  }
  envelope({ binding, device, deviceKey }: Associated, change: Wire = {}): Wire {
    return {
      contract, type: 'sealed', direction: 'request', request_id: id('request'), ...device,
      instance_id: binding.instance_id, operation: 'run.launch', expires_at: iso(this.now() + 60_000),
      suite: 'hpke-auth-x25519-hkdf-sha256-chacha20poly1305', sender_public_key: deviceKey,
      recipient_public_key: binding.instance_encryption_public_key, encapsulated_key: publicKey(),
      // Random bytes: the service must work without understanding them.
      ciphertext: randomBytes(96).toString('base64'), ...change,
    };
  }
}
export type NewOffer = ReturnType<Harness['newOffer']>;
export type Associated = Awaited<ReturnType<Harness['associate']>>;
export const sealedAnswer = (request: Wire, change: Wire = {}): Wire => ({
  ...request, direction: 'response', sender_public_key: request.recipient_public_key, recipient_public_key: request.sender_public_key,
  ciphertext: randomBytes(96).toString('base64'), ...change,
});
