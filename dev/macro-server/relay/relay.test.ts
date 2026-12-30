import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHmac, generateKeyPairSync, randomBytes, randomUUID, sign, timingSafeEqual, type KeyObject } from 'node:crypto';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { associationTranscript, type Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { macroServerContract as rules } from '../../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import { PREFIX, proofBytes, Refusal, TestRelay, type Device, type Proof } from './relay';

const contract = 'macro-server-1';
const HOUR = 60 * 60_000;
const id = (kind: string) => `${kind}-${randomUUID()}`;
const iso = (time: number) => new Date(time).toISOString();
const random = (bytes = 32) => randomBytes(bytes).toString('base64url');

let relay: TestRelay;
/** Added to the real clock, to reach an expiry without waiting. */
let skew = 0;

beforeEach(() => {
  skew = 0;
  relay = new TestRelay({ now: () => Date.now() + skew, pollMs: 300, syncPage: 2 });
});
afterEach(() => relay.stop());

function signingKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey, publicKey: publicKey.export({ format: 'jwk' }).x! };
}

async function send(path: string, body?: unknown, token?: string, signal?: AbortSignal) {
  const response = await fetch(`${relay.origin}${PREFIX}${path}`, {
    method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    tls: { ca: relay.certificate },
  });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : null) as Wire };
}

function refusal(action: () => unknown) {
  try { action(); } catch (error) {
    if (error instanceof Refusal) return error.code;
    throw error;
  }
  return null;
}
const rejection = (promise: Promise<unknown>) => promise.then(() => null, error => (error as Refusal).code);

function prove(key: KeyObject, domain: Proof, challenge: Wire, subject: Wire, origin = relay.origin) {
  return sign(null, proofBytes(domain, origin, challenge, subject), key).toString('base64url');
}

function newOffer(change: (offer: Wire) => void = () => {}, machine = signingKey()) {
  const space = signingKey();
  const now = Date.now() + skew;
  const offer: Wire = {
    association_id: id('association'),
    machine: { machine_id: id('machine'), label: 'Synthetic server', signing_public_key: machine.publicKey, platform: 'ubuntu-24.04', architecture: 'aarch64' },
    space: { space_id: id('space'), usage: 'personal', signing_public_key: space.publicKey, encryption_public_key: random().slice(0, 42) + 'A' },
    issued_at: iso(now), expires_at: iso(now + 10 * 60_000),
  };
  change(offer);
  const subject = { association_id: offer.association_id, offer_sha256: rules.offerDigest(offer), machine_id: offer.machine.machine_id, space_id: offer.space.space_id };
  return { offer, subject, machine, space, secret: random() };
}
type NewOffer = ReturnType<typeof newOffer>;

const offerChallenge = async () => (await send('/offers/challenges', { contract })).body;
const registration = ({ offer, subject, machine, space }: NewOffer, challenge: Wire, change: Wire = {}) => ({
  contract, challenge_id: challenge.challenge_id, offer, offer_sha256: subject.offer_sha256,
  machine_signature: prove(machine.privateKey, 'machine-offer-proof', challenge, subject),
  space_signature: prove(space.privateKey, 'space-offer-proof', challenge, subject), ...change,
});

function confirmation(device: Device, { subject, secret }: NewOffer, change: Wire = {}) {
  const request: Wire = {
    contract, type: 'request', request_id: id('request'), account_id: device.account_id, operation: 'association.confirm',
    body: {
      operation_id: id('operation'), association_id: subject.association_id, offer_sha256: subject.offer_sha256,
      device_encryption_public_key: random().slice(0, 42) + 'A', confirmation_hmac: '', ...change,
    },
  };
  request.body.confirmation_hmac = createHmac('sha256', secret).update(associationTranscript(request)).digest('hex');
  return request;
}
/** Check made by the space, which alone knows the secret with the device. */
const spaceProof = (secret: string) => (request: Wire) => timingSafeEqual(
  Buffer.from(request.body.confirmation_hmac, 'hex'), createHmac('sha256', secret).update(associationTranscript(request)).digest());

async function associate(account = id('account'), created = newOffer()) {
  expect((await send('/offers', registration(created, await offerChallenge()))).status).toBe(200);
  const device = relay.openDevice(account);
  const request = confirmation(device, created);
  const { receipt } = (await relay.confirm(device.session_id, request, spaceProof(created.secret))).result;
  const { binding, rights } = receipt.result as Wire;
  return { ...created, device, request, receipt, binding, rights, deviceKey: request.body.device_encryption_public_key as string, path: `/instances/${binding.instance_id}` };
}
type Associated = Awaited<ReturnType<typeof associate>>;

const sessionSubject = ({ binding }: Associated, generation: string) => ({
  account_id: binding.account_id, instance_id: binding.instance_id, space_id: binding.space_id, producer_generation: generation,
});
const sessionChallenge = async ({ path }: Associated) => (await send(`${path}/sessions/challenges`, { contract })).body;
const sessionProof = (challenge: Wire, subject: Wire, key: KeyObject, domain: Proof = 'service-session-proof', origin?: string) => ({
  contract, challenge_id: challenge.challenge_id, subject, signature: prove(key, domain, challenge, subject, origin),
});
async function open(target: Associated, generation = id('generation')) {
  const reply = await send(`${target.path}/sessions`, sessionProof(await sessionChallenge(target), sessionSubject(target, generation), target.space.privateKey));
  expect(reply.status).toBe(200);
  return reply.body.session_token as string;
}

