// Disposable relay for local acceptance tests of `macro-server-1`. It serves the
// routes proposed in docs/macro-server/connect.md, on the loopback only.
// It is not Macro Connect and proves nothing about the real service. State,
// certificate and keys live in memory and disappear with `stop()`.
import { spawnSync } from 'node:child_process';
import { createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import schema from '../../../contracts/macro-pilot/v2/macro-server/schema.json';
import { canonicalJson, CONTRACT, LIMITS, OPERATIONS, SPACE_RIGHTS_EXTENSION, type SessionActor, type Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { macroServerContract as rules } from '../../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import { parseStoredJsonStrict } from '../../../contracts/macro-pilot/v2/strict-json.mjs';

// Values shared with the Rust producer (`session.rs`, `transport.rs`, `sealed.rs`).
export const PREFIX = '/pilot/v2/macro-server';
const BODY_BYTES = 270_336;
const CHALLENGE_MS = 2 * 60_000;
const SESSION_MS = 60 * 60_000;
const POLL_MS = 25_000;
const DELIVERY_MS = 60_000;
// Choices of this relay. The contract does not fix them.
const EXECUTE_MS = 5_000;
const MAX_CHALLENGES = 256;
const MAX_DELIVERIES = 32;
const MAX_FORMER = 32;
const CAPABILITIES = ['macro-server-rights-1', 'macro-server-mandates-1', 'macro-server-receipts-1'];

const ERROR_CODES: string[] = schema.$defs.errorCode.enum;
/** Same first rights as the example of the contract. */
const FIRST_PERMISSIONS = schema.$defs.permission.enum.filter(name => name !== 'invitations.manage');
const STATUS: Record<string, number> = {
  unauthorized: 401, forbidden: 403, not_found: 404, association_used: 409, operation_conflict: 409,
  message_too_large: 413, resource_limit: 429, unavailable: 503,
};

export type Proof = 'machine-offer-proof' | 'space-offer-proof' | 'service-session-proof'
  | 'machine-state-proof' | 'instance-revocation-proof';
export type Device = Pick<SessionActor, 'account_id' | 'session_id' | 'device_id'>;
/** Only an `answered` message can be authenticated, by opening it. */
export type Outcome =
  | { outcome: 'answered'; message: Wire }
  | { outcome: 'refused'; code: string; source: 'instance' | 'relay' };

export class Refusal extends Error {
  constructor(readonly code: string) { super(code); }
  get status() { return STATUS[this.code] ?? 400; }
}

interface Session { generation: string; expires: number }
interface Delivery {
  id: string; device: Device; message: Wire; expires: number;
  /** Generation that received it, null while queued. */
  generation: string | null;
  settle(outcome: Outcome): void;
}
interface Instance {
  binding: Wire;
  /** Generation and date of the receipt that created the instance. */
  association: { rights_generation: number; rights_validated_at: string };
  sessions: Map<string, Session>;
  rights: Map<string, Wire>;
  deliveries: Map<string, Delivery>;
  receipts: Map<string, Wire>;
  revocations: Wire[];
  waiters: Set<() => void>;
}
/** What remains of an instance revoked for good. */
interface Retired { binding: Wire; revokedAt: string; acknowledgedAt: string | null }
/** `key` is the one confirmed with the first instance of the machine. */
interface Machine { key: string; guests: boolean }
interface Invitation { machineId: string; accountId: string; expires: number; acceptedAt: string | null }
/** Fields of each question that a machine may ask, besides `kind` and `machine_id`. */
const MACHINE_QUERIES = new Map([
  ['instance.replacement', ['space_id', 'account_id', 'revoked_instance_id', 'instance_id']],
  ['invitation.acceptance', ['invitation_id', 'account_id']],
  ['guest.authorization', []],
]);
interface Confirmation {
  id: string;
  request: Wire;
  decide(accepted: boolean): void;
  result: Promise<Wire>;
}
interface Offer {
  offer: Wire; digest: string; receipt: Wire | null; token: string;
  confirmation?: Confirmation;
  wake?: () => void;
}

function ensure(condition: unknown, code: string): asserts condition {
  if (!condition) throw new Refusal(code);
}
function check(result: { valid: boolean; code: string | null }) {
  if (!result.valid) throw new Refusal(result.code!);
}
const iso = (time: number) => new Date(time).toISOString();
const same = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);
const deviceKey = (device: Wire) => canonicalJson([device.session_id, device.device_id]);
const ID = new RegExp('^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$');

/** Refuse any missing or additional field. */
function closed(value: unknown, fields: string[]): Wire {
  ensure(value && typeof value === 'object' && !Array.isArray(value), 'validation_failed');
  ensure(same(Object.keys(value).sort(), [...fields].sort()), 'validation_failed');
  return value as Wire;
}

/** Exact bytes covered by a proof of possession. */
export function proofBytes(domain: Proof, relayOrigin: string, challenge: Wire, subject: Wire) {
  return Buffer.from(canonicalJson({ domain: `${CONTRACT}/${domain}`, value: { relay_origin: relayOrigin, challenge, subject } }));
}

/** `key` was already checked by the schema of an offer. */
function verifyProof(key: string, bytes: Uint8Array, signature: unknown) {
  ensure(typeof signature === 'string' && /^[A-Za-z0-9_-]{85}[AQgw]$/.test(signature), 'unauthorized');
  let valid = false;
  try {
    const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key }, format: 'jwk' });
    valid = verify(null, bytes, publicKey, Buffer.from(signature, 'base64url'));
  } catch { /* An invalid point is a refusal like any other. */ }
  ensure(valid, 'unauthorized');
}

