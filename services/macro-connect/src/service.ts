// Decisions of the service. HTTP stays in http.ts, SQL in store.ts and the rules
// of the messages in the contract. State needed after a restart is in SQLite.
// Challenges and exchanges in progress are not: losing them is safe.
import { attest, predecessor } from './replacement';
import { randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import { CONTRACT, DEVICE_RIGHTS_EXTENSION, LIMITS, OPERATIONS, SPACE_RIGHTS_EXTENSION, validateDeviceRights, type Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { macroServerContract as rules } from '../../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import type { AccountSessions, AccountStatusSource } from './accounts';
import {
  check, closed, ensure, ERROR_CODES, FIRST_PERMISSIONS, isId, iso, matchesHash, newToken, proofBytes, Refusal, same, SPACE_RENEWAL_EXTENSION,
  tokenHash, verifyProof, type Device,
} from './protocol';
import type { Instance, Offer, Store } from './store';

const CHALLENGE_MS = 2 * 60_000;
const SESSION_MS = 60 * 60_000;
const EXECUTE_MS = 5_000;
const OFFER_CHALLENGES = 1_024;
const INSTANCE_CHALLENGES = 8;
const OPEN_OFFERS = 1_024;
/** Same limit as the space, which then forgets the secret of the link. */
const OFFER_REFUSALS = 10;
const INSTANCE_DELIVERIES = 32;
const TOTAL_DELIVERIES = 512;
const CAPABILITIES = ['macro-server-rights-1', 'macro-server-mandates-1', 'macro-server-receipts-1'];
/** Codes of the rules that the error message of the contract names differently. */
const ALIASES: Record<string, string> = {
  personal_space_exists: 'already_associated', account_space_exists: 'already_associated', identity_reused: 'already_associated',
};

/** Session checked for this request. The token stays in memory, to check the
 * session again before each effect. */
export interface Caller { device: Device; token: string }
/** An unauthenticated `refused` never proves what the instance did. */
export type Outcome = { outcome: 'answered'; message: Wire } | { outcome: 'refused'; code: string };
export interface ServiceOptions {
  replacementKey?: KeyObject;
  store: Store; accounts: AccountSessions;
  /** Without it, nothing here can date the rights of a space. */
  accountStatus?: AccountStatusSource;
  /** Public origin, signed in every proof. */
  origin: string;
  now?: () => number; pollMs?: number; deliveryMs?: number; syncPage?: number;
}
interface Confirmation {
  id: string; caller: Caller; request: Wire; settling: Promise<Wire> | null;
  receipt: Promise<Wire>; resolve(receipt: Wire): void; reject(reason: unknown): void;
}
interface Delivery {
  id: string; caller: Caller; message: Wire; expires: number;
  /** Generation that received it, null while queued. */
  generation: string | null;
  /** Aborted once the device stopped waiting. */
  signal: AbortSignal;
  settle(outcome: Outcome): void;
}
const refused = (code: string): Outcome => ({ outcome: 'refused', code });

/** One waiting request per key. A newer one releases it, so that nothing is
 * given to a connection that its client has abandoned. */
class Waiters {
  private readonly current = new Map<string, () => void>();
  wake(key: string) { this.current.get(key)?.(); }
  wakeAll() { for (const wake of [...this.current.values()]) wake(); }
  wait(key: string, delay: number, signal: AbortSignal) {
    return new Promise<void>(resolve => {
      this.wake(key);
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        if (this.current.get(key) === done) this.current.delete(key);
        resolve();
      };
      const timer = setTimeout(done, delay);
      this.current.set(key, done);
      signal.addEventListener('abort', done);
      if (signal.aborted) done();
    });
  }
}

export class ConnectService {
  private readonly replacementKey?: KeyObject;
  private readonly store: Store;
  private readonly accounts: AccountSessions;
  private readonly accountStatus?: AccountStatusSource;
  private readonly origin: string;
  private readonly now: () => number;
  private readonly pollMs: number;
  private readonly deliveryMs: number;
  private readonly syncPage: number;
  private readonly challenges = new Map<string, { purpose: string; challenge: Wire }>();
  private readonly confirmations = new Map<string, Confirmation>();
  private readonly deliveries = new Map<string, Map<string, Delivery>>();
  private readonly waiters = new Waiters();
  private readonly polls = new Map<string, symbol>();
  private closing = false;

  constructor({ replacementKey, accountStatus, store, accounts, origin, now = Date.now, pollMs = 25_000, deliveryMs = 60_000, syncPage = 128 }: ServiceOptions) {
    this.replacementKey = replacementKey;
    this.store = store; this.accounts = accounts; this.accountStatus = accountStatus; this.origin = origin; this.now = now;
    this.pollMs = pollMs; this.deliveryMs = deliveryMs; this.syncPage = syncPage;
    store.write(() => store.purgeOffers(now()));
  }

  get closed() { return this.closing; }

  /** Only renewal requires a live account status source. */
  get extensions(): string[] {
    return ['macro-server-account-deletion-1', DEVICE_RIGHTS_EXTENSION,
      ...(this.accountStatus ? [SPACE_RIGHTS_EXTENSION, SPACE_RENEWAL_EXTENSION] : [])];
  }

  /** Give every waiting request an answer. Outcomes already in progress stay uncertain. */
  close() {
    this.closing = true;
    for (const [id, pending] of this.confirmations) this.dropConfirmation(id, pending, 'unavailable');
    for (const queue of this.deliveries.values()) for (const delivery of [...queue.values()]) delivery.settle(refused('unavailable'));
    this.waiters.wakeAll();
  }

  // Challenges

  challenge(purpose: 'offer' | { instance: string; revocation?: boolean }): Wire {
    const now = this.now();
    const challenge = {
      contract: CONTRACT, challenge_id: `challenge-${randomUUID()}`, nonce: randomBytes(32).toString('base64url'),
      issued_at: iso(now), expires_at: iso(now + CHALLENGE_MS),
    };
    // Same answer for an unknown instance, whose proof fails anyway. Not kept.
    if (purpose !== 'offer' && !(purpose.revocation ? this.store.instance(purpose.instance) : this.active(purpose.instance))) return challenge;
    const key = purpose === 'offer' ? purpose : purpose.revocation ? `revocation/${purpose.instance}` : purpose.instance;
    let waiting = 0;
    for (const [id, item] of this.challenges) {
      if (now >= Date.parse(item.challenge.expires_at)) this.challenges.delete(id);
      else if (item.purpose === key) waiting++;
    }
    ensure(waiting < (purpose === 'offer' ? OFFER_CHALLENGES : INSTANCE_CHALLENGES), 'resource_limit');
    this.challenges.set(challenge.challenge_id, { purpose: key, challenge });
    return challenge;
  }

  /** Any attempt uses the challenge up, even with a wrong proof. */
  private takeChallenge(purpose: string, id: unknown): Wire {
    const found = this.challenges.get(id as string);
    this.challenges.delete(id as string);
    ensure(found?.purpose === purpose && this.now() < Date.parse(found.challenge.expires_at), 'unauthorized');
    return found.challenge;
  }

  // Offers, on the side of the space

  registerOffer(body: Wire, previous: string | null = null): Wire {
    const { offer, offer_sha256 } = body;
    const challenge = this.takeChallenge('offer', body.challenge_id);
    // The contract only checks an offer inside this answer.
    check(rules.validateMessage(this.offerAnswer('request-offer', 'account-offer', offer, offer_sha256)));
    const { machine, space, association_id } = offer;
    const subject = { association_id, offer_sha256, machine_id: machine.machine_id, space_id: space.space_id };
    verifyProof(machine.signing_public_key, previous
      ? proofBytes('machine-replacement-offer-proof', this.origin, challenge, { offer: subject, revoked_instance_id: previous })
      : proofBytes('machine-offer-proof', this.origin, challenge, subject), body.machine_signature);
    verifyProof(space.signing_public_key, proofBytes('space-offer-proof', this.origin, challenge, subject), body.space_signature);
    const token = newToken();
    this.store.write(() => {
      const now = this.now();
      ensure(now >= Date.parse(offer.issued_at) && now < Date.parse(offer.expires_at), 'association_expired');
      this.store.purgeOffers(now);
      if (previous) {
        ensure(this.replacementKey, 'unavailable');
        const account = predecessor(this.store, previous, offer, now);
        ensure(!this.store.isWithdrawn(account), 'forbidden');
      }
      const known = this.store.offer(association_id);
      ensure(!known || (known.digest === offer_sha256 && known.previous === previous), 'operation_conflict');
      if (known) ensure(known.refusals < OFFER_REFUSALS, 'association_expired');
      else ensure(this.store.openOffers() < OPEN_OFFERS, 'resource_limit');
      // Only a digest is kept: registering again replaces a lost token.
      this.store.saveOffer(offer, offer_sha256, tokenHash(token), previous);
    });
    return { contract: CONTRACT, association_id, offer_sha256, offer_token: token };
  }

  private offerAnswer(requestId: string, accountId: string, offer: Wire, digest: string): Wire {
    return { contract: CONTRACT, type: 'response', request_id: requestId, account_id: accountId, operation: 'association.read', result: { offer, offer_sha256: digest } };
  }

  private live(offer: Offer) { return this.now() < offer.expiresAt && offer.refusals < OFFER_REFUSALS; }

  offerSession(id: string, token: string): Offer {
    const offer = this.store.offer(id);
    ensure(offer && matchesHash(token, offer.tokenHash) && this.live(offer), 'unauthorized');
    return offer;
  }

  async pollOffer(id: string, token: string, signal: AbortSignal): Promise<Wire | null> {
    const next = () => {
      const { deliveryId, request } = this.offerSession(id, token);
      // After the creation too, for a space that lost the answer to its decision.
      if (deliveryId && request) return { contract: CONTRACT, delivery_id: deliveryId, message: request };
      const pending = this.confirmations.get(id);
      return pending ? { contract: CONTRACT, delivery_id: pending.id, message: pending.request } : null;
    };
    const ready = next();
    if (ready || this.closing) return ready;
    await this.waiters.wait(`offer/${id}`, this.pollMs, signal);
    return signal.aborted ? null : next();
  }

  /** Decision of the space, which alone can check the secret of the link. */
  async decide(id: string, token: string, deliveryId: unknown, accepted: unknown): Promise<Wire> {
    const offer = this.offerSession(id, token);
    ensure(typeof accepted === 'boolean', 'validation_failed');
    if (offer.receipt) {
      ensure(offer.deliveryId === deliveryId && offer.request, 'not_found');
      ensure(accepted, 'operation_conflict');
      return this.confirmed(offer.request, offer.receipt, false);
    }
    const pending = this.confirmations.get(id);
    ensure(pending && pending.id === deliveryId, 'not_found');
    if (!accepted) {
      ensure(!pending.settling, 'operation_conflict');
      this.store.refuseOffer(id);
      this.dropConfirmation(id, pending, 'integrity_failed');
      throw new Refusal('integrity_failed');
    }
    pending.settling ??= this.associate(id, pending);
    return this.confirmed(pending.request, await pending.settling, false);
  }

  private dropConfirmation(id: string, pending: Confirmation, code: string) {
    if (this.confirmations.get(id) === pending) this.confirmations.delete(id);
    pending.reject(new Refusal(code));
  }

  private async associate(id: string, pending: Confirmation): Promise<Wire> {
    try {
      const { device, token } = pending.caller;
      const current = await this.accounts.authenticate(token);
      ensure(this.confirmations.get(id) === pending, 'not_found');
      if (!current || !same(current, device) || this.store.isWithdrawn(device.account_id)) {
        this.dropConfirmation(id, pending, 'unauthorized');
        // 401 would speak of the session of the offer.
        throw new Refusal('forbidden');
      }
      const receipt = this.store.write(() => this.createInstance(device, pending));
      this.confirmations.delete(id);
      pending.resolve(receipt);
      return receipt;
    } catch (error) {
      pending.settling = null;
      // Nothing was created. After an outage, the space may decide again.
      if (error instanceof Refusal && error.code !== 'unavailable') this.dropConfirmation(id, pending, error.code);
      throw error;
    }
  }

  /** Inside one transaction, on a state read again after the proof. */
  private createInstance(device: Device, { id, request }: Confirmation): Wire {
    const { offer, digest, receipt } = this.admitConfirmation(device, request);
    if (receipt) return receipt;
    const { machine, space } = offer;
    const now = this.now();
    const instanceId = `instance-${randomUUID()}`;
    const binding = {
      association_id: offer.association_id, offer_sha256: digest, account_id: device.account_id,
      machine_id: machine.machine_id, space_id: space.space_id, instance_id: instanceId, usage: space.usage,
      machine_signing_public_key: machine.signing_public_key, instance_signing_public_key: space.signing_public_key,
      instance_encryption_public_key: space.encryption_public_key,
    };
    // The key of a machine outlives its revoked instances.
    const machineKey = this.store.machineKey(machine.machine_id);
    ensure(!machineKey || machineKey === machine.signing_public_key, 'identity_mismatch');
    ensure(!this.store.retiredKey([space.signing_public_key, space.encryption_public_key]), 'key_reused');
    check(rules.validateBindings([...this.store.relatedBindings(binding), binding]));
    const rights = { ...device, instance_id: instanceId, generation: 1, state: 'granted', permissions: FIRST_PERMISSIONS };
    const created = {
      operation_id: request.body.operation_id, operation: request.operation, actor: device, instance_id: instanceId,
      parameters_sha256: rules.parametersDigest(request), state: 'applied', recorded_at: iso(now), completed_at: iso(now),
      result: { binding, rights }, failure: null,
    };
    this.confirmed(request, created, false);
    this.store.associate(binding, rights, created, { id, request }, now);
    return created;
  }

  private admitConfirmation(device: Device, request: Wire): Offer {
    check(rules.authorizeRequest(request, { actor: { kind: 'session', active: true, ...device }, binding: {}, rights: null, capabilities: [] }));
    const offer = this.store.offer(request.body.association_id);
    ensure(offer, 'not_found');
    if (offer.receipt) {
      ensure(rules.inspectRetry(offer.receipt, request, device).valid, 'association_used');
      return offer;
    }
    if (offer.previous) {
      ensure(this.replacementKey, 'unavailable');
      ensure(predecessor(this.store, offer.previous, offer.offer, this.now()) === device.account_id &&
        !this.store.isWithdrawn(device.account_id), 'forbidden');
    }
    ensure(this.live(offer), 'association_expired');
    ensure(request.body.offer_sha256 === offer.digest, 'integrity_failed');
    const { machine, space } = offer.offer;
    ensure(![machine.signing_public_key, space.signing_public_key, space.encryption_public_key].includes(request.body.device_encryption_public_key), 'key_reused');
    return offer;
  }

  private confirmed(request: Wire, receipt: Wire, replayed: boolean): Wire {
    return this.answer(request, { receipt, replayed });
  }

  private answer(request: Wire, result: Wire): Wire {
    const { request_id, account_id, instance_id, operation } = request;
    const message = { contract: CONTRACT, type: 'response', request_id, account_id, ...(instance_id && { instance_id }), operation, result };
    check(rules.validateExchange(request, message));
    return message;
  }

  // Devices

  async caller(token: string): Promise<Caller> {
    const device = await this.accounts.authenticate(token);
    ensure(device && !this.store.isWithdrawn(device.account_id), 'unauthorized');
    return { device, token };
  }

  /** A withdrawn device can still learn that fact, but only for its own authenticated session. */
  deviceRights({ device }: Caller, request: Wire): Wire {
    const { extension, request_id, instance_id } = closed(request, ['contract', 'extension', 'request_id', 'instance_id']);
    ensure(extension === DEVICE_RIGHTS_EXTENSION, 'unsupported_version');
    ensure(isId(request_id) && isId(instance_id), 'validation_failed');
    ensure(this.active(instance_id)?.binding.account_id === device.account_id, 'not_found');
    const rights = this.store.rights(instance_id, device);
    ensure(rights, 'not_found');
    const answer = { contract: CONTRACT, extension, request_id, instance_id, rights };
    ensure(validateDeviceRights(rules, request, answer, device).valid, 'unavailable');
    return answer;
  }

  /** Still the same session, asked again just before an effect. */
  private async stillActive({ device, token }: Caller) {
    const current = await this.accounts.authenticate(token);
    return !!current && same(current, device) && !this.store.isWithdrawn(device.account_id);
  }

  /** Clear messages of the Connect plane. A refusal by a rule is a message too. */
  async deviceMessage(caller: Caller, request: Wire): Promise<Wire> {
    check(rules.validateMessage(request));
    ensure(request.type === 'request', 'validation_failed');
    ensure(request.account_id === caller.device.account_id, 'not_found');
    try {
      switch (request.operation) {
        case 'association.confirm': return await this.confirm(caller, request);
        case 'association.read': return this.readOffer(caller.device, request);
        case 'mandate.revoke': return this.revokeMandate(caller.device, request);
        case 'operation.read': return this.readReceipt(caller.device, request);
        default: throw new Refusal('forbidden');
      }
    } catch (error) {
      if (!(error instanceof Refusal) || error.code === 'unauthorized') throw error;
      const named = ALIASES[error.code] ?? error.code;
      const code = ERROR_CODES.includes(named) ? named : 'validation_failed';
      const { request_id, account_id, instance_id, operation } = request;
      const reply = { contract: CONTRACT, type: 'error', request_id, account_id, operation, ...(instance_id && { instance_id }),
        code, retryable: code === 'unavailable' };
      check(rules.validateExchange(request, reply));
      return reply;
    }
  }

  private readOffer(device: Device, request: Wire): Wire {
    check(rules.authorizeRequest(request, { actor: { kind: 'session', active: true, ...device }, binding: {}, rights: null, capabilities: [] }));
    const found = this.store.offer(request.body.association_id);
    ensure(found, 'not_found');
    ensure(!found.receipt, 'association_used');
    ensure(this.live(found), 'association_expired');
    return this.answer(request, { offer: found.offer, offer_sha256: found.digest });
  }

  /** Wait for the space to check the proof. The service never sees the secret. */
  private async confirm(caller: Caller, message: Wire): Promise<Wire> {
    const request = structuredClone(message);
    const { receipt } = this.admitConfirmation(caller.device, request);
    if (receipt) return this.confirmed(request, receipt, true);
    ensure(!this.closing, 'unavailable');
    const id: string = request.body.association_id;
    const pending = this.confirmations.get(id);
    if (pending) {
      // The same confirmation, sent again after a lost answer, joins the first.
      ensure(same(pending.caller.device, caller.device) && same(pending.request.body, request.body), 'resource_limit');
      return this.confirmed(request, await pending.receipt, true);
    }
    const { promise, resolve, reject } = Promise.withResolvers<Wire>();
    promise.catch(() => undefined);
    const created: Confirmation = { id: `delivery-${randomUUID()}`, caller, request, settling: null, receipt: promise, resolve, reject };
    this.confirmations.set(id, created);
    // The space did not answer. The device may send the same request again.
    const timer = setTimeout(() => this.dropConfirmation(id, created, 'unavailable'), this.deliveryMs);
    this.waiters.wake(`offer/${id}`);
    try { return this.confirmed(request, await promise, false); } finally { clearTimeout(timer); }
  }

  private authorizeDevice(device: Device, request: Wire): Instance {
    const instance = this.active(request.instance_id);
    ensure(instance, 'not_found');
    check(rules.authorizeRequest(request, {
      actor: { kind: 'session', active: true, ...device }, binding: instance.binding,
      rights: this.store.rights(request.instance_id, device), capabilities: CAPABILITIES,
    }));
    return instance;
  }

  private revokeMandate(device: Device, request: Wire): Wire {
    const { operation_id, ...mandate } = request.body;
    return this.store.write(() => {
      this.authorizeDevice(device, request);
      const stored = this.store.receipt(request.instance_id, operation_id);
      check(rules.inspectRetry(stored, request, device));
      if (stored) return this.answer(request, { receipt: stored, replayed: true });
      const receipt = {
        operation_id, operation: request.operation, actor: device, instance_id: request.instance_id,
        parameters_sha256: rules.parametersDigest(request), state: 'pending', recorded_at: iso(this.now()),
        completed_at: null, result: null, failure: null,
      };
      this.store.revokeMandate(mandate, receipt);
      return this.answer(request, { receipt, replayed: false });
    });
  }

  private readReceipt(device: Device, request: Wire): Wire {
    // Any other receipt belongs to the instance and travels sealed.
    ensure(request.body.operation === 'mandate.revoke', 'forbidden');
    this.authorizeDevice(device, request);
    const receipt = this.store.receipt(request.instance_id, request.body.operation_id);
    ensure(receipt, 'not_found');
    return this.answer(request, { receipt });
  }

  // Withdrawal and recovery

  private instanceState({ binding, revokedAt, acknowledgedAt }: Instance, now: number): Wire {
    ensure((revokedAt === null || revokedAt <= now) && (acknowledgedAt === null || acknowledgedAt <= now), 'unavailable');
    return {
      instance_id: binding.instance_id, state: revokedAt === null ? 'active' : 'revoked',
      revoked_at: revokedAt === null ? null : iso(revokedAt),
      acknowledged_at: acknowledgedAt === null ? null : iso(acknowledgedAt),
    };
  }

  revocation(id: string, body: Wire): Wire {
    const includeDeletion = body.include !== undefined;
    if (includeDeletion) ensure(same(body.include, ['account_deletion']), 'validation_failed');
    const challenge = this.takeChallenge(`revocation/${id}`, body.challenge_id);
    const subject = closed(body.subject, ['account_id', 'instance_id', 'space_id', 'applied']);
    const { applied } = subject;
    ensure(typeof applied === 'boolean', 'validation_failed');
    return this.store.write(() => {
      const instance = this.store.instance(id);
      ensure(instance, 'unauthorized');
      const { account_id, instance_id, space_id, instance_signing_public_key } = instance.binding;
      ensure(same(subject, { account_id, instance_id, space_id, applied }), 'unauthorized');
      verifyProof(instance_signing_public_key, proofBytes('instance-revocation-proof', this.origin, challenge, subject), body.signature);
      const now = this.now();
      if (applied) {
        ensure(instance.revokedAt !== null, 'operation_conflict');
        ensure(now >= instance.revokedAt, 'unavailable');
        this.store.acknowledge(id, now);
      }
      return { contract: CONTRACT, challenge_id: challenge.challenge_id, observed_at: iso(now),
        ...(includeDeletion && { account_deleted_at: this.deletionDate(account_id, instance, now) }),
        ...this.instanceState(applied ? this.store.instance(id)! : instance, now) };
    });
  }

  private deletionDate(accountId: string, instance: Instance, now: number): string | null {
    const confirmed = this.store.deletionConfirmedAt(accountId);
    if (confirmed === null) return null;
    ensure(instance.revokedAt !== null && confirmed <= now, 'unavailable');
    return iso(confirmed);
  }

  replacement(id: string, token: string, body: Wire): Wire {
    return this.store.write(() => attest(this.store, this.replacementKey, this.origin,
      this.session(id, token).instance.binding, body, this.now()));
  }

  /** One snapshot, including the session. Rust evaluates the 24-hour delay
   * against observed_at. Reading the original receipt never renews rights. */
  recovery(id: string, token: string, former: unknown): Wire {
    ensure(Array.isArray(former) && former.length <= 32 && former.every(isId) && new Set(former).size === former.length, 'validation_failed');
    return this.store.write(() => {
      const { account_id, instance_id, association_id } = this.session(id, token).instance.binding;
      ensure(!this.store.isWithdrawn(account_id), 'forbidden');
      const receipt = this.store.offer(association_id)?.receipt;
      const now = this.now();
      ensure(receipt && receipt.instance_id === id && Date.parse(receipt.recorded_at) <= now, 'unavailable');
      const states = former.map(previous => {
        const instance = this.store.instance(previous);
        ensure(instance && previous !== id && instance.binding.account_id === account_id, 'not_found');
        return this.instanceState(instance, now);
      });
      return {
        contract: CONTRACT, observed_at: iso(now),
        association: { account_id, instance_id, rights_generation: receipt.result.rights.generation, rights_validated_at: receipt.recorded_at },
        former: states,
      };
    });
  }

  // Service sessions

  private active(id: string): Instance | null {
    const instance = this.store.instance(id);
    return instance && instance.revokedAt === null ? instance : null;
  }

  openSession(id: string, body: Wire): Wire {
    const challenge = this.takeChallenge(id, body.challenge_id);
    const subject = closed(body.subject, ['account_id', 'instance_id', 'space_id', 'producer_generation']);
    const generation = subject.producer_generation;
    ensure(isId(generation), 'validation_failed');
    const instance = this.active(id);
    ensure(instance, 'unauthorized');
    const { account_id, instance_id, space_id, instance_signing_public_key } = instance.binding;
    ensure(same(subject, { account_id, instance_id, space_id, producer_generation: generation }), 'unauthorized');
    verifyProof(instance_signing_public_key, proofBytes('service-session-proof', this.origin, challenge, subject), body.signature);
    const now = this.now();
    const token = newToken();
    this.store.write(() => this.store.openSession(id, generation, tokenHash(token), now, now + SESSION_MS));
    // A poll of the previous generation must notice that its session ended.
    this.waiters.wake(`instance/${id}`);
    return { contract: CONTRACT, account_id, instance_id, producer_generation: generation, session_token: token, issued_at: iso(now), expires_at: iso(now + SESSION_MS) };
  }

  session(id: string, token: string): { instance: Instance; generation: string } {
    const session = this.store.session(tokenHash(token));
    ensure(session && session.instance_id === id && this.now() < session.expires_at, 'unauthorized');
    return { instance: this.active(id)!, generation: session.generation };
  }

  async instanceMessage(id: string, token: string, request: Wire): Promise<Wire> {
    const { binding } = this.session(id, token).instance;
    const { account_id, instance_id } = binding;
    check(rules.validateMessage(request));
    ensure(request.type === 'request', 'validation_failed');
    const authorize = () => {
      this.session(id, token);
      check(rules.authorizeRequest(request, {
        actor: { kind: 'instance', active: true, account_id, instance_id }, binding, rights: null, capabilities: CAPABILITIES,
      }));
    };
    try {
      const validatedAt = request.operation === 'mandate.validate' ? await this.accountProof(binding, request, authorize) : null;
      return this.store.write(() => {
        // Again after the wait: a session, an account or a mandate may have ended.
        authorize();
        return this.answer(request, this.instanceResult(binding, request, validatedAt));
      });
    } catch (error) {
      // A foreign account or instance is not echoed in an answer.
      if (!(error instanceof Refusal) || ['not_found', 'unauthorized'].includes(error.code)) throw error;
      const code = ERROR_CODES.includes(error.code) ? error.code : 'validation_failed';
      return { contract: CONTRACT, type: 'error', request_id: request.request_id, account_id, instance_id, operation: request.operation, code, retryable: code === 'unavailable' };
    }
  }

  /** Date of the proof that the account is active, null without a source. The
   * known revocations come first: nobody is asked about a refused renewal. */
  private async accountProof(binding: Wire, request: Wire, authorize: () => void): Promise<number | null> {
    authorize();
    this.inspectRenewal(binding, request);
    return this.accountStatus ? this.activeAccount(this.accountStatus, binding.account_id) : null;
  }

  private async activeAccount(source: AccountStatusSource, accountId: string): Promise<number> {
    const asked = this.now();
    const { active, observedAt } = await source.observe(accountId);
    ensure(active, 'forbidden');
    // The delay of 24 hours never starts after the question.
    return Math.min(asked, observedAt);
  }

  /** The same proof as with a mandate, for a space that has none to renew. It
   * authorizes no departure by itself: that still takes a valid mandate. */
  async spaceRights(id: string, token: string, body: Wire): Promise<Wire> {
    const asked = closed(body.space_rights, ['space_id', 'rights_generation']);
    const applied = body.applied_through_sequence;
    ensure(isId(asked.space_id) && [asked.rights_generation, applied].every(Number.isSafeInteger), 'validation_failed');
    const inspect = () => {
      const { account_id, instance_id, space_id, association_id } = this.session(id, token).instance.binding;
      ensure(asked.space_id === space_id, 'not_found');
      ensure(this.accountStatus && !this.store.isWithdrawn(account_id), 'forbidden');
      const receipt = this.store.offer(association_id)?.receipt;
      ensure(receipt, 'unavailable');
      ensure(asked.rights_generation === receipt.result.rights.generation, 'stale_rights');
      ensure(applied === this.store.lastSequence(instance_id), 'revocations_pending');
      return { source: this.accountStatus, account_id, instance_id };
    };
    const { source, account_id: accountId } = inspect();
    const validatedAt = await this.activeAccount(source, accountId);
    return this.store.write(() => {
      // Again after the wait, as for a mandate.
      const { account_id, instance_id } = inspect();
      this.store.confirmRevocations(instance_id, applied, this.now());
      return { contract: CONTRACT, space_rights: { account_id, instance_id, ...asked, validated_at: iso(validatedAt), applied_through_sequence: applied } };
    });
  }

  private inspectRenewal(binding: Wire, request: Wire) {
    const { account_id, instance_id, association_id } = binding;
    const { body } = request;
    const accountActive = !this.store.isWithdrawn(account_id);
    const revocationSequence = this.store.lastSequence(instance_id);
    check(rules.inspectMandateValidation(request, {
      authorized: accountActive, revocationSequence, revoked: this.store.isRevoked(instance_id, body.mandate_id),
    }));
    if (!body.space_rights) return;
    const receipt = this.store.offer(association_id)?.receipt;
    ensure(receipt, 'unavailable');
    // The generation is the one of the association. Device rights have their own.
    check(rules.inspectSpaceRightsValidation(request, {
      authority: !!this.accountStatus, accountActive, instanceActive: !!this.active(instance_id), binding,
      rightsGeneration: receipt.result.rights.generation, revocationSequence,
    }));
  }

  private instanceResult(binding: Wire, request: Wire, validatedAt: number | null): Wire {
    const { account_id, instance_id } = binding;
    const { body } = request;
    if (request.operation === 'rights.publish') {
      // Invitations are out of scope, whatever the instance grants.
      ensure(!body.rights.permissions.includes('invitations.manage'), 'forbidden');
      this.store.publishRights(body.rights);
      return { rights: body.rights };
    }
    const sequence = this.store.lastSequence(instance_id);
    const now = this.now();
    if (request.operation === 'mandate.sync') {
      ensure(body.after_sequence <= sequence, 'validation_failed');
      if (body.applied_through_sequence !== undefined) this.store.confirmRevocations(instance_id, body.applied_through_sequence, now);
      const revocations = this.store.revocations(instance_id, body.after_sequence, this.syncPage);
      const through = body.after_sequence + revocations.length;
      return { after_sequence: body.after_sequence, through_sequence: through, complete: through === sequence, revocations };
    }
    ensure(request.operation === 'mandate.validate', 'forbidden');
    this.inspectRenewal(binding, request);
    this.store.confirmRevocations(instance_id, sequence, now);
    const { space_rights: asked, ...mandate } = body;
    const validated = validatedAt ?? now;
    const result = { ...mandate, validated_at: iso(validated), expires_at: iso(validated + LIMITS.mandateMs) };
    if (!asked) return result;
    ensure(validatedAt !== null, 'forbidden');
    return { ...result, space_rights: { account_id, instance_id, ...asked, validated_at: result.validated_at, applied_through_sequence: sequence } };
  }

  // Sealed deliveries, opaque and in memory only

  /** What the service can check, with the rights last published by the instance. */
  private permits(instance: Instance, device: Device, operation: string) {
    const rights = this.store.rights(instance.binding.instance_id, device);
    const { permission } = OPERATIONS[operation];
    return device.account_id === instance.binding.account_id && rights?.state === 'granted'
      && (permission === null || rights.permissions.includes(permission));
  }

  /** Session and rights, now. `unavailable` when the account service cannot tell. */
  private async refusalOf(id: string, { caller, message }: Delivery): Promise<string | null> {
    try { if (!await this.stillActive(caller)) return 'session_revoked'; } catch { return 'unavailable'; }
    const instance = this.active(id);
    if (!instance) return 'not_found';
    return this.permits(instance, caller.device, message.operation) ? null : 'forbidden';
  }

  submit(caller: Caller, message: Wire, signal: AbortSignal): Promise<Outcome> {
    const { device } = caller;
    check(rules.validateMessage(message));
    ensure(message.type === 'sealed' && message.direction === 'request', 'validation_failed');
    const id: string = message.instance_id;
    const instance = this.active(id);
    ensure(instance && message.account_id === device.account_id && instance.binding.account_id === device.account_id, 'not_found');
    ensure(message.session_id === device.session_id && message.device_id === device.device_id, 'forbidden');
    ensure(message.recipient_public_key === instance.binding.instance_encryption_public_key, 'validation_failed');
    ensure(this.permits(instance, device, message.operation), 'forbidden');
    const now = this.now();
    const expires = Math.min(Date.parse(message.expires_at), now + this.deliveryMs);
    ensure(now < expires, 'validation_failed');
    ensure(!this.closing, 'unavailable');
    const queue = this.deliveries.get(id) ?? new Map<string, Delivery>();
    let total = 0;
    for (const { size } of this.deliveries.values()) total += size;
    ensure(queue.size < INSTANCE_DELIVERIES && total < TOTAL_DELIVERIES, 'resource_limit');
    this.deliveries.set(id, queue);
    return new Promise<Outcome>(resolve => {
      const deliveryId = `delivery-${randomUUID()}`;
      const abandoned = () => { if (delivery.generation === null) delivery.settle(refused('instance_offline')); };
      const delivery: Delivery = {
        id: deliveryId, caller, message: structuredClone(message), expires, generation: null, signal,
        settle: outcome => {
          clearTimeout(timer);
          signal.removeEventListener('abort', abandoned);
          queue.delete(deliveryId);
          if (!queue.size && this.deliveries.get(id) === queue) this.deliveries.delete(id);
          resolve(outcome);
        },
      };
      // Once given to the instance, the effect is uncertain.
      const timer = setTimeout(() => delivery.settle(refused(delivery.generation === null ? 'instance_offline' : 'unavailable')), expires - now);
      queue.set(deliveryId, delivery);
      // Nobody waits any more: do not start an effect.
      signal.addEventListener('abort', abandoned);
      if (signal.aborted) abandoned(); else this.waiters.wake(`instance/${id}`);
    }).then(async settled => {
      if (settled.outcome !== 'answered') return settled;
      // A session revoked meanwhile must not receive the answer.
      try { return await this.stillActive(caller) ? settled : refused('session_revoked'); } catch { return refused('unavailable'); }
    });
  }

  async poll(id: string, token: string, signal: AbortSignal): Promise<Wire | null> {
    const deadline = performance.now() + this.pollMs;
    const turn = Symbol();
    this.session(id, token);
    this.polls.set(id, turn);
    this.waiters.wake(`instance/${id}`);
    try {
      for (;;) {
        const { generation } = this.session(id, token);
        // The latest poll is the only one that may still have a reader.
        if (signal.aborted || this.closing || this.polls.get(id) !== turn) return null;
        const delivery = [...this.deliveries.get(id)?.values() ?? []].find(item => item.generation === null && this.now() < item.expires);
        if (delivery) {
          // Given once. A lost answer is an uncertain outcome, never a second try.
          delivery.generation = generation;
          const refusal = await this.refusalOf(id, delivery);
          if (!this.deliveries.get(id)?.has(delivery.id)) continue;
          if (refusal || delivery.signal.aborted) { delivery.settle(refused(refusal ?? 'instance_offline')); continue; }
          try {
            ensure(this.session(id, token).generation === generation && !signal.aborted && this.polls.get(id) === turn, 'unauthorized');
          } catch {
            // It never left: the next poll may take it.
            delivery.generation = null;
            this.waiters.wake(`instance/${id}`);
            continue;
          }
          return { contract: CONTRACT, delivery_id: delivery.id, actor: delivery.caller.device, message: delivery.message };
        }
        const left = deadline - performance.now();
        if (left <= 0) return null;
        await this.waiters.wait(`instance/${id}`, left, signal);
      }
    } finally {
      if (this.polls.get(id) === turn) this.polls.delete(id);
    }
  }

  private delivery(id: string, token: string, deliveryId: string): Delivery {
    const { generation } = this.session(id, token);
    const delivery = this.deliveries.get(id)?.get(deliveryId);
    ensure(delivery && delivery.generation === generation && this.now() < delivery.expires, 'not_found');
    return delivery;
  }

  /** Last check before an effect: session, account, instance and rights. */
  async authorize(id: string, token: string, deliveryId: string): Promise<Wire> {
    const refusal = await this.refusalOf(id, this.delivery(id, token, deliveryId));
    const delivery = this.delivery(id, token, deliveryId);
    // 403 speaks of the device. 401 would speak of the service session.
    ensure(!refusal, refusal === 'unavailable' ? refusal : 'forbidden');
    return { contract: CONTRACT, execute_before: iso(Math.min(this.now() + EXECUTE_MS, delivery.expires)) };
  }

  result(id: string, token: string, deliveryId: string, body: Wire): void {
    const delivery = this.delivery(id, token, deliveryId);
    if (body.outcome === 'refused') {
      closed(body, ['contract', 'outcome', 'code']);
      ensure(ERROR_CODES.includes(body.code), 'validation_failed');
      return delivery.settle(refused(body.code));
    }
    closed(body, ['contract', 'outcome', 'message']);
    ensure(body.outcome === 'answered', 'validation_failed');
    const { message } = body;
    const request = delivery.message;
    check(rules.validateMessage(message));
    const routed = ['request_id', 'account_id', 'session_id', 'device_id', 'instance_id', 'operation'];
    ensure(message.type === 'sealed' && message.direction === 'response' && routed.every(field => message[field] === request[field])
      && message.sender_public_key === request.recipient_public_key && message.recipient_public_key === request.sender_public_key
      && this.now() < Date.parse(message.expires_at), 'validation_failed');
    delivery.settle({ outcome: 'answered', message });
  }
}