function envelope({ binding, device, deviceKey }: Associated, change: Wire = {}): Wire {
  return {
    contract, type: 'sealed', direction: 'request', request_id: id('request'), ...device,
    instance_id: binding.instance_id, operation: 'publication.confirm', expires_at: iso(Date.now() + skew + 60_000),
    suite: 'hpke-auth-x25519-hkdf-sha256-chacha20poly1305', sender_public_key: deviceKey,
    recipient_public_key: binding.instance_encryption_public_key, encapsulated_key: random().slice(0, 42) + 'A',
    // Random bytes: the relay must work without understanding them.
    ciphertext: randomBytes(96).toString('base64'), ...change,
  };
}
const sealedAnswer = (request: Wire, change: Wire = {}): Wire => ({
  ...request, direction: 'response', sender_public_key: request.recipient_public_key, recipient_public_key: request.sender_public_key,
  ciphertext: randomBytes(96).toString('base64'), ...change,
});
const poll = (target: Associated, token: string) => send(`${target.path}/deliveries/poll`, { contract }, token);
const connectRequest = ({ binding }: Associated, operation: string, body: Wire, change: Wire = {}): Wire => ({
  contract, type: 'request', request_id: id('request'), account_id: binding.account_id, instance_id: binding.instance_id, operation, body, ...change,
});
/** Send a message of the instance and check its answer like the producer. */
async function message(target: Associated, token: string, operation: string, body: Wire) {
  const request = connectRequest(target, operation, body);
  const reply = await send(`${target.path}/messages`, request, token);
  expect(reply.status).toBe(200);
  expect(rules.validateExchange(request, reply.body)).toEqual({ valid: true, code: null });
  return reply.body;
}
const publish = (target: Associated, token: string, change: Wire) => message(target, token, 'rights.publish', { rights: { ...target.rights, ...change } });

test('only the loopback answers, only over TLS and with this certificate', async () => {
  const port = Number(new URL(relay.origin).port);
  const supported = await send('');
  expect(supported).toEqual({ status: 200, body: { contracts: [contract] } });
  await expect(fetch(`${relay.origin}${PREFIX}`)).rejects.toThrow();
  const clear = await fetch(`http://127.0.0.1:${port}${PREFIX}`).then(response => response.ok, () => false);
  expect(clear).toBe(false);
  const reachable = (host: string) => new Promise<boolean>(resolve => {
    const socket = connect({ host, port });
    const end = (value: boolean) => { socket.destroy(); resolve(value); };
    socket.once('connect', () => end(true)).once('error', () => end(false)).setTimeout(500, () => end(false));
  });
  const addresses = Object.values(networkInterfaces()).flat().filter(item => item && !item.internal && item.family === 'IPv4');
  for (const item of addresses) expect(await reachable(item!.address)).toBe(false);
});

test('unknown routes, contracts and shapes are refused', async () => {
  for (const path of ['/', '/offers/', '/instances/short/sessions', '/instances/instance%2f01/sessions', '/offers/challenges?x=1']) {
    expect((await send(path, { contract })).status).toBe(404);
  }
  expect((await send('/offers/challenges')).status).toBe(404);
  expect((await send('/offers/challenges', { contract: 'macro-server-2' })).body.code).toBe('unsupported_version');
  expect((await send('/offers/challenges', { contract, text: 'sign me' })).status).toBe(400);
  expect((await send('/offers/challenges', `{"contract":"${contract}","contract":"${contract}"}`)).status).toBe(400);
  expect((await send('/offers/challenges', ' '.repeat(270_337))).status).toBe(413);
});

test('an offer needs both proofs, on a fresh challenge and for this relay', async () => {
  const created = newOffer();
  const { machine, space, subject } = created;
  const attempt = async (change: (challenge: Wire) => Wire) => {
    const challenge = await offerChallenge();
    return (await send('/offers', registration(created, challenge, change(challenge)))).status;
  };
  // Swapped keys, swapped domains, another relay, another subject, malformed.
  expect(await attempt(c => ({ machine_signature: prove(space.privateKey, 'machine-offer-proof', c, subject) }))).toBe(401);
  expect(await attempt(c => ({ space_signature: prove(space.privateKey, 'machine-offer-proof', c, subject) }))).toBe(401);
  expect(await attempt(c => ({ machine_signature: prove(machine.privateKey, 'machine-offer-proof', c, subject, 'https://relay.example') }))).toBe(401);
  expect(await attempt(c => ({ space_signature: prove(space.privateKey, 'space-offer-proof', c, { ...subject, space_id: id('space') }) }))).toBe(401);
  expect(await attempt(() => ({ space_signature: 'short' }))).toBe(401);
  expect(await attempt(() => ({ offer_sha256: '0'.repeat(64) }))).toBe(400);

  const challenge = await offerChallenge();
  const body = registration(created, challenge);
  expect((await send('/offers', body)).body).toEqual({ contract, association_id: subject.association_id, offer_sha256: subject.offer_sha256, offer_token: expect.any(String) });
  expect((await send('/offers', body)).status).toBe(401);
  const late = await offerChallenge();
  skew = 2 * 60_000;
  expect((await send('/offers', registration(created, late))).status).toBe(401);

  const changed = newOffer(offer => { offer.association_id = subject.association_id; });
  expect((await send('/offers', registration(changed, await offerChallenge()))).status).toBe(409);
  const long = newOffer(offer => { offer.expires_at = iso(Date.parse(offer.issued_at) + 15 * 60_000 + 1); });
  expect((await send('/offers', registration(long, await offerChallenge()))).body.code).toBe('offer_lifetime');
});

test('an offer creates one instance, after the proof of the link', async () => {
  const created = newOffer();
  await send('/offers', registration(created, await offerChallenge()));
  const device = relay.openDevice(id('account'));
  const read = { contract, type: 'request', request_id: id('request'), account_id: device.account_id, operation: 'association.read', body: { association_id: created.subject.association_id } };
  expect(relay.request(device.session_id, read).result.offer).toEqual(created.offer);

  const request = confirmation(device, created);
  expect(await rejection(relay.confirm(device.session_id, request, spaceProof(random())))).toBe('integrity_failed');
  // Two simultaneous attempts find the same instance.
  const [first, second] = await Promise.all([1, 2].map(() => relay.confirm(device.session_id, request, spaceProof(created.secret))));
  expect(second.result.receipt).toEqual(first.result.receipt);
  expect([first.result.replayed, second.result.replayed].sort()).toEqual([false, true]);
  const { binding } = first.result.receipt.result;
  expect(rules.validateAssociation({ offer: created.offer, request, binding, now: Date.now() })).toEqual({ valid: true, code: null });

  skew = HOUR;
  const retry = { ...request, request_id: id('request') };
  expect((await relay.confirm(device.session_id, retry, () => false)).result).toEqual({ receipt: first.result.receipt, replayed: true });
  const other = relay.openDevice(id('account'));
  expect(await rejection(relay.confirm(other.session_id, confirmation(other, created), () => true))).toBe('association_used');
  expect(await rejection(relay.confirm(other.session_id, request, () => true))).toBe('not_found');
});

