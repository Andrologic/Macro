import { afterEach, beforeEach, expect, test } from 'bun:test';
import { macroServerContract as rules } from '../../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import { contract, Harness, id, signingKey } from './support';

let connect: Harness;
beforeEach(() => { connect = new Harness(); });
afterEach(async () => {
  expect(connect.failures).toEqual([]);
  await connect.stop();
});

test('an offer needs both proofs, on a fresh challenge and for this origin', async () => {
  const created = connect.newOffer();
  const { machine, key, subject } = created;
  const attempt = async (change?: Parameters<Harness['registration']>[1]) => (await connect.send('/offers', await connect.registration(created, change))).status;
  expect(await attempt(c => ({ machine_signature: connect.prove(key.privateKey, 'machine-offer-proof', c, subject) }))).toBe(401);
  expect(await attempt(c => ({ space_signature: connect.prove(key.privateKey, 'machine-offer-proof', c, subject) }))).toBe(401);
  expect(await attempt(c => ({ machine_signature: connect.prove(machine.key.privateKey, 'machine-offer-proof', c, subject, 'https://relay.example') }))).toBe(401);
  expect(await attempt(() => ({ space_signature: 'short' }))).toBe(401);
  expect(await attempt(() => ({ offer_sha256: '0'.repeat(64) }))).toBe(400);
  const body = await connect.registration(created);
  expect((await connect.send('/offers', body)).status).toBe(200);
  expect((await connect.send('/offers', body)).status).toBe(401);
  const late = await connect.registration(connect.newOffer());
  connect.skew = 2 * 60_000;
  expect((await connect.send('/offers', late)).status).toBe(401);
});

test('a guest space is refused', async () => {
  expect((await connect.send('/offers', await connect.registration(connect.newOffer({ usage: 'invited' })))).status).toBe(400);
});

test('an offer creates one instance, for the account that proved the link', async () => {
  const login = connect.accounts.open();
  const created = connect.newOffer();
  const target = await connect.associate(login, created);
  expect(rules.validateAssociation({ offer: created.offer, request: target.request, binding: target.binding, now: Date.now() })).toEqual({ valid: true, code: null });
  expect(target.binding.account_id).toBe(login.device.account_id);
  expect(target.rights.permissions).not.toContain('invitations.manage');

  const read = { contract, type: 'request', request_id: id('request'), account_id: login.device.account_id, operation: 'association.read', body: { association_id: created.subject.association_id } };
  expect((await connect.message(login, read)).body.code).toBe('association_used');
  // Another device, even with the secret of the link, comes too late.
  const other = connect.accounts.open();
  expect((await connect.message(other, connect.confirmation(other, created))).body.code).toBe('association_used');
  const sibling = connect.accounts.open(login.device.account_id);
  expect((await connect.message(sibling, connect.confirmation(sibling, created))).body.code).toBe('association_used');
  // A new operation of the same device is not a second association either.
  expect((await connect.message(login, connect.confirmation(login, created))).body.code).toBe('association_used');
  expect((await connect.message(other, target.request)).status).toBe(404);
});

test('a lost answer is found again by both sides, even after a restart', async () => {
  const target = await connect.associate();
  await connect.restart();
  // The space did not receive the answer to its decision.
  const again = await connect.decide(target, target.offerToken);
  expect(again.delivery.message).toEqual(target.request);
  expect(again.reply.body.result.receipt).toEqual(target.receipt);
  const { association_id } = target.subject;
  expect((await connect.send(`/offers/${association_id}/decision`, { ...again.decision, accepted: false }, target.offerToken)).status).toBe(409);
  // Nor did the device, which asks again after the end of the offer.
  connect.skew = 60 * 60_000;
  const retry = { ...target.request, request_id: id('request') };
  const { body } = await connect.message(target.login, retry);
  expect(rules.validateExchange(retry, body)).toEqual({ valid: true, code: null });
  expect(body.result).toEqual({ receipt: target.receipt, replayed: true });
  expect((await connect.send(`/offers/${association_id}/poll`, { contract }, target.offerToken)).status).toBe(401);
});