/** Self-signed certificate of one day. The key never reaches the disk. */
export function ephemeralCertificate() {
  const { status, stdout, stderr, error } = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-subj', '/CN=macro-server-test-relay', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-addext', 'basicConstraints=critical,CA:FALSE', '-keyout', '-', '-out', '-',
  ], { encoding: 'utf8' });
  if (status !== 0) throw new Error(`openssl: ${error?.message ?? stderr}`);
  const block = (label: string) => {
    const found = new RegExp(`-----BEGIN ${label}-----[^]+?-----END ${label}-----\n`).exec(stdout);
    if (!found) throw new Error(`openssl: no ${label}`);
    return found[0];
  };
  return { key: block('PRIVATE KEY'), cert: block('CERTIFICATE') };
}

export interface RelayOptions {
  now?: () => number; pollMs?: number; syncPage?: number;
  /** Authority to date the rights of a space. Off by default, and then never announced. */
  spaceRights?: boolean;
}

export class TestRelay {
  /** Certificate that a client must trust, and nothing else. */
  readonly certificate: string;
  readonly origin: string;
  private readonly server: ReturnType<typeof Bun.serve>;
  private readonly now: () => number;
  private readonly pollMs: number;
  private readonly syncPage: number;
  private readonly spaceRights: boolean;
  private readonly challenges = new Map<string, { purpose: string; challenge: Wire }>();
  private readonly offers = new Map<string, Offer>();
  private readonly instances = new Map<string, Instance>();
  /** Never emptied: a revoked identifier stays revoked. */
  private readonly retired = new Map<string, Retired>();
  private readonly machines = new Map<string, Machine>();
  private readonly invitations = new Map<string, Invitation>();
  private readonly deviceTokens = new Map<string, string>();
  private readonly devices = new Map<string, Device>();
  /** Never emptied: a withdrawn account stays withdrawn. */
  private readonly withdrawn = new Set<string>();

  constructor({ now = Date.now, pollMs = POLL_MS, syncPage = 128, spaceRights = false }: RelayOptions = {}) {
    this.now = now;
    this.pollMs = pollMs;
    this.syncPage = syncPage;
    this.spaceRights = spaceRights;
    const { key, cert } = ephemeralCertificate();
    this.certificate = cert;
    this.server = Bun.serve({
      hostname: '127.0.0.1', port: 0, tls: { key, cert },
      maxRequestBodySize: BODY_BYTES, idleTimeout: 75, development: false,
      fetch: request => this.serve(request),
    });
    this.origin = `https://127.0.0.1:${this.server.port}`;
  }

  async stop() {
    for (const offer of this.offers.values()) {
      offer.confirmation?.decide(false);
      offer.wake?.();
    }
    for (const id of [...this.instances.keys()]) this.revokeInstance(id);
    await this.server.stop(true);
  }

  // Routes of the instance, over HTTPS.

  private async serve(request: Request): Promise<Response> {
    try {
      const { pathname, search } = new URL(request.url);
      ensure(pathname.startsWith(PREFIX) && !search, 'not_found');
      const path = pathname.slice(PREFIX.length);
      if (path === '') {
        ensure(request.method === 'GET', 'not_found');
        return Response.json({ contracts: [CONTRACT], ...(this.spaceRights && { extensions: [SPACE_RIGHTS_EXTENSION] }) });
      }
      ensure(request.method === 'POST', 'not_found');
      const reply = (await this.route(path, request)) ?? null;
      return reply === null ? new Response(null, { status: 204 }) : Response.json(reply);
    } catch (error) {
      const refusal = error instanceof Refusal ? error : new Refusal('unavailable');
      return Response.json({ contract: CONTRACT, code: refusal.code }, { status: refusal.status });
    }
  }