test('a session needs the key of the instance and serves it alone', async () => {
  const alice = await associate();
  const bruno = await associate();
  const generation = id('generation');
  const subject = sessionSubject(alice, generation);
  const attempt = async (build: (challenge: Wire) => Wire, from = alice) =>
    (await send(`${alice.path}/sessions`, build(await sessionChallenge(from)))).status;
  expect(await attempt(c => sessionProof(c, subject, bruno.space.privateKey))).toBe(401);
  expect(await attempt(c => sessionProof(c, subject, alice.machine.privateKey))).toBe(401);
  expect(await attempt(c => sessionProof(c, subject, alice.space.privateKey, 'space-offer-proof'))).toBe(401);
  expect(await attempt(c => sessionProof(c, subject, alice.space.privateKey, 'service-session-proof', 'https://relay.example'))).toBe(401);
  expect(await attempt(c => sessionProof(c, { ...subject, space_id: bruno.binding.space_id }, alice.space.privateKey))).toBe(401);
  expect(await attempt(c => sessionProof({ ...c, nonce: random() }, subject, alice.space.privateKey))).toBe(401);
  // A challenge of another instance.
  expect(await attempt(c => sessionProof(c, subject, alice.space.privateKey), bruno)).toBe(401);
  // An unknown instance gets a challenge, then the same refusal.
  const unknown = { ...alice, binding: { ...alice.binding, instance_id: id('instance') } };
  unknown.path = `/instances/${unknown.binding.instance_id}`;
  const challenge = await sessionChallenge(unknown);
  expect((await send(`${unknown.path}/sessions`, sessionProof(challenge, sessionSubject(unknown, generation), alice.space.privateKey))).status).toBe(401);

  const valid = sessionProof(await sessionChallenge(alice), subject, alice.space.privateKey);
  const { status, body } = await send(`${alice.path}/sessions`, valid);
  expect(status).toBe(200);
  expect(Object.keys(body).sort()).toEqual(['account_id', 'contract', 'expires_at', 'instance_id', 'issued_at', 'producer_generation', 'session_token']);
  expect(Buffer.from(body.session_token, 'base64url').length).toBe(32);
  expect(Date.parse(body.expires_at) - Date.parse(body.issued_at)).toBe(HOUR);
  expect((await send(`${alice.path}/sessions`, valid)).status).toBe(401);
  expect((await poll(alice, body.session_token)).status).toBe(204);
  expect((await poll(bruno, body.session_token)).status).toBe(401);
  expect((await send(`${alice.path}/deliveries/poll`, { contract })).status).toBe(401);
  skew = HOUR;
  expect((await poll(alice, body.session_token)).status).toBe(401);
});

test('a new generation closes the previous session, a renewal does not', async () => {
  const target = await associate();
  const generation = id('generation');
  const first = await open(target, generation);
  const renewed = await open(target, generation);
  const waiting = poll(target, first);
  await Bun.sleep(50);
  const next = await open(target);
  expect((await waiting).status).toBe(401);
  expect((await poll(target, renewed)).status).toBe(401);
  expect((await poll(target, next)).status).toBe(204);
});

test('a delivery stays opaque and gets one answer', async () => {
  const target = await associate();
  const generation = id('generation');
  const token = await open(target, generation);
  const waiting = poll(target, token);
  await Bun.sleep(50);
  const request = envelope(target);
  const outcome = relay.submit(target.device.session_id, request);
  const { body } = await waiting;
  expect(body).toEqual({ contract, delivery_id: expect.any(String), actor: target.device, message: request });
  expect((await poll(target, token)).status).toBe(204);

  const path = `${target.path}/deliveries/${body.delivery_id}`;
  const before = Date.now();
  // A renewed session continues the delivery.
  const renewed = await open(target, generation);
  const authorization = await send(`${path}/authorize`, { contract }, renewed);
  const left = Date.parse(authorization.body.execute_before) - before;
  expect(left > 0 && left <= 6_000).toBe(true);
  for (const change of [{ request_id: id('request') }, { sender_public_key: random().slice(0, 42) + 'A' }, { direction: 'request' }, { operation: 'rights.read' }]) {
    expect((await send(`${path}/result`, { contract, outcome: 'answered', message: sealedAnswer(request, change) }, token)).status).toBe(400);
  }
  const answer = sealedAnswer(request);
  expect(await send(`${path}/result`, { contract, outcome: 'answered', message: answer }, token)).toEqual({ status: 204, body: null as never });
  expect(await outcome).toEqual({ outcome: 'answered', message: answer });
  expect((await send(`${path}/result`, { contract, outcome: 'answered', message: answer }, token)).status).toBe(404);
  expect((await send(`${path}/authorize`, { contract }, token)).status).toBe(404);
});

test('a lost manual launch reply leaves only a receipt lookup after reconnection', async () => {
  const target = await associate();
  const generation = id('generation');
  const first = await open(target, generation);
  const launch = envelope(target, { operation: 'run.launch' });
  const result = relay.submit(target.device.session_id, launch);
  const { body } = await poll(target, first);
  expect(body.message).toEqual(launch);
  const path = target.path + '/deliveries/' + body.delivery_id;
  expect((await send(path + '/authorize', { contract }, first)).status).toBe(200);
  expect((await send(path + '/result', { contract, outcome: 'answered', message: sealedAnswer(launch) }, first)).status).toBe(204);
  await result; // The device discards the reply before recording it.
  const second = await open(target, generation);
  const read = envelope(target, { operation: 'operation.read' });
  const lookup = relay.submit(target.device.session_id, read);
  const next = await poll(target, second);
  expect(next.body.message).toEqual(read);
  const answer = sealedAnswer(read);
  expect((await send(target.path + '/deliveries/' + next.body.delivery_id + '/result',
    { contract, outcome: 'answered', message: answer }, second)).status).toBe(204);
  expect(await lookup).toEqual({ outcome: 'answered', message: answer });
  expect((await poll(target, second)).status).toBe(204);
});

test('a refused delivery is reported as unauthenticated, with a known code', async () => {
  const target = await associate();
  const token = await open(target);
  const outcome = relay.submit(target.device.session_id, envelope(target));
  const { delivery_id } = (await poll(target, token)).body;
  const path = `${target.path}/deliveries/${delivery_id}/result`;
  expect((await send(path, { contract, outcome: 'refused', code: 'private diagnostic' }, token)).status).toBe(400);
  expect((await send(path, { contract, outcome: 'refused', code: 'integrity_failed' }, token)).status).toBe(204);
  expect(await outcome).toEqual({ outcome: 'refused', code: 'integrity_failed', source: 'instance' });
});