test('the same confirmation sent twice joins the first, another one waits its turn', async () => {
  const login = connect.accounts.open();
  const created = connect.newOffer();
  const token = await connect.register(created);
  const request = connect.confirmation(login, created);
  const answers = [connect.message(login, request), connect.message(login, { ...request, request_id: id('request') })];
  await Bun.sleep(100);
  const other = connect.accounts.open();
  expect((await connect.message(other, connect.confirmation(other, created))).body.code).toBe('resource_limit');
  await connect.decide(created, token);
  const [first, second] = await Promise.all(answers);
  expect(second.body.result.receipt).toEqual(first.body.result.receipt);
});

test('ten wrong proofs close an offer, across a restart', async () => {
  const login = connect.accounts.open();
  const created = connect.newOffer();
  const token = await connect.register(created);
  const wrong = { ...created, secret: 'x'.repeat(43) };
  for (let attempt = 0; attempt < 10; attempt++) {
    if (attempt === 5) await connect.restart();
    const [answer, { reply }] = await Promise.all([connect.message(login, connect.confirmation(login, wrong)), connect.decide(created, token)]);
    expect(answer.body.code).toBe('integrity_failed');
    expect(reply.body.code).toBe('integrity_failed');
  }
  expect((await connect.message(login, connect.confirmation(login, created))).body.code).toBe('association_expired');
  expect((await connect.send(`/offers/${created.subject.association_id}/poll`, { contract }, token)).status).toBe(401);
  expect((await connect.send('/offers', await connect.registration(created))).body.code).toBe('association_expired');
});

test('a session closed during the check of the space creates nothing', async () => {
  const login = connect.accounts.open();
  const created = connect.newOffer();
  const token = await connect.register(created);
  const answer = connect.message(login, connect.confirmation(login, created));
  await Bun.sleep(100);
  connect.accounts.sessions.delete(login.token);
  expect((await connect.decide(created, token)).reply.status).toBe(403);
  expect((await answer).status).toBe(401);
  // The offer was not used: another session of the person can take it.
  const again = connect.accounts.open(login.device.account_id);
  const [accepted] = await Promise.all([connect.message(again, connect.confirmation(again, created)), connect.decide(created, token)]);
  expect(accepted.body.type).toBe('response');
});

test('an outage of the account service leaves the decision open', async () => {
  const login = connect.accounts.open();
  const created = connect.newOffer();
  const token = await connect.register(created);
  const answer = connect.message(login, connect.confirmation(login, created));
  await Bun.sleep(100);
  connect.accounts.override = () => new Response(null, { status: 502 });
  expect((await connect.decide(created, token)).reply.status).toBe(503);
  connect.accounts.override = null;
  expect((await connect.decide(created, token)).reply.status).toBe(200);
  expect((await answer).body.type).toBe('response');
});

test('a silent space gives a retryable refusal', async () => {
  await connect.stop();
  connect = new Harness({ deliveryMs: 200 });
  const login = connect.accounts.open();
  const created = connect.newOffer();
  await connect.register(created);
  expect((await connect.message(login, connect.confirmation(login, created))).body).toMatchObject({ type: 'error', code: 'unavailable', retryable: true });
});

test('a machine has one personal space, one key, and never reuses a revoked instance', async () => {
  const machine = { id: id('machine'), key: signingKey() };
  const target = await connect.associate(undefined, connect.newOffer({ machine }));
  const code = async (created: ReturnType<Harness['newOffer']>) => {
    const login = connect.accounts.open(target.device.account_id);
    const token = await connect.register(created);
    const [answer] = await Promise.all([connect.message(login, connect.confirmation(login, created)), connect.decide(created, token)]);
    return answer.body.code ?? answer.body.type;
  };
  expect(await code(connect.newOffer({ machine }))).toBe('already_associated');
  expect(await code(connect.newOffer({ spaceId: target.binding.space_id }))).toBe('already_associated');
  const admin = Bun.spawn(['bun', `${import.meta.dir}/../src/admin.ts`, 'revoke-instance', target.binding.instance_id],
    { env: { ...process.env, MACRO_CONNECT_DATABASE: connect.database }, stdout: 'pipe', stderr: 'inherit' });
  expect(await admin.exited).toBe(0);
  const sameSpace = { spaceId: target.binding.space_id as string };
  expect(await code(connect.newOffer({ ...sameSpace, machine: { id: machine.id, key: signingKey() } }))).toBe('validation_failed');
  expect(await code(connect.newOffer({ ...sameSpace, machine, key: target.key }))).toBe('validation_failed');
  expect(await code(connect.newOffer({ ...sameSpace, machine }))).toBe('response');
});