  private async route(path: string, request: Request): Promise<Wire | null | void> {
    if (path === '/device/messages' || path === '/device/deliveries') {
      const token = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
      const session = token && this.deviceTokens.get(token);
      ensure(session, 'unauthorized');
      this.device(session);
      const message = await this.body(request);
      const device = this.device(session);
      check(rules.validateMessage(message));
      const correlation = request.headers.get('x-request-id');
      ensure(correlation === null || correlation === message.request_id, 'validation_failed');
      if (path === '/device/deliveries') {
        const outcome = await this.submit(session, message);
        return outcome.outcome === 'answered'
          ? { contract: CONTRACT, outcome: 'answered', message: outcome.message }
          : { contract: CONTRACT, outcome: 'refused', code: outcome.code };
      }
      ensure(message.type === 'request', 'validation_failed');
      ensure(device.account_id === message.account_id, 'not_found');
      const { operation, request_id, account_id, instance_id } = message;
      ensure(operation === 'association.read' || operation === 'association.confirm'
        || operation === 'mandate.revoke' || (operation === 'operation.read'
          && message.body.operation === 'mandate.revoke'), 'validation_failed');
      try {
        return operation === 'association.confirm'
          ? await this.confirmThroughSpace(session, message) : this.request(session, message);
      } catch (error) {
        if (!(error instanceof Refusal) || !ERROR_CODES.includes(error.code) || error.code === 'unauthorized') throw error;
        const reply = { contract: CONTRACT, type: 'error', request_id, account_id, operation,
          ...(instance_id && { instance_id }), code: error.code, retryable: error.code === 'unavailable' };
        check(rules.validateExchange(message, reply));
        return reply;
      }
    }
    if (path === '/offers/challenges') {
      await this.body(request, ['contract']);
      return this.challenge('offer');
    }
    if (path === '/offers') return this.registerOffer(await this.body(request, ['contract', 'challenge_id', 'offer', 'offer_sha256', 'machine_signature', 'space_signature']));
    const offerRoute = /^\/offers\/([^/]+)\/(poll|decision)$/.exec(path);
    if (offerRoute) return this.offerExchange(offerRoute[1], offerRoute[2], request);
    const [, machineId, step] = /^\/machines\/([^/]+)\/state(\/challenges)?$/.exec(path) ?? [];
    if (machineId) {
      ensure(ID.test(machineId), 'not_found');
      // Like an instance, an unknown machine also gets a challenge.
      if (step) {
        await this.body(request, ['contract']);
        return this.challenge(`machine/${machineId}`);
      }
      return this.machineState(machineId, await this.body(request, ['contract', 'challenge_id', 'subject', 'signature']));
    }
    const [, id, action] = /^\/instances\/([^/]+)\/(.+)$/.exec(path) ?? [];
    ensure(id && ID.test(id), 'not_found');
    // An unknown instance also gets a challenge, so this route reveals nothing.
    if (action === 'sessions/challenges') {
      await this.body(request, ['contract']);
      return this.challenge(id);
    }
    if (action === 'sessions') return this.openSession(id, await this.body(request, ['contract', 'challenge_id', 'subject', 'signature']));

    // A revoked instance has no session left, but its key still proves who it is.
    if (action === 'revocation/challenges') {
      await this.body(request, ['contract']);
      return this.challenge(`revocation/${id}`);
    }
    if (action === 'revocation') return this.revocation(id, await this.body(request, ['contract', 'challenge_id', 'subject', 'signature']));

    // The session is checked before the body is read, then again after it.
    const token = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
    this.session(id, token);
    if (action === 'messages') {
      const message = await this.body(request);
      return this.instanceMessage(this.session(id, token).instance, message);
    }
    if (action === 'deliveries/poll') {
      await this.body(request, ['contract']);
      return this.poll(id, token, request.signal);
    }
    if (action === 'recovery') {
      const { former_instance_ids } = await this.body(request, ['contract', 'former_instance_ids']);
      return this.recovery(this.session(id, token).instance, former_instance_ids);
    }
    const [, deliveryId, effect] = /^deliveries\/([^/]+)\/(authorize|result)$/.exec(action) ?? [];
    ensure(deliveryId, 'not_found');
    const body = await this.body(request, effect === 'authorize' ? ['contract'] : undefined);
    const { instance, session } = this.session(id, token);
    const delivery = instance.deliveries.get(deliveryId);
    ensure(delivery && delivery.generation === session.generation && this.now() < delivery.expires, 'not_found');
    return effect === 'authorize' ? this.authorize(instance, delivery) : this.result(delivery, body);
  }