test('a delivery never crosses an account, a device or a generation', async () => {
  const alice = await associate();
  const bruno = await associate();
  const { session_id } = alice.device;
  const code = (message: Wire, session = session_id) => refusal(() => void relay.submit(session, message));
  expect(code(envelope(bruno), session_id)).toBe('not_found');
  expect(code(envelope(alice, { instance_id: bruno.binding.instance_id }))).toBe('not_found');
  expect(code(envelope(alice, { device_id: id('device') }))).toBe('forbidden');
  const second = relay.openDevice(alice.device.account_id);
  expect(code(envelope(alice, second), second.session_id)).toBe('forbidden');
  expect(code(envelope(alice, { expires_at: iso(Date.now()) }))).toBe('validation_failed');
  expect(code(envelope(alice, { operation: 'mandate.revoke' }))).toBe('sealed_operation');

  const outcome = relay.submit(session_id, envelope(alice, { expires_at: iso(Date.now() + 2_000) }));
  const { delivery_id } = (await poll(alice, await open(alice))).body;
  const other = await open(bruno);
  expect((await send(`${bruno.path}/deliveries/${delivery_id}/authorize`, { contract }, other)).status).toBe(404);
  const restarted = await open(alice);
  expect((await send(`${alice.path}/deliveries/${delivery_id}/authorize`, { contract }, restarted)).status).toBe(404);
  // The previous process may have acted: the outcome is uncertain, not offline.
  expect(await outcome).toEqual({ outcome: 'refused', code: 'unavailable', source: 'relay' });
  const offline = relay.submit(session_id, envelope(alice, { expires_at: iso(Date.now() + 100) }));
  expect(await offline).toEqual({ outcome: 'refused', code: 'instance_offline', source: 'relay' });
});

test('an abandoned poll does not swallow the next delivery', async () => {
  const target = await associate();
  const token = await open(target);
  const controller = new AbortController();
  const abandoned = send(`${target.path}/deliveries/poll`, { contract }, token, controller.signal).catch(() => 'aborted');
  await Bun.sleep(50);
  controller.abort();
  expect(await abandoned).toBe('aborted');
  await Bun.sleep(50);
  const outcome = relay.submit(target.device.session_id, envelope(target));
  const { status, body } = await poll(target, token);
  expect(status).toBe(200);
  await send(`${target.path}/deliveries/${body.delivery_id}/result`, { contract, outcome: 'refused', code: 'forbidden' }, token);
  await outcome;
});

test('published rights are applied up to the last authorization', async () => {
  const target = await associate();
  const token = await open(target);
  const { session_id } = target.device;
  const outcome = relay.submit(session_id, envelope(target));
  const { delivery_id } = (await poll(target, token)).body;
  const queued = relay.submit(session_id, envelope(target));

  const reduced = { generation: 2, permissions: ['server.read'] };
  expect((await publish(target, token, reduced)).type).toBe('response');
  expect((await publish(target, token, reduced)).type).toBe('response');
  expect((await publish(target, token, {})).code).toBe('stale_rights');
  expect((await publish(target, token, { ...reduced, permissions: ['runs.read'] })).code).toBe('stale_rights');

  expect((await send(`${target.path}/deliveries/${delivery_id}/authorize`, { contract }, token)).status).toBe(403);
  expect((await poll(target, token)).status).toBe(204);
  expect(await queued).toEqual({ outcome: 'refused', code: 'forbidden', source: 'relay' });
  expect(refusal(() => void relay.submit(session_id, envelope(target)))).toBe('forbidden');
  const read = relay.submit(session_id, envelope(target, { operation: 'capabilities.read' }));

  await publish(target, token, { generation: 3, state: 'revoked', permissions: [] });
  expect((await poll(target, token)).status).toBe(204);
  expect((await read).outcome).toBe('refused');
  await send(`${target.path}/deliveries/${delivery_id}/result`, { contract, outcome: 'refused', code: 'forbidden' }, token);
  await outcome;
});

test('inventory delivery requires server.read even when the device can read runs', async () => {
  const target = await associate();
  const token = await open(target);
  const { session_id } = target.device;
  const inventory = () => relay.submit(session_id, envelope(target, { operation: 'inventory.read' }));
  expect((await publish(target, token, { generation: 2, permissions: ['server.read'] })).type).toBe('response');
  // The encrypted response can contain just the server identity and rights.
  const allowed = inventory();
  const { message, delivery_id } = (await poll(target, token)).body;
  expect(message.operation).toBe('inventory.read');
  const reply = sealedAnswer(message);
  expect((await send(target.path + '/deliveries/' + delivery_id + '/result',
    { contract, outcome: 'answered', message: reply }, token)).status).toBe(204);
  expect(await allowed).toEqual({ outcome: 'answered', message: reply });

  const waiting = inventory();
  expect((await publish(target, token, { generation: 3, permissions: ['runs.read'] })).type).toBe('response');
  expect((await poll(target, token)).status).toBe(204);
  expect(await waiting).toEqual({ outcome: 'refused', code: 'forbidden', source: 'relay' });
  expect(refusal(() => void inventory())).toBe('forbidden');
});

test('a closed device session stops its deliveries', async () => {
  const target = await associate();
  const token = await open(target);
  const { session_id } = target.device;
  const given = relay.submit(session_id, envelope(target));
  const { delivery_id, message: request } = (await poll(target, token)).body;
  const queued = relay.submit(session_id, envelope(target));
  relay.closeDevice(session_id);
  const revoked = { outcome: 'refused', code: 'session_revoked', source: 'relay' } as const;
  expect(await queued).toEqual(revoked);
  expect(refusal(() => void relay.submit(session_id, envelope(target)))).toBe('unauthorized');
  expect((await send(`${target.path}/deliveries/${delivery_id}/authorize`, { contract }, token)).status).toBe(403);
  // The instance can still answer, but nobody receives it.
  expect((await send(`${target.path}/deliveries/${delivery_id}/result`, { contract, outcome: 'answered', message: sealedAnswer(request) }, token)).status).toBe(204);
  expect(await given).toEqual(revoked);
});

