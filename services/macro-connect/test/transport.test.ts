import { afterEach, beforeEach, expect, test } from 'bun:test';
import { DEVICE_RIGHTS_EXTENSION, type Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { contract, Harness, id, iso, sealedAnswer, type Associated } from './support';

const HOUR = 60 * 60_000;
let connect: Harness;
beforeEach(() => { connect = new Harness(); });
afterEach(async () => {
  expect(connect.failures).toEqual([]);
  await connect.stop();
});

test('a session can read its own published rights after losing access to sealed deliveries', async () => {
  const target = await connect.associate();
  const token = await connect.open(target);
  const read = async (rights: Wire) => {
    const request = { contract, extension: DEVICE_RIGHTS_EXTENSION, instance_id: target.binding.instance_id, request_id: id('request') };
    const answer = await connect.send('/device/rights', request, target.token, { headers: { 'x-request-id': request.request_id } });
    expect(answer).toEqual({ status: 200, body: { ...request, rights } });
  };
  await read(target.rights);
  const reduced = { ...target.rights, permissions: ['server.read'], generation: 2 };
  await connect.publish(target, token, reduced);
  expect((await connect.deliver(target.login, connect.envelope(target))).status).toBe(403);
  await read(reduced);
  const revoked = { ...reduced, state: 'revoked', permissions: [], generation: 3 };
  await connect.publish(target, token, revoked);
  expect((await connect.deliver(target.login, connect.envelope(target, { operation: 'rights.read' }))).status).toBe(403);
  await read(revoked);
  await connect.restart();
  await read(revoked);
  connect.accounts.override = () => new Response(null, { status: 503 });
  const ask = { contract, extension: DEVICE_RIGHTS_EXTENSION, instance_id: target.binding.instance_id, request_id: id('request') };
  expect((await connect.send('/device/rights', ask, target.token)).status).toBe(503);
  connect.accounts.override = null;
  connect.accounts.sessions.delete(target.token);
  expect((await connect.send('/device/rights', ask, target.token)).status).toBe(401);
});

test('the relay derives the device from the active session and conceals other bindings', async () => {
  const target = await connect.associate();
  const second = connect.accounts.open(target.device.account_id);
  const other = connect.accounts.open();
  const request = { contract, extension: DEVICE_RIGHTS_EXTENSION, instance_id: target.binding.instance_id, request_id: id('request') };
  const read = (token: string, change: Wire = {}) => connect.send('/device/rights', { ...request, ...change }, token);
  const missing = { status: 404, body: { contract, code: 'not_found' } };
  expect(await read(other.token)).toEqual(missing);
  expect(await read(second.token)).toEqual(missing);
  expect(await read(target.token, { instance_id: id('instance') })).toEqual(missing);
  expect((await read(second.token, target.device)).status).toBe(400);
  expect((await read(target.token, { extension: 'unknown' })).status).toBe(400);
  expect((await read(target.token, { request_id: '' })).status).toBe(400);
  expect((await connect.send('/device/rights', request)).status).toBe(401);
  expect((await connect.send('/device/rights', request, target.token, { headers: { 'x-request-id': id('request') } })).status).toBe(400);
});

/** Queue one envelope and let the instance take it. */
async function take(target: Associated, token: string, envelope = connect.envelope(target)) {
  const outcome = connect.deliver(target.login, envelope);
  let delivery: Wire | null = null;
  while (!delivery) delivery = (await connect.poll(target, token)).body;
  return { envelope, outcome, delivery, route: `${target.path}/deliveries/${delivery.delivery_id}` };
}
const answered = (message: Wire) => ({ contract, outcome: 'answered', message });

test('a service session needs the key of its instance and serves it alone', async () => {
  const [alice, bruno] = [await connect.associate(), await connect.associate()];
  const generation = id('generation');
  const attempt = async (change?: Parameters<Harness['sessionProof']>[2], from = alice) =>
    (await connect.send(`${alice.path}/sessions`, await connect.sessionProof(from, generation, change))).status;
  const { account_id, instance_id, space_id } = alice.binding;
  const subject = { account_id, instance_id, space_id, producer_generation: generation };
  expect(await attempt(c => ({ signature: connect.prove(bruno.key.privateKey, 'service-session-proof', c, subject) }))).toBe(401);
  expect(await attempt(c => ({ signature: connect.prove(alice.machine.key.privateKey, 'service-session-proof', c, subject) }))).toBe(401);
  expect(await attempt(c => ({ signature: connect.prove(alice.key.privateKey, 'space-offer-proof', c, subject) }))).toBe(401);
  expect(await attempt(c => ({ signature: connect.prove(alice.key.privateKey, 'service-session-proof', c, subject, 'https://relay.example') }))).toBe(401);
  expect(await attempt(undefined, bruno)).toBe(401);
  // An unknown instance gets a challenge like any other.
  expect((await connect.send(`/instances/${id('instance')}/sessions/challenges`, { contract })).status).toBe(200);

  const token = await connect.open(alice);
  expect((await connect.poll(alice, token)).status).toBe(204);
  expect((await connect.poll(bruno, token)).status).toBe(401);
  expect((await connect.poll(alice, alice.token)).status).toBe(401);
  connect.skew = HOUR;
  expect((await connect.poll(alice, token)).status).toBe(401);
});

test('a session, its rights and an association survive a restart', async () => {
  const target = await connect.associate();
  const token = await connect.open(target, 'generation-1');
  await connect.publish(target, token, { generation: 2, permissions: ['server.read', 'runs.launch'] });
  await connect.restart();
  const { envelope, outcome, delivery, route } = await take(target, token);
  expect(delivery).toEqual({ contract, delivery_id: expect.any(String), actor: target.device, message: envelope });
  expect((await connect.send(`${route}/authorize`, { contract }, token)).status).toBe(200);
  const message = sealedAnswer(envelope);
  expect((await connect.send(`${route}/result`, answered(message), token)).status).toBe(204);
  expect((await outcome).body).toEqual(answered(message));
  expect((await connect.deliver(target.login, connect.envelope(target, { operation: 'publication.confirm' }))).status).toBe(403);
  // A renewal keeps the session, a new generation ends it.
  await connect.open(target, 'generation-1');
  expect((await connect.poll(target, token)).status).toBe(204);
  await connect.open(target, 'generation-2');
  expect((await connect.poll(target, token)).status).toBe(401);
});

test('a delivery gets one correlated answer and is given once', async () => {
  const target = await connect.associate();
  const token = await connect.open(target);
  const { envelope, outcome, route } = await take(target, token);
  expect((await connect.poll(target, token)).status).toBe(204);
  const { body } = await connect.send(`${route}/authorize`, { contract }, token);
  const left = Date.parse(body.execute_before) - Date.now();
  expect(left > 0 && left <= 5_000).toBe(true);
  for (const change of [{ request_id: id('request') }, { sender_public_key: target.deviceKey }, { direction: 'request' }, { operation: 'rights.read' }]) {
    expect((await connect.send(`${route}/result`, answered(sealedAnswer(envelope, change)), token)).status).toBe(400);
  }
  expect((await connect.send(`${route}/result`, { contract, outcome: 'refused', code: 'private diagnostic' }, token)).status).toBe(400);
  expect((await connect.send(`${route}/result`, { contract, outcome: 'refused', code: 'integrity_failed' }, token)).status).toBe(204);
  expect((await outcome).body).toEqual({ contract, outcome: 'refused', code: 'integrity_failed' });
  expect((await connect.send(`${route}/result`, answered(sealedAnswer(envelope)), token)).status).toBe(404);
});

test('a delivery never crosses an account, a device or a generation', async () => {
  const [alice, bruno] = [await connect.associate(), await connect.associate()];
  const status = async (envelope: Wire, login = alice.login) => (await connect.deliver(login, envelope)).status;
  expect(await status(connect.envelope(bruno))).toBe(404);
  expect(await status(connect.envelope(alice, { instance_id: bruno.binding.instance_id }))).toBe(404);
  expect(await status(connect.envelope(alice, { device_id: id('device') }))).toBe(403);
  const sibling = connect.accounts.open(alice.device.account_id);
  expect(await status(connect.envelope(alice, sibling.device), sibling)).toBe(403);
  expect(await status(connect.envelope(alice, { expires_at: iso(Date.now()) }))).toBe(400);
  expect(await status(connect.envelope(alice, { operation: 'mandate.revoke' }))).toBe(400);

  const token = await connect.open(alice);
  const { outcome, route } = await take(alice, token, connect.envelope(alice, { expires_at: iso(Date.now() + 2_000) }));
  const foreign = await connect.open(bruno);
  expect((await connect.send(`${bruno.path}/deliveries/${route.split('/').at(-1)}/authorize`, { contract }, foreign)).status).toBe(404);
  const restarted = await connect.open(alice);
  expect((await connect.send(`${route}/authorize`, { contract }, restarted)).status).toBe(404);
  // The previous process may have acted: uncertain, not offline.
  expect((await outcome).body.code).toBe('unavailable');
  expect((await connect.deliver(alice.login, connect.envelope(alice, { expires_at: iso(Date.now() + 200) }))).body.code).toBe('instance_offline');
});

test('a request abandoned before its delivery never reaches the instance', async () => {
  const target = await connect.associate();
  const abort = new AbortController();
  const lost = connect.deliver(target.login, connect.envelope(target), { signal: abort.signal }).catch(() => 'aborted');
  await Bun.sleep(100);
  abort.abort();
  expect(await lost).toBe('aborted');
  await Bun.sleep(100);
  expect((await connect.poll(target, await connect.open(target))).status).toBe(204);
});

test('a second poll replaces an abandoned one', async () => {
  const target = await connect.associate();
  const token = await connect.open(target);
  const first = connect.poll(target, token);
  await Bun.sleep(50);
  const second = connect.poll(target, token);
  await Bun.sleep(50);
  const envelope = connect.envelope(target, { expires_at: iso(Date.now() + 1_000) });
  const outcome = connect.deliver(target.login, envelope);
  expect((await first).status).toBe(204);
  expect((await second).body.message).toEqual(envelope);
  await outcome;
});

test('rights revoked or a session closed stop the next effect', async () => {
  const target = await connect.associate();
  const token = await connect.open(target);
  // Between the delivery and the effect.
  const revoked = await take(target, token);
  expect((await connect.publish(target, token, { generation: 2, state: 'revoked', permissions: [] })).type).toBe('response');
  expect((await connect.send(`${revoked.route}/authorize`, { contract }, token)).status).toBe(403);
  expect((await connect.deliver(target.login, connect.envelope(target))).status).toBe(403);
  await connect.send(`${revoked.route}/result`, { contract, outcome: 'refused', code: 'forbidden' }, token);
  await revoked.outcome;
  // An older or different state of the same generation cannot restore them.
  expect((await connect.publish(target, token, {})).code).toBe('stale_rights');
  expect((await connect.publish(target, token, { generation: 2 })).code).toBe('stale_rights');
  expect((await connect.publish(target, token, { generation: 3, permissions: ['invitations.manage'] })).code).toBe('forbidden');
  expect((await connect.publish(target, token, { generation: 3 })).type).toBe('response');

  // Before the delivery: the instance never sees it.
  const queued = connect.deliver(target.login, connect.envelope(target));
  await Bun.sleep(100);
  const session = connect.accounts.sessions.get(target.token)!;
  connect.accounts.sessions.delete(target.token);
  expect((await connect.poll(target, token)).status).toBe(204);
  expect((await queued).body).toEqual({ contract, outcome: 'refused', code: 'session_revoked' });
  // Before the answer: the device does not receive it.
  connect.accounts.sessions.set(target.token, session);
  const closed = await take(target, token);
  connect.accounts.sessions.delete(target.token);
  expect((await connect.send(`${closed.route}/authorize`, { contract }, token)).status).toBe(403);
  expect((await connect.send(`${closed.route}/result`, answered(sealedAnswer(closed.envelope)), token)).status).toBe(204);
  expect((await closed.outcome).body.code).toBe('session_revoked');
});

test('a mandate revocation is durable and applied only once the instance confirms it', async () => {
  const target = await connect.associate();
  const mandate = () => ({ mandate_id: id('mandate'), mandate_revision: 1, deployment_id: id('deployment') });
  const [first, second, third] = [mandate(), mandate(), mandate()];
  const requests = [first, second, third].map(body => connect.command(target, 'mandate.revoke', { operation_id: id('operation'), ...body }));
  for (const request of requests) expect((await connect.message(target.login, request)).body.result.receipt.state).toBe('pending');
  await connect.restart();
  expect((await connect.message(target.login, { ...requests[0], request_id: id('request') })).body.result.replayed).toBe(true);
  expect((await connect.message(target.login, { ...requests[1], body: { ...requests[1].body, ...mandate() } })).body.code).toBe('operation_conflict');
  const lookup = async () => (await connect.message(target.login, connect.command(target, 'operation.read',
    { operation: 'mandate.revoke', operation_id: requests[2].body.operation_id }))).body.result.receipt.state;

  const token = await connect.open(target);
  const send = async (operation: string, body: Wire) => (await connect.send(`${target.path}/messages`, connect.request(target, operation, body), token)).body;
  const page = (await send('mandate.sync', { after_sequence: 0 })).result;
  expect(page).toMatchObject({ through_sequence: 2, complete: false });
  expect((await send('mandate.sync', { after_sequence: 2 })).result).toMatchObject({ through_sequence: 3, complete: true });
  expect(await lookup()).toBe('pending');
  const validation = (item: Wire, applied: number) => send('mandate.validate', { ...item, deployment_revision: 1, plan_sha256: 'a'.repeat(64), applied_through_sequence: applied });
  expect((await validation(mandate(), 2)).code).toBe('revocations_pending');
  expect((await validation(first, 3)).code).toBe('mandate_revoked');
  const valid = (await validation(mandate(), 3)).result;
  expect(Date.parse(valid.expires_at) - Date.parse(valid.validated_at)).toBe(24 * HOUR);
  expect(await lookup()).toBe('applied');
  await connect.restart();
  expect(await lookup()).toBe('applied');
  expect((await send('mandate.sync', { after_sequence: 3 })).result.complete).toBe(true);
  // The proof of the space rights needs an authority that this service lacks.
  expect((await send('mandate.validate', { ...mandate(), deployment_revision: 1, plan_sha256: 'a'.repeat(64), applied_through_sequence: 3,
    space_rights: { space_id: target.binding.space_id, rights_generation: 1 } })).code).toBe('forbidden');
  expect((await connect.send('')).body).toEqual({ contracts: [contract], extensions: ['macro-server-account-deletion-1', 'macro-server-device-rights-1'] });
});

test('a sealed or administrative operation has no clear route', async () => {
  const target = await connect.associate();
  expect((await connect.message(target.login, connect.command(target, 'operation.read', { operation: 'run.launch', operation_id: id('operation') }))).body.code).toBe('forbidden');
  const token = await connect.open(target);
  const publish = connect.request(target, 'rights.publish', { rights: target.rights });
  expect((await connect.message(target.login, publish)).body.code).toBe('forbidden');
  // The token of one side never serves the other.
  expect((await connect.message({ ...target.login, token }, publish)).status).toBe(401);
  for (const path of ['/admin', '/device/tokens', `${target.path}/revoke`, '/accounts']) {
    expect((await connect.send(path, { contract }, target.token)).status).toBe(404);
  }
});