  private async body(request: Request, fields?: string[]): Promise<Wire> {
    const bytes = await request.arrayBuffer();
    ensure(bytes.byteLength <= BODY_BYTES, 'message_too_large');
    let value: unknown;
    try {
      value = parseStoredJsonStrict(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch { throw new Refusal('validation_failed'); }
    ensure((value as Wire | null)?.contract === CONTRACT, 'unsupported_version');
    return fields ? closed(value, fields) : value as Wire;
  }

  private challenge(purpose: string): Wire {
    const now = this.now();
    for (const [id, { challenge }] of this.challenges) {
      if (now >= Date.parse(challenge.expires_at)) this.challenges.delete(id);
    }
    ensure(this.challenges.size < MAX_CHALLENGES, 'resource_limit');
    const challenge = {
      contract: CONTRACT, challenge_id: `challenge-${randomUUID()}`, nonce: randomBytes(32).toString('base64url'),
      issued_at: iso(now), expires_at: iso(now + CHALLENGE_MS),
    };
    this.challenges.set(challenge.challenge_id, { purpose, challenge });
    return challenge;
  }

  /** Any attempt uses the challenge up, even with a wrong proof. */
  private takeChallenge(purpose: string, id: unknown): Wire {
    const found = this.challenges.get(id as string);
    this.challenges.delete(id as string);
    ensure(found?.purpose === purpose && this.now() < Date.parse(found.challenge.expires_at), 'unauthorized');
    return found.challenge;
  }

  private registerOffer(body: Wire): Wire {
    const { offer, offer_sha256 } = body;
    const challenge = this.takeChallenge('offer', body.challenge_id);
    // The contract only checks an offer inside this answer.
    check(rules.validateMessage(this.offerAnswer('request-offer', 'account-offer', offer, offer_sha256)));
    const now = this.now();
    ensure(now >= Date.parse(offer.issued_at) && now < Date.parse(offer.expires_at), 'association_expired');
    const subject = {
      association_id: offer.association_id, offer_sha256,
      machine_id: offer.machine.machine_id, space_id: offer.space.space_id,
    };
    verifyProof(offer.machine.signing_public_key, proofBytes('machine-offer-proof', this.origin, challenge, subject), body.machine_signature);
    verifyProof(offer.space.signing_public_key, proofBytes('space-offer-proof', this.origin, challenge, subject), body.space_signature);
    const known = this.offers.get(offer.association_id);
    ensure(!known || known.digest === offer_sha256, 'operation_conflict');
    const token = known?.token ?? randomBytes(32).toString('base64url');
    if (!known) this.offers.set(offer.association_id, { offer, digest: offer_sha256, receipt: null, token });
    return { contract: CONTRACT, association_id: offer.association_id, offer_sha256, offer_token: token };
  }

  private offerAnswer(requestId: string, accountId: string, offer: Wire, digest: string): Wire {
    return { contract: CONTRACT, type: 'response', request_id: requestId, account_id: accountId, operation: 'association.read', result: { offer, offer_sha256: digest } };
  }

  private openSession(id: string, body: Wire): Wire {
    const challenge = this.takeChallenge(id, body.challenge_id);
    const subject = closed(body.subject, ['account_id', 'instance_id', 'space_id', 'producer_generation']);
    const generation = subject.producer_generation;
    ensure(typeof generation === 'string' && ID.test(generation), 'validation_failed');
    const instance = this.instances.get(id);
    ensure(instance, 'unauthorized');
    const { account_id, instance_id, space_id, instance_signing_public_key } = instance.binding;
    ensure(same(subject, { account_id, instance_id, space_id, producer_generation: generation }), 'unauthorized');
    verifyProof(instance_signing_public_key, proofBytes('service-session-proof', this.origin, challenge, subject), body.signature);
    const now = this.now();
    // A renewal keeps the session of the same generation until it expires.
    for (const [token, session] of instance.sessions) {
      if (session.generation !== generation || now >= session.expires) instance.sessions.delete(token);
    }
    const token = randomBytes(32).toString('base64url');
    instance.sessions.set(token, { generation, expires: now + SESSION_MS });
    this.wake(instance);
    return {
      contract: CONTRACT, account_id, instance_id, producer_generation: generation,
      session_token: token, issued_at: iso(now), expires_at: iso(now + SESSION_MS),
    };
  }

  private session(id: string, token: string) {
    const instance = this.instances.get(id);
    const session = instance?.sessions.get(token);
    ensure(instance && session && this.now() < session.expires, 'unauthorized');
    return { instance, session };
  }

  // Current state, read at the time of the answer. TLS authenticates it. Nothing
  // here is signed by the relay, so a copied answer proves nothing.

  /** Answer a machine about itself, or refuse. A refusal is never a proof. */
  private machineState(id: string, body: Wire): Wire {
    const challenge = this.takeChallenge(`machine/${id}`, body.challenge_id);
    const fields = MACHINE_QUERIES.get(body.subject?.kind);
    ensure(fields, 'validation_failed');
    const subject = closed(body.subject, ['kind', 'machine_id', ...fields]);
    ensure(['machine_id', ...fields].every(field => typeof subject[field] === 'string' && ID.test(subject[field])), 'validation_failed');
    const machine = this.machines.get(id);
    ensure(machine && subject.machine_id === id, 'unauthorized');
    verifyProof(machine.key, proofBytes('machine-state-proof', this.origin, challenge, subject), body.signature);
    return {
      contract: CONTRACT, challenge_id: challenge.challenge_id, subject,
      observed_at: iso(this.now()), result: this.machineResult(machine, subject),
    };
  }

  private machineResult(machine: Machine, subject: Wire): Wire {
    if (subject.kind === 'guest.authorization') return { authorization: machine.guests ? 'active' : 'withdrawn' };
    if (subject.kind === 'invitation.acceptance') {
      const invitation = this.invitations.get(subject.invitation_id);
      ensure(invitation && invitation.machineId === subject.machine_id && invitation.accountId === subject.account_id, 'not_found');
      ensure(invitation.acceptedAt, 'operation_conflict');
      return { accepted_at: invitation.acceptedAt };
    }
    // Same machine, space and account on both sides. Then only the states differ.
    const known = (instanceId: string) => {
      const binding = this.instances.get(instanceId)?.binding ?? this.retired.get(instanceId)?.binding;
      ensure(binding && ['machine_id', 'space_id', 'account_id'].every(field => binding[field] === subject[field]), 'not_found');
    };
    known(subject.revoked_instance_id);
    known(subject.instance_id);
    const former = this.retired.get(subject.revoked_instance_id);
    ensure(former && this.instances.has(subject.instance_id), 'operation_conflict');
    return { revoked_at: former.revokedAt };
  }

  /** Read by the instance itself, or its confirmation that it has stopped. */
  private revocation(id: string, body: Wire): Wire {
    const challenge = this.takeChallenge(`revocation/${id}`, body.challenge_id);
    const subject = closed(body.subject, ['account_id', 'instance_id', 'space_id', 'applied']);
    ensure(typeof subject.applied === 'boolean', 'validation_failed');
    const retired = this.retired.get(id);
    const binding = retired?.binding ?? this.instances.get(id)?.binding;
    ensure(binding, 'unauthorized');
    const { account_id, instance_id, space_id } = binding;
    ensure(same(subject, { account_id, instance_id, space_id, applied: subject.applied }), 'unauthorized');
    verifyProof(binding.instance_signing_public_key, proofBytes('instance-revocation-proof', this.origin, challenge, subject), body.signature);
    if (subject.applied) {
      ensure(retired, 'operation_conflict');
      retired.acknowledgedAt ??= iso(this.now());
    }
    return { contract: CONTRACT, challenge_id: challenge.challenge_id, observed_at: iso(this.now()), ...this.instanceState(id) };
  }

  /** What a restored space needs to end its hold, through its new instance. */
  private recovery(instance: Instance, former: unknown): Wire {
    const { account_id, instance_id } = instance.binding;
    ensure(Array.isArray(former) && former.length <= MAX_FORMER && new Set(former).size === former.length, 'validation_failed');
    const states = former.map(id => {
      const binding = this.instances.get(id)?.binding ?? this.retired.get(id)?.binding;
      // Another account looks like a missing instance.
      ensure(binding?.account_id === account_id && id !== instance_id, 'not_found');
      return this.instanceState(id);
    });
    return {
      contract: CONTRACT, observed_at: iso(this.now()),
      association: { account_id, instance_id, ...instance.association }, former: states,
    };
  }

  private instanceState(id: string): Wire {
    const retired = this.retired.get(id);
    return {
      instance_id: id, state: retired ? 'revoked' : 'active',
      revoked_at: retired?.revokedAt ?? null, acknowledged_at: retired?.acknowledgedAt ?? null,
    };
  }

  private instanceMessage(instance: Instance, request: Wire): Wire {
    const { account_id, instance_id } = instance.binding;
    check(rules.validateMessage(request));
    ensure(request.type === 'request', 'validation_failed');
    const base = { contract: CONTRACT, request_id: request.request_id, account_id, instance_id, operation: request.operation };
    try {
      check(rules.authorizeRequest(request, {
        actor: { kind: 'instance', active: true, account_id, instance_id },
        binding: instance.binding, rights: null, capabilities: CAPABILITIES,
      }));
      const answer = { ...base, type: 'response', result: this.instanceResult(instance, request) };
      check(rules.validateExchange(request, answer));
      return answer;
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      // A foreign account or instance is not echoed in an answer.
      if (error.code === 'not_found') throw error;
      const code = ERROR_CODES.includes(error.code) ? error.code : 'validation_failed';
      return { ...base, type: 'error', code, retryable: code === 'unavailable' };
    }
  }

  private instanceResult(instance: Instance, request: Wire): Wire {
    const { body } = request;
    if (request.operation === 'rights.publish') {
      const { rights } = body;
      const known = instance.rights.get(deviceKey(rights));
      ensure(!known || rights.generation > known.generation || same(rights, known), 'stale_rights');
      instance.rights.set(deviceKey(rights), rights);
      return { rights };
    }
    const sequence = instance.revocations.length;
    if (request.operation === 'mandate.sync') {
      ensure(body.after_sequence <= sequence, 'validation_failed');
      if (body.applied_through_sequence !== undefined) {
        this.confirmRevocations(instance, body.applied_through_sequence, this.now());
      }
      const revocations = instance.revocations.slice(body.after_sequence, body.after_sequence + this.syncPage);
      const through = body.after_sequence + revocations.length;
      return { after_sequence: body.after_sequence, through_sequence: through, complete: through === sequence, revocations };
    }
    ensure(request.operation === 'mandate.validate', 'forbidden');
    const now = this.now();
    if (body.applied_through_sequence <= sequence) this.confirmRevocations(instance, body.applied_through_sequence, now);
    const { account_id, instance_id } = instance.binding;
    const accountActive = !this.withdrawn.has(account_id);
    check(rules.inspectMandateValidation(request, {
      authorized: accountActive, revocationSequence: sequence,
      revoked: instance.revocations.some(item => item.mandate_id === body.mandate_id),
    }));
    const { space_rights: asked, ...mandate } = body;
    const result = { ...mandate, validated_at: iso(now), expires_at: iso(now + LIMITS.mandateMs) };
    if (!asked) return result;
    // The generation is the one of the association. Device rights have their own.
    check(rules.inspectSpaceRightsValidation(request, {
      authority: this.spaceRights, accountActive, instanceActive: this.instances.get(instance_id) === instance,
      binding: instance.binding, rightsGeneration: instance.association.rights_generation, revocationSequence: sequence,
    }));
    return { ...result, space_rights: { account_id, instance_id, ...asked, validated_at: result.validated_at, applied_through_sequence: sequence } };
  }

  /** Only `applied_through_sequence` confirms the effect of a revocation. */
  private confirmRevocations(instance: Instance, through: number, now: number) {
    for (const { sequence, operation_id, mandate_id, mandate_revision, deployment_id } of instance.revocations.slice(0, through)) {
      const receipt = instance.receipts.get(operation_id)!;
      if (receipt.state !== 'pending') continue;
      instance.receipts.set(operation_id, {
        ...receipt, state: 'applied', completed_at: iso(now),
        result: { mandate_id, mandate_revision, deployment_id, revocation_sequence: sequence, applied_at: iso(now) },
      });
    }
  }

  private async poll(id: string, token: string, signal: AbortSignal): Promise<Wire | null> {
    const deadline = performance.now() + this.pollMs;
    for (;;) {
      const { instance, session } = this.session(id, token);
      if (signal.aborted) return null;
      for (const delivery of instance.deliveries.values()) {
        if (delivery.generation !== null || this.now() >= delivery.expires) continue;
        if (!this.permits(instance, delivery.device, delivery.message.operation)) {
          delivery.settle({ outcome: 'refused', code: 'forbidden', source: 'relay' });
          continue;
        }
        // Given once. A lost answer is an uncertain outcome, never a second try.
        delivery.generation = session.generation;
        return { contract: CONTRACT, delivery_id: delivery.id, actor: delivery.device, message: delivery.message };
      }
      const left = deadline - performance.now();
      if (left <= 0) return null;
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', done);
          instance.waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, left);
        signal.addEventListener('abort', done);
        instance.waiters.add(done);
      });
    }
  }

  private wake(instance: Instance) {
    for (const waiter of [...instance.waiters]) waiter();
  }

  /** What the relay can check: the device session and the published rights. */
  private permits(instance: Instance, device: Device, operation: string) {
    const rights = instance.rights.get(deviceKey(device));
    const { permission } = OPERATIONS[operation];
    return this.devices.has(device.session_id) && !this.withdrawn.has(device.account_id) && device.account_id === instance.binding.account_id
      && rights?.state === 'granted' && (permission === null || rights.permissions.includes(permission));
  }

  private authorize(instance: Instance, delivery: Delivery): Wire {
    // 403 speaks of the device. 401 would speak of the service session.
    ensure(this.permits(instance, delivery.device, delivery.message.operation), 'forbidden');
    return { contract: CONTRACT, execute_before: iso(Math.min(this.now() + EXECUTE_MS, delivery.expires)) };
  }

  private result(delivery: Delivery, body: Wire): void {
    if (body.outcome === 'refused') {
      closed(body, ['contract', 'outcome', 'code']);
      ensure(ERROR_CODES.includes(body.code), 'validation_failed');
      return delivery.settle({ outcome: 'refused', code: body.code, source: 'instance' });
    }
    closed(body, ['contract', 'outcome', 'message']);
    ensure(body.outcome === 'answered', 'validation_failed');
    const { message } = body;
    const request = delivery.message;
    check(rules.validateMessage(message));
    const routed = ['request_id', 'account_id', 'session_id', 'device_id', 'instance_id', 'operation'];
    ensure(message.type === 'sealed' && message.direction === 'response'
      && routed.every(field => message[field] === request[field])
      && message.sender_public_key === request.recipient_public_key
      && message.recipient_public_key === request.sender_public_key
      && this.now() < Date.parse(message.expires_at), 'validation_failed');
    delivery.settle({ outcome: 'answered', message });
  }

  // Session management is private to the harness. A public session ID is never a bearer.
  deviceToken(sessionId: string): string {
    this.device(sessionId);
    const token = randomBytes(32).toString('base64url');
    this.deviceTokens.set(token, sessionId);
    return token;
  }

  /** Open a synthetic device session. */
  openDevice(accountId: string): Device {
    const device = { account_id: accountId, session_id: `session-${randomUUID()}`, device_id: `device-${randomUUID()}` };
    this.devices.set(device.session_id, device);
    return device;
  }

  /** Close it. A delivery already given to the instance loses its next effects. */
  closeDevice(sessionId: string) {
    this.devices.delete(sessionId);
    for (const [token, session] of this.deviceTokens) {
      if (session === sessionId) this.deviceTokens.delete(token);
    }
    for (const instance of this.instances.values()) {
      for (const delivery of [...instance.deliveries.values()]) {
        if (delivery.device.session_id === sessionId && delivery.generation === null) delivery.settle({ outcome: 'refused', code: 'session_revoked', source: 'relay' });
      }
    }
  }

  private device(sessionId: string): Device {
    const device = this.devices.get(sessionId);
    ensure(device && !this.withdrawn.has(device.account_id), 'unauthorized');
    return device;
  }

  private async offerExchange(id: string, action: string, request: Request): Promise<Wire | null> {
    const offer = this.offers.get(id);
    const live = () => this.now() < Date.parse(offer!.offer.expires_at);
    ensure(offer && request.headers.get('authorization') === 'Bearer ' + offer.token && live(), 'unauthorized');
    if (action === 'poll') {
      await this.body(request, ['contract']);
      if (!offer.confirmation) {
        ensure(!offer.wake, 'resource_limit');
        await new Promise<void>(resolve => {
          const done = () => {
            clearTimeout(timer);
            request.signal.removeEventListener('abort', done);
            delete offer.wake;
            resolve();
          };
          const timer = setTimeout(done, this.pollMs);
          offer.wake = done;
          request.signal.addEventListener('abort', done, { once: true });
        });
      }
      ensure(live(), 'unauthorized');
      const delivery = offer.confirmation;
      return delivery ? { contract: CONTRACT, delivery_id: delivery.id, message: delivery.request } : null;
    }
    const body = await this.body(request, ['contract', 'delivery_id', 'accepted']);
    const delivery = offer.confirmation;
    ensure(live() && delivery && body.delivery_id === delivery.id && typeof body.accepted === 'boolean', 'not_found');
    delivery.decide(body.accepted);
    return delivery.result;
  }

  /** Device side of the test. The space sees the proof only over HTTPS.
   * Keep the completed exchange for a lost decision response until expiry. */
  confirmThroughSpace(session: string, request: Wire): Promise<Wire> {
    const snapshot = structuredClone(request);
    let resolve!: (value: Wire) => void;
    let reject!: (reason: unknown) => void;
    const result = new Promise<Wire>((ok, fail) => { resolve = ok; reject = fail; });
    const answer = this.confirm(session, snapshot, proof => new Promise<boolean>(accept => {
      const offer = this.offers.get(proof.body.association_id)!;
      ensure(!offer.confirmation, 'resource_limit');
      const timer = setTimeout(() => decide(false), DELIVERY_MS);
      const decide = (accepted: boolean) => { clearTimeout(timer); accept(accepted); };
      offer.confirmation = { id: randomUUID(), request: proof, decide, result };
      offer.wake?.();
    }));
    answer.then(resolve, error => {
      const offer = this.offers.get(snapshot.body.association_id);
      if (offer?.confirmation?.result === result) delete offer.confirmation;
      reject(error);
    });
    return result;
  }

  /** The relay never receives the link secret. */
  async confirm(sessionId: string, request: Wire, proven: (request: Wire) => boolean | Promise<boolean>): Promise<Wire> {
    const admit = () => {
      const device = this.device(sessionId);
      check(rules.authorizeRequest(request, { actor: { kind: 'session', active: true, ...device }, binding: {}, rights: null, capabilities: [] }));
      ensure(request.operation === 'association.confirm', 'validation_failed');
      const pending = this.offers.get(request.body.association_id);
      ensure(pending, 'not_found');
      const now = this.now();
      if (pending.receipt) {
        const retry = rules.inspectRetry(pending.receipt, request, device);
        ensure(retry.valid, 'association_used');
      } else {
        ensure(now < Date.parse(pending.offer.expires_at), 'association_expired');
        ensure(request.body.offer_sha256 === pending.digest, 'integrity_failed');
      }
      return { device, pending, now };
    };
    const answer = (receipt: Wire, replayed: boolean) => {
      const message = { contract: CONTRACT, type: 'response', request_id: request.request_id, account_id: request.account_id, operation: request.operation, result: { receipt, replayed } };
      check(rules.validateExchange(request, message));
      return message;
    };
    const { receipt } = admit().pending;
    if (receipt) return answer(receipt, true);
    ensure(await proven(request), 'integrity_failed');
    // Everything may have changed during the check of the space.
    const { device, pending, now } = admit();
    if (pending.receipt) return answer(pending.receipt, true);
    const { offer, digest } = pending;
    const { machine, space } = offer;
    const key = request.body.device_encryption_public_key;
    ensure(![machine.signing_public_key, space.signing_public_key, space.encryption_public_key].includes(key), 'key_reused');
    const instanceId = `instance-${randomUUID()}`;
    const binding = {
      association_id: offer.association_id, offer_sha256: digest, account_id: device.account_id,
      machine_id: machine.machine_id, space_id: space.space_id, instance_id: instanceId, usage: space.usage,
      machine_signing_public_key: machine.signing_public_key, instance_signing_public_key: space.signing_public_key,
      instance_encryption_public_key: space.encryption_public_key,
    };
    // The key of a machine outlives its revoked instances.
    const known = this.machines.get(machine.machine_id);
    ensure(!known || known.key === machine.signing_public_key, 'identity_mismatch');
    // With the same key, a revoked server could open a session on the new instance.
    const retiredKeys = [...this.retired.values()].flatMap(({ binding: item }) => [item.instance_signing_public_key, item.instance_encryption_public_key]);
    ensure(![space.signing_public_key, space.encryption_public_key].some(item => retiredKeys.includes(item)), 'key_reused');
    check(rules.validateBindings([...this.instances.values()].map(item => item.binding).concat(binding)));
    const rights = { ...device, instance_id: instanceId, generation: 1, state: 'granted', permissions: FIRST_PERMISSIONS };
    const created = {
      operation_id: request.body.operation_id, operation: request.operation, actor: device, instance_id: instanceId,
      parameters_sha256: rules.parametersDigest(request), state: 'applied', recorded_at: iso(now), completed_at: iso(now),
      result: { binding, rights }, failure: null,
    };
    const message = answer(created, false);
    pending.receipt = created;
    if (!known) this.machines.set(machine.machine_id, { key: machine.signing_public_key, guests: false });
    this.instances.set(instanceId, {
      binding, association: { rights_generation: rights.generation, rights_validated_at: created.recorded_at },
      sessions: new Map(), rights: new Map([[deviceKey(device), rights]]), deliveries: new Map(),
      receipts: new Map(), revocations: [], waiters: new Set(),
    });
    return message;
  }

  /** Other requests readable by the relay: `association.read`, `mandate.revoke`
   * and the receipt of a revocation. A refusal is thrown. */
  request(sessionId: string, request: Wire): Wire {
    const device = this.device(sessionId);
    check(rules.validateMessage(request));
    const instance = this.instances.get(request.instance_id);
    ensure(instance || request.operation === 'association.read', 'not_found');
    check(rules.authorizeRequest(request, {
      actor: { kind: 'session', active: true, ...device }, binding: instance?.binding ?? {},
      rights: instance?.rights.get(deviceKey(device)) ?? null, capabilities: CAPABILITIES,
    }));
    const { body } = request;
    let answer: Wire;
    if (request.operation === 'association.read') {
      const found = this.offers.get(body.association_id);
      ensure(found, 'not_found');
      ensure(!found.receipt, 'association_used');
      ensure(this.now() < Date.parse(found.offer.expires_at), 'association_expired');
      answer = this.offerAnswer(request.request_id, request.account_id, found.offer, found.digest);
    } else {
      let result: Wire;
      if (request.operation === 'mandate.revoke') {
        result = this.revokeMandate(instance!, device, request);
      } else {
        // Any other receipt belongs to the instance and travels sealed.
        ensure(request.operation === 'operation.read' && body.operation === 'mandate.revoke', 'validation_failed');
        const receipt = instance!.receipts.get(body.operation_id);
        ensure(receipt, 'not_found');
        result = { receipt };
      }
      answer = { contract: CONTRACT, type: 'response', request_id: request.request_id, account_id: request.account_id, instance_id: request.instance_id, operation: request.operation, result };
    }
    check(rules.validateExchange(request, answer));
    return answer;
  }

  private revokeMandate(instance: Instance, device: Device, request: Wire): Wire {
    const { operation_id, ...mandate } = request.body;
    const stored = instance.receipts.get(operation_id) ?? null;
    check(rules.inspectRetry(stored, request, device));
    if (stored) return { receipt: stored, replayed: true };
    const recorded = iso(this.now());
    const receipt = {
      operation_id, operation: request.operation, actor: device, instance_id: request.instance_id,
      parameters_sha256: rules.parametersDigest(request), state: 'pending', recorded_at: recorded,
      completed_at: null, result: null, failure: null,
    };
    instance.revocations.push({ sequence: instance.revocations.length + 1, operation_id, ...mandate, revoked_at: recorded });
    instance.receipts.set(operation_id, receipt);
    return { receipt, replayed: false };
  }

  /** Queue a sealed request. Its content is neither opened nor changed.
   * Admission throws. The promise then gives the only outcome. */
  submit(sessionId: string, message: Wire): Promise<Outcome> {
    const device = this.device(sessionId);
    check(rules.validateMessage(message));
    ensure(message.type === 'sealed' && message.direction === 'request', 'validation_failed');
    const instance = this.instances.get(message.instance_id);
    ensure(instance && message.account_id === device.account_id && instance.binding.account_id === device.account_id, 'not_found');
    ensure(message.session_id === device.session_id && message.device_id === device.device_id, 'forbidden');
    ensure(this.permits(instance, device, message.operation), 'forbidden');
    const now = this.now();
    const expires = Math.min(Date.parse(message.expires_at), now + DELIVERY_MS);
    ensure(now < expires, 'validation_failed');
    ensure(instance.deliveries.size < MAX_DELIVERIES, 'resource_limit');
    return new Promise(resolve => {
      const id = `delivery-${randomUUID()}`;
      const delivery: Delivery = {
        id, device, message: structuredClone(message), expires, generation: null,
        settle: outcome => {
          clearTimeout(timer);
          instance.deliveries.delete(id);
          resolve(this.devices.has(sessionId) ? outcome : { outcome: 'refused', code: 'session_revoked', source: 'relay' });
        },
      };
      // Once given to the instance, the effect is uncertain.
      const timer = setTimeout(() => delivery.settle({
        outcome: 'refused', code: delivery.generation === null ? 'instance_offline' : 'unavailable', source: 'relay',
      }), expires - now);
      instance.deliveries.set(id, delivery);
      this.wake(instance);
    });
  }

  /** Decision of the relay's operator. A machine starts without it. */
  authorizeGuests(machineId: string, active: boolean) {
    const machine = this.machines.get(machineId);
    ensure(machine, 'not_found');
    machine.guests = active;
  }

  /** Invite an account on the machine of a personal instance. Repeating it does nothing. */
  invite(instanceId: string, invitationId: string, accountId: string, expires: number) {
    const binding = this.instances.get(instanceId)?.binding;
    ensure(binding?.usage === 'personal', 'not_found');
    ensure(ID.test(invitationId) && ID.test(accountId), 'validation_failed');
    const machineId: string = binding.machine_id;
    const known = this.invitations.get(invitationId);
    if (known) {
      ensure(known.machineId === machineId && known.accountId === accountId && known.expires === expires, 'operation_conflict');
      return;
    }
    ensure(this.machines.get(machineId)!.guests, 'forbidden');
    ensure(this.now() < expires, 'validation_failed');
    this.invitations.set(invitationId, { machineId, accountId, expires, acceptedAt: null });
  }

  /** Accept with the session of the invited account. The first acceptance is final. */
  acceptInvitation(sessionId: string, invitationId: string) {
    const device = this.device(sessionId);
    const invitation = this.invitations.get(invitationId);
    ensure(invitation?.accountId === device.account_id, 'not_found');
    if (invitation.acceptedAt) return;
    ensure(this.machines.get(invitation.machineId)!.guests, 'forbidden');
    ensure(this.now() < invitation.expires, 'association_expired');
    invitation.acceptedAt = iso(this.now());
  }

  /** Withdraw an account for good. The service sessions of its instances stay open,
   * but they no longer renew anything. */
  withdrawAccount(accountId: string) {
    this.withdrawn.add(accountId);
  }

  /** Revoke an instance for good. Its identifier is random and never reused.
   * A trace stays for the attestations, with the date of the first call. */
  revokeInstance(id: string) {
    const instance = this.instances.get(id);
    if (!instance) return;
    this.instances.delete(id);
    this.retired.set(id, { binding: instance.binding, revokedAt: iso(this.now()), acknowledgedAt: null });
    for (const delivery of [...instance.deliveries.values()]) delivery.settle({ outcome: 'refused', code: 'not_found', source: 'relay' });
    this.wake(instance);
  }
}