test('revocations are ordered, paged and confirmed by the instance', async () => {
  const target = await associate();
  const token = await open(target);
  const { session_id } = target.device;
  const revoke = (mandate: string, change: Wire = {}) => connectRequest(target, 'mandate.revoke',
    { operation_id: id('operation'), mandate_id: mandate, mandate_revision: 1, deployment_id: 'deployment-01' }, { rights_generation: 1, ...change });
  const mandate = { mandate_id: 'mandate-kept', mandate_revision: 1, deployment_id: 'deployment-01', deployment_revision: 1, plan_sha256: '0'.repeat(64) };
  const validate = (applied: number, change: Wire = {}) => message(target, token, 'mandate.validate', { ...mandate, applied_through_sequence: applied, ...change });

  const valid = (await validate(0)).result;
  expect(Date.parse(valid.expires_at) - Date.parse(valid.validated_at)).toBe(24 * HOUR);

  const requests = ['mandate-0001', 'mandate-0002', 'mandate-0003'].map(name => revoke(name));
  for (const request of requests) {
    const { result } = relay.request(session_id, request);
    expect(result).toMatchObject({ replayed: false, receipt: { state: 'pending' } });
  }
  const [first] = requests;
  expect(relay.request(session_id, { ...first, request_id: id('request') }).result.replayed).toBe(true);
  expect(refusal(() => relay.request(session_id, { ...first, body: { ...first.body, mandate_id: 'mandate-0009' } }))).toBe('operation_conflict');
  expect(refusal(() => relay.request(session_id, revoke('mandate-0004', { rights_generation: 2 })))).toBe('stale_rights');

  expect((await validate(0)).code).toBe('revocations_pending');
  const page = (await message(target, token, 'mandate.sync', { after_sequence: 0 })).result;
  expect(page).toMatchObject({ through_sequence: 2, complete: false });
  const last = (await message(target, token, 'mandate.sync', { after_sequence: 2 })).result;
  expect(last).toMatchObject({ through_sequence: 3, complete: true, revocations: [{ sequence: 3, mandate_id: 'mandate-0003' }] });
  expect((await message(target, token, 'mandate.sync', { after_sequence: 4 })).code).toBe('validation_failed');

  const receipt = () => relay.request(session_id, connectRequest(target, 'operation.read', { operation_id: first.body.operation_id, operation: 'mandate.revoke' }, { rights_generation: 1 })).result.receipt;
  expect(receipt().state).toBe('pending');
  const ack = { after_sequence: 2, applied_through_sequence: 2 };
  expect((await message(target, token, 'mandate.sync', ack)).result.through_sequence).toBe(3);
  const applied = receipt();
  expect(applied.state).toBe('applied');
  await message(target, token, 'mandate.sync', ack);
  expect(receipt()).toEqual(applied);
  expect(relay.request(session_id, requests[2]).result.receipt.state).toBe('pending');
  expect((await validate(3)).type).toBe('response');
  expect(receipt()).toMatchObject({ state: 'applied', result: { mandate_id: 'mandate-0001', revocation_sequence: 1 } });
  expect((await validate(3, { mandate_id: 'mandate-0001' })).code).toBe('mandate_revoked');
});

test('the rights of a space are only dated by a relay with this authority, on request', async () => {
  const mandate = { mandate_id: 'mandate-0001', mandate_revision: 1, deployment_id: 'deployment-01', deployment_revision: 1, plan_sha256: '0'.repeat(64), applied_through_sequence: 0 };
  const ask = ({ binding }: Associated, change: Wire = {}) => ({ ...mandate, space_rights: { space_id: binding.space_id, rights_generation: 1, ...change } });

  // Off by default: not announced, refused on request, and the mandate alone still works.
  const plain = await associate();
  const plainToken = await open(plain);
  expect((await message(plain, plainToken, 'mandate.validate', ask(plain))).code).toBe('forbidden');
  expect((await message(plain, plainToken, 'mandate.validate', mandate)).result.space_rights).toBeUndefined();

  await relay.stop();
  relay = new TestRelay({ now: () => Date.now() + skew, pollMs: 300, spaceRights: true });
  expect((await send('')).body).toEqual({ contracts: [contract], extensions: ['macro-server-space-rights-1'] });
  const target = await associate();
  const other = await associate();
  const { account_id, instance_id, space_id } = target.binding;
  let token = await open(target);
  const validate = (body: Wire) => message(target, token, 'mandate.validate', body);
  const space = {
    relay_origin: relay.origin, account_id, instance_id, space_id, rights_generation: 1,
    rights_validated_at_ms: Date.parse(target.receipt.recorded_at),
  };

  // After 24 hours, neither a session, nor a synchronization, nor a mandate dates the rights.
  skew = 24 * HOUR;
  token = await open(target);
  expect((await message(target, token, 'mandate.sync', { after_sequence: 0 })).result.space_rights).toBeUndefined();
  expect((await validate(mandate)).result.space_rights).toBeUndefined();
  expect((await recovery(target, token)).body.association.rights_validated_at).toBe(target.receipt.recorded_at);

  const admit = async (body: Wire) => {
    const request = connectRequest(target, 'mandate.validate', body);
    const requestStartedAt = Date.now() + skew;
    const response = (await send(`${target.path}/messages`, request, token)).body;
    const now = Date.now() + skew;
    const admitted = rules.admitSpaceRightsValidation(space, request, response, {
      relayOrigin: relay.origin, requestStartedAt, now, lastObservedAt: requestStartedAt, appliedThroughSequence: body.applied_through_sequence,
    });
    return { admitted, response, requestStartedAt };
  };
  expect((await admit(mandate)).admitted.code).toBe('space_rights_missing');
  const { admitted, response, requestStartedAt } = await admit(ask(target));
  expect(admitted).toEqual({ valid: true, code: null, rights_validated_at_ms: requestStartedAt });
  expect(response.result.space_rights).toEqual({
    account_id, instance_id, space_id, rights_generation: 1, validated_at: response.result.validated_at, applied_through_sequence: 0,
  });

  // A foreign space is not echoed.
  expect((await send(`${target.path}/messages`, connectRequest(target, 'mandate.validate', ask(other)), token)).status).toBe(404);
  expect((await send(`${target.path}/messages`, connectRequest(other, 'mandate.validate', ask(other)), token)).status).toBe(404);

  // Device rights have their own generation. They neither give nor remove this authorization.
  await publish(target, token, { generation: 2, permissions: ['server.read'] });
  expect((await validate(ask(target, { rights_generation: 2 }))).code).toBe('stale_rights');
  await publish(target, token, { generation: 3, state: 'revoked', permissions: [] });
  relay.closeDevice(target.device.session_id);
  expect((await validate(ask(target))).type).toBe('response');

  // The applied sequence must be the last one.
  relay.request(other.device.session_id, connectRequest(other, 'mandate.revoke',
    { operation_id: id('operation'), mandate_id: 'mandate-0009', mandate_revision: 1, deployment_id: 'deployment-01' }, { rights_generation: 1 }));
  const otherToken = await open(other);
  const otherValidate = (applied: number) => message(other, otherToken, 'mandate.validate', { ...ask(other), applied_through_sequence: applied });
  expect((await otherValidate(0)).code).toBe('revocations_pending');
  expect((await otherValidate(1)).result.space_rights.applied_through_sequence).toBe(1);

  // A withdrawn account keeps its service session, which renews nothing any more.
  relay.withdrawAccount(account_id);
  expect((await admit(ask(target))).admitted.valid).toBe(false);
  expect((await validate(ask(target))).code).toBe('forbidden');
  expect((await validate(mandate)).code).toBe('forbidden');
  expect((await message(target, token, 'mandate.sync', { after_sequence: 0 })).type).toBe('response');
  expect((await otherValidate(1)).type).toBe('response');

  // A withdrawn account loses its device commands, even one already queued.
  const queued = relay.submit(other.device.session_id, envelope(other));
  relay.withdrawAccount(other.binding.account_id);
  expect((await poll(other, otherToken)).status).toBe(204);
  expect(await queued).toEqual({ outcome: 'refused', code: 'forbidden', source: 'relay' });
  expect(refusal(() => void relay.submit(other.device.session_id, envelope(other)))).toBe('unauthorized');
  // A revoked instance has no session left to ask with.
  relay.revokeInstance(instance_id);
  expect((await send(`${target.path}/messages`, connectRequest(target, 'mandate.validate', ask(target)), token)).status).toBe(401);
});

test('an instance only sends its own messages', async () => {
  const alice = await associate();
  const bruno = await associate();
  const token = await open(alice);
  const post = (request: Wire) => send(`${alice.path}/messages`, request, token);
  expect((await post(connectRequest(bruno, 'mandate.sync', { after_sequence: 0 }))).status).toBe(404);
  expect((await post(connectRequest(alice, 'rights.publish', { rights: bruno.rights }))).status).toBe(400);
  const revoke = connectRequest(alice, 'mandate.revoke', { operation_id: id('operation'), mandate_id: 'mandate-0001', mandate_revision: 1, deployment_id: 'deployment-01' }, { rights_generation: 1 });
  const { body } = await post(revoke);
  expect(body).toMatchObject({ type: 'error', code: 'forbidden' });
  expect(rules.validateExchange(revoke, body)).toEqual({ valid: true, code: null });
});

test('a revoked instance loses its session, its deliveries and its key', async () => {
  const target = await associate();
  const token = await open(target);
  const waiting = poll(target, token);
  await Bun.sleep(50);
  const { instance_id } = target.binding;
  relay.revokeInstance(instance_id);
  expect((await waiting).status).toBe(401);
  const challenge = await sessionChallenge(target);
  const proof = sessionProof(challenge, sessionSubject(target, id('generation')), target.space.privateKey);
  expect((await send(`${target.path}/sessions`, proof)).status).toBe(401);
  expect(refusal(() => void relay.submit(target.device.session_id, envelope(target)))).toBe('not_found');
});

test('the signed offer has its own temporary channel and a lost decision returns the same receipt', async () => {
  const created = newOffer();
  const { offer_token: token } = (await send('/offers', registration(created, await offerChallenge()))).body;
  const device = relay.openDevice(id('account'));
  const request = confirmation(device, created);
  const path = '/offers/' + created.subject.association_id;
  const pending = relay.confirmThroughSpace(device.session_id, request);
  expect((await send(path + '/poll', { contract }, random())).status).toBe(401);
  const delivery = (await send(path + '/poll', { contract }, token)).body;
  expect(delivery.message).toEqual(request);
  const decision = { contract, delivery_id: delivery.delivery_id, accepted: true };
  expect((await send(path + '/decision', { ...decision, delivery_id: id('other') }, token)).status).toBe(404);
  const answer = await send(path + '/decision', decision, token);
  expect(answer.body).toEqual(await pending);
  expect((await send(path + '/poll', { contract }, token)).body).toEqual(delivery);
  expect((await send(path + '/decision', decision, token)).body).toEqual(answer.body);
  skew += HOUR;
  expect((await send(path + '/poll', { contract }, token)).status).toBe(401);
});

/** Association of the same space on the same machine, with new keys. */
const reassociate = ({ offer, machine, binding }: Associated) => associate(binding.account_id, newOffer(next => {
  next.machine = offer.machine;
  next.space.space_id = offer.space.space_id;
}, machine));

const stateChallenge = async (machineId: string) => (await send(`/machines/${machineId}/state/challenges`, { contract })).body;
const stateProof = (challenge: Wire, subject: Wire, key: KeyObject, domain: Proof = 'machine-state-proof', origin?: string) => ({
  contract, challenge_id: challenge.challenge_id, subject, signature: prove(key, domain, challenge, subject, origin),
});
/** Ask like the verifier of the host: one challenge for one question. */
async function ask({ binding, machine }: Associated, kind: string, claim: Wire = {}) {
  const subject: Wire = { kind, machine_id: binding.machine_id, ...claim };
  const challenge = await stateChallenge(binding.machine_id);
  const reply = await send(`/machines/${binding.machine_id}/state`, stateProof(challenge, subject, machine.privateKey));
  if (reply.status === 200) {
    expect(reply.body).toEqual({
      contract, challenge_id: challenge.challenge_id, subject, observed_at: expect.any(String), result: expect.any(Object),
    });
  }
  return reply;
}
const replacement = (former: Associated, next: Associated, change: Wire = {}) => ask(former, 'instance.replacement', {
  space_id: former.binding.space_id, account_id: former.binding.account_id,
  revoked_instance_id: former.binding.instance_id, instance_id: next.binding.instance_id, ...change,
});
async function revocation({ binding, path, space }: Associated, applied: boolean, key = space.privateKey, change: Wire = {}) {
  const challenge = (await send(`${path}/revocation/challenges`, { contract })).body;
  const subject = { account_id: binding.account_id, instance_id: binding.instance_id, space_id: binding.space_id, applied, ...change };
  return send(`${path}/revocation`, stateProof(challenge, subject, key, 'instance-revocation-proof'));
}
const recovery = (target: Associated, token: string, ...former: unknown[]) =>
  send(`${target.path}/recovery`, { contract, former_instance_ids: former }, token);

test('a machine proves its key on a fresh challenge for each question', async () => {
  const alice = await associate();
  const bruno = await associate();
  const machineId = alice.binding.machine_id;
  const subject = { kind: 'guest.authorization', machine_id: machineId };
  const attempt = async (build: (challenge: Wire) => Wire, from = machineId) =>
    (await send(`/machines/${machineId}/state`, build(await stateChallenge(from)))).status;
  const key = alice.machine.privateKey;
  expect(await attempt(c => stateProof(c, subject, bruno.machine.privateKey))).toBe(401);
  expect(await attempt(c => stateProof(c, subject, alice.space.privateKey))).toBe(401);
  expect(await attempt(c => stateProof(c, subject, key, 'machine-offer-proof'))).toBe(401);
  expect(await attempt(c => stateProof(c, subject, key, 'machine-state-proof', 'https://relay.example'))).toBe(401);
  expect(await attempt(c => stateProof(c, { ...subject, machine_id: bruno.binding.machine_id }, key))).toBe(401);
  expect(await attempt(c => ({ ...stateProof(c, subject, key), subject: { ...subject, kind: 'instance.replacement' } }))).toBe(400);
  expect(await attempt(c => stateProof(c, { ...subject, note: 'sign me' }, key))).toBe(400);
  expect(await attempt(c => stateProof(c, { ...subject, kind: 'constructor' }, key))).toBe(400);
  expect(await attempt(c => stateProof(c, null as never, key))).toBe(400);
  // A challenge of another machine, then of an instance.
  expect(await attempt(c => stateProof(c, subject, key), bruno.binding.machine_id)).toBe(401);
  expect((await send(`/machines/${machineId}/state`, stateProof(await sessionChallenge(alice), subject, key))).status).toBe(401);

  const valid = stateProof(await stateChallenge(machineId), subject, key);
  expect((await send(`/machines/${machineId}/state`, valid)).status).toBe(200);
  expect((await send(`/machines/${machineId}/state`, valid)).status).toBe(401);
  const late = stateProof(await stateChallenge(machineId), subject, key);
  skew = 2 * 60_000;
  expect((await send(`/machines/${machineId}/state`, late)).status).toBe(401);
  // An unknown machine gets a challenge, then the same refusal.
  const unknown = id('machine');
  const proof = stateProof(await stateChallenge(unknown), { ...subject, machine_id: unknown }, key);
  expect((await send(`/machines/${unknown}/state`, proof)).status).toBe(401);
});

test('a replacement is attested only from a revoked instance to the active one', async () => {
  const first = await associate();
  expect(await rejection(reassociate(first))).toBe('identity_reused');
  relay.revokeInstance(first.binding.instance_id);
  const copied = newOffer(offer => { offer.space.signing_public_key = first.space.publicKey; });
  copied.space = first.space;
  expect(await rejection(associate(first.binding.account_id, copied))).toBe('key_reused');
  const second = await reassociate(first);
  const attested = await replacement(first, second);
  expect(attested.status).toBe(200);
  const { revoked_at } = attested.body.result;
  expect(Date.parse(revoked_at)).toBeLessThanOrEqual(Date.parse(attested.body.observed_at));

  // Every field of the claim counts.
  for (const field of ['space_id', 'account_id', 'revoked_instance_id', 'instance_id']) {
    expect((await replacement(first, second, { [field]: id('other') })).status).toBe(404);
  }
  const bruno = await associate();
  expect((await replacement(first, bruno)).status).toBe(404);
  // Another machine, with its own valid key, asks the same question.
  const { kind, machine_id: _, ...claim } = attested.body.subject;
  expect((await ask(bruno, kind, claim)).status).toBe(404);
  // No way back, and no replacement of an instance by itself.
  expect((await replacement(second, first)).status).toBe(409);
  expect((await replacement(first, first)).status).toBe(409);
  expect((await replacement(second, second)).status).toBe(409);

  // The new instance is revoked in turn: the same question is now refused.
  relay.revokeInstance(second.binding.instance_id);
  expect((await replacement(first, second)).status).toBe(409);
  skew = HOUR;
  const third = await reassociate(first);
  relay.revokeInstance(first.binding.instance_id);
  expect((await replacement(first, third)).body.result).toEqual({ revoked_at });
  expect((await replacement(second, third)).status).toBe(200);
  // The machine keeps its key, even without an active instance.
  relay.revokeInstance(third.binding.instance_id);
  const usurped = newOffer(offer => { offer.machine.machine_id = first.binding.machine_id; });
  expect(await rejection(associate(first.binding.account_id, usurped))).toBe('identity_mismatch');
});

test('a restored space reads the stop of its former instances, then its own association', async () => {
  const former = await associate();
  const { account_id, instance_id } = former.binding;
  const formerToken = await open(former);
  // Another machine and another space of the same account.
  const restored = await associate(account_id);
  let token = await open(restored);
  const state = (change: Wire) => ({ instance_id, state: 'revoked', revoked_at: null, acknowledged_at: null, ...change });
  const read = async () => (await recovery(restored, token, instance_id)).body;
  expect((await read()).former).toEqual([state({ state: 'active' })]);
  expect((await revocation(former, false)).body).toMatchObject(state({ state: 'active' }));
  expect((await revocation(former, true)).status).toBe(409);

  relay.revokeInstance(instance_id);
  expect((await recovery(former, formerToken)).status).toBe(401);
  const revoked = await read();
  expect(revoked).toEqual({
    contract, observed_at: expect.any(String), former: [state({ revoked_at: expect.any(String) })],
    association: {
      account_id, instance_id: restored.binding.instance_id,
      rights_generation: restored.rights.generation, rights_validated_at: restored.receipt.recorded_at,
    },
  });
  const { revoked_at } = revoked.former[0];

  // Silent former server: both dates of the relay give the elapsed time.
  skew = 24 * HOUR;
  token = await open(restored);
  const waited = await read();
  expect(waited.former).toEqual(revoked.former);
  expect(Date.parse(waited.observed_at) - Date.parse(revoked_at)).toBeGreaterThanOrEqual(24 * HOUR);
  skew = 0;
  token = await open(restored);

  // Reading the revocation is not a confirmation. Only the former key confirms.
  expect((await revocation(former, false)).body).toMatchObject(state({ revoked_at }));
  expect((await revocation(former, true, restored.space.privateKey)).status).toBe(401);
  expect((await revocation(former, true, former.machine.privateKey)).status).toBe(401);
  expect((await revocation(former, true, undefined, { space_id: restored.binding.space_id })).status).toBe(401);
  expect((await revocation(former, 'yes' as never)).status).toBe(400);
  expect((await read()).former).toEqual([state({ revoked_at })]);
  const { acknowledged_at } = (await revocation(former, true)).body;
  expect(acknowledged_at).toEqual(expect.any(String));
  skew = 1_000;
  expect((await revocation(former, true)).body.acknowledged_at).toBe(acknowledged_at);
  expect((await read()).former).toEqual([state({ revoked_at, acknowledged_at })]);
});

test('a recovery reading needs the new session and never crosses an account', async () => {
  const alice = await associate();
  const bruno = await associate();
  const token = await open(alice);
  const own = alice.binding.instance_id;
  expect((await recovery(alice, token)).body.former).toEqual([]);
  expect((await recovery(alice, random())).status).toBe(401);
  expect((await recovery(bruno, token)).status).toBe(401);
  expect((await recovery(alice, token, own)).status).toBe(404);
  expect((await recovery(alice, token, id('instance'))).status).toBe(404);
  expect((await recovery(alice, token, bruno.binding.instance_id)).status).toBe(404);
  relay.revokeInstance(bruno.binding.instance_id);
  expect((await recovery(alice, token, bruno.binding.instance_id)).status).toBe(404);
  expect((await recovery(alice, token, own, own)).status).toBe(400);
  expect((await recovery(alice, token, ...Array.from({ length: 33 }, () => id('instance')))).status).toBe(400);
  expect((await send(`${alice.path}/recovery`, { contract, former_instance_ids: 'all' }, token)).status).toBe(400);
  relay.revokeInstance(own);
  expect((await recovery(alice, token)).status).toBe(401);
});

test('an acceptance is attested for its machine, its invitation and its account', async () => {
  const owner = await associate();
  const other = await associate();
  const machineId = owner.binding.machine_id;
  const guest = relay.openDevice(id('account'));
  const invitation = id('invitation');
  const expires = Date.now() + HOUR;
  const invite = (account = guest.account_id, instance = owner.binding.instance_id) => refusal(() => relay.invite(instance, invitation, account, expires));
  const accept = (session = guest.session_id) => refusal(() => relay.acceptInvitation(session, invitation));
  const claim = { invitation_id: invitation, account_id: guest.account_id };
  const acceptance = (change: Wire = {}, from = owner) => ask(from, 'invitation.acceptance', { ...claim, ...change });

  expect(invite()).toBe('forbidden');
  relay.authorizeGuests(machineId, true);
  relay.authorizeGuests(other.binding.machine_id, true);
  expect([invite(), invite()]).toEqual([null, null]);
  expect(invite(id('account'))).toBe('operation_conflict');
  expect(invite(guest.account_id, other.binding.instance_id)).toBe('operation_conflict');
  expect((await acceptance()).status).toBe(409);
  expect(accept(owner.device.session_id)).toBe('not_found');
  relay.authorizeGuests(machineId, false);
  expect(accept()).toBe('forbidden');
  relay.authorizeGuests(machineId, true);
  skew = HOUR;
  expect(accept()).toBe('association_expired');
  skew = 0;
  expect(accept()).toBeNull();

  const { status, body } = await acceptance();
  expect(status).toBe(200);
  skew = HOUR;
  expect(accept()).toBeNull();
  expect((await acceptance()).body.result).toEqual(body.result);
  expect((await acceptance({ account_id: owner.binding.account_id })).status).toBe(404);
  expect((await acceptance({ invitation_id: id('invitation') })).status).toBe(404);
  expect((await acceptance({}, other)).status).toBe(404);
});

test('the authorization of a machine is its current one', async () => {
  const target = await associate();
  const other = await associate();
  const current = async (from = target) => (await ask(from, 'guest.authorization')).body.result;
  expect(await current()).toEqual({ authorization: 'withdrawn' });
  relay.authorizeGuests(target.binding.machine_id, true);
  expect(await current()).toEqual({ authorization: 'active' });
  expect(await current(other)).toEqual({ authorization: 'withdrawn' });
  relay.authorizeGuests(target.binding.machine_id, false);
  expect(await current()).toEqual({ authorization: 'withdrawn' });
  expect(refusal(() => relay.authorizeGuests(id('machine'), true))).toBe('not_found');
});

test('device HTTP routes bind the bearer to its account and reject closed sessions', async () => {
  const target = await associate();
  const { device, subject } = target;
  const token = relay.deviceToken(device.session_id);
  const read = { contract, type: 'request', request_id: id('request'), account_id: device.account_id,
    operation: 'association.read', body: { association_id: subject.association_id } };
  const path = '/device/messages';
  expect((await send(path, read)).status).toBe(401);
  expect((await send(path, read, device.session_id)).status).toBe(401);
  const answer = await send(path, read, token);
  expect(answer.status).toBe(200);
  expect(answer.body.code).toBe('association_used');
  expect(rules.validateExchange(read, answer.body).valid).toBe(true);
  expect((await send(path, { ...read, account_id: id('other') }, token)).status).toBe(404);
  expect((await send(path, envelope(target), token)).status).toBe(400);
  expect((await send('/device/deliveries', read, token)).status).toBe(400);
  const other = relay.openDevice(device.account_id);
  expect((await send('/device/deliveries', envelope(target), relay.deviceToken(other.session_id))).status).toBe(403);
  relay.closeDevice(device.session_id);
  expect((await send(path, read, token)).status).toBe(401);
  expect((await send('/device/deliveries', envelope(target), token)).status).toBe(401);
});
