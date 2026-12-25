import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Store } from '../src/store';
import { contract, Harness, id, iso, random, sealedAnswer, type Associated } from './support';

let connect: Harness;
let admin: Store;
beforeEach(() => {
  connect = new Harness();
  admin = new Store(connect.database);
});
afterEach(async () => {
  admin.close();
  await connect.stop();
  expect(connect.failures).toEqual([]);
});

async function proof({ binding, path, key }: Associated, applied: boolean, change = {}, origin = connect.origin) {
  const challenge = (await connect.send(`${path}/revocation/challenges`, { contract })).body;
  const { account_id, instance_id, space_id } = binding;
  const subject = { account_id, instance_id, space_id, applied, ...change };
  return { contract, challenge_id: challenge.challenge_id, subject,
    signature: connect.prove(key.privateKey, 'instance-revocation-proof', challenge, subject, origin) };
}

const read = (target: Associated, token: string, ...former: unknown[]) =>
  connect.send(`${target.path}/recovery`, { contract, former_instance_ids: former }, token);

test('withdrawal requires a fresh proof for this origin, instance, subject and purpose', async () => {
  const old = await connect.associate();
  const path = `${old.path}/revocation`;
  const send = (body: unknown) => connect.send(path, body);
  const challenge = await proof(old, false);
  const active = await send(challenge);
  expect(active.body).toEqual({ contract, challenge_id: challenge.challenge_id, observed_at: expect.any(String),
    instance_id: old.binding.instance_id, state: 'active', revoked_at: null, acknowledged_at: null });
  expect((await send(challenge)).status).toBe(401);
  expect((await send(await proof(old, true))).status).toBe(409);
  expect((await send(await proof(old, false, { account_id: id('account') }))).status).toBe(401);
  expect((await send(await proof(old, false, {}, 'https://other.invalid'))).status).toBe(401);
  expect((await send(await proof(old, false, { applied: 1 }))).status).toBe(400);
  const session = await connect.sessionProof(old, id('generation'));
  expect((await send({ ...challenge, challenge_id: session.challenge_id })).status).toBe(401);
  expect((await connect.send(`${old.path}/sessions`, session)).status).toBe(401);
  const stale = await proof(old, false);
  connect.skew += 120_000;
  expect((await send(stale)).status).toBe(401);
});

test('only signed withdrawal after revocation records a durable first acknowledgement', async () => {
  const old = await connect.associate();
  const former = old.binding.instance_id;
  const oldToken = await connect.open(old);
  const revoked = connect.now();
  admin.revokeInstance(former, revoked);
  expect((await read(old, oldToken)).status).toBe(401);
  const current = await connect.associate(old.login);
  const token = await connect.open(current);
  const path = `${old.path}/revocation`;
  const unsigned = await proof(old, false);
  expect((await connect.send(path, { ...unsigned, subject: { ...unsigned.subject, applied: true } })).status).toBe(401);
  expect((await connect.send(path, unsigned)).status).toBe(401);
  expect((await connect.send(path, await proof({ ...old, key: current.key }, true))).status).toBe(401);
  expect((await read(current, token, former)).body.former[0].acknowledged_at).toBeNull();
  const first = (await connect.send(path, await proof(old, true))).body;
  expect(first.acknowledged_at).toBe(first.observed_at);
  connect.skew += 900_000;
  await connect.restart();
  admin.revokeInstance(former, connect.now());
  const retry = (await connect.send(path, await proof(old, true))).body;
  expect(retry.acknowledged_at).toBe(first.acknowledged_at);
  expect((await read(current, token, former)).body.former).toEqual([
    { instance_id: former, state: 'revoked', revoked_at: iso(revoked), acknowledged_at: first.acknowledged_at },
  ]);
});

test('recovery reports the original receipt and ordered states, even after 24 hours without an acknowledgement', async () => {
  const old = await connect.associate();
  const other = await connect.associate(old.login);
  const current = await connect.associate(old.login);
  const token = await connect.open(current);
  expect((await connect.publish(current, token, { generation: 2 })).type).toBe('response');
  const former = old.binding.instance_id;
  const revoked = connect.now();
  admin.revokeInstance(former, revoked);
  connect.skew += 86_400_000;
  await connect.restart();
  expect((await read(current, token)).status).toBe(401);
  const fresh = await connect.open(current);
  const { body } = await read(current, fresh, other.binding.instance_id, former);
  expect(Date.parse(body.observed_at) - revoked).toBeGreaterThanOrEqual(86_400_000);
  expect(body.association).toEqual({ account_id: current.device.account_id, instance_id: current.binding.instance_id,
    rights_generation: 1, rights_validated_at: current.receipt.recorded_at });
  expect(body.former).toEqual([
    { instance_id: other.binding.instance_id, state: 'active', revoked_at: null, acknowledged_at: null },
    { instance_id: former, state: 'revoked', revoked_at: iso(revoked), acknowledged_at: null },
  ]);
});

test('recovery requires the current session and distinct former instances of its own account', async () => {
  const current = await connect.associate();
  const foreign = await connect.associate();
  const token = await connect.open(current);
  expect((await read(current, token)).body.former).toEqual([]);
  expect((await read(foreign, token)).status).toBe(401);
  const unknown = await read(current, token, id('instance'));
  expect(unknown.status).toBe(404);
  expect(await read(current, token, current.binding.instance_id)).toEqual(unknown);
  const other = foreign.binding.instance_id;
  expect(await read(current, token, other)).toEqual(unknown);
  admin.revokeInstance(other, connect.now());
  expect(await read(current, token, other)).toEqual(unknown);
  expect((await read(current, token, other, other)).status).toBe(400);
  expect((await read(current, token, ...Array.from({ length: 33 }, () => id('instance')))).status).toBe(400);
  expect((await read(current, token, 1)).status).toBe(400);
  admin.withdrawAccount(current.device.account_id, connect.now());
  expect((await read(current, token)).status).toBe(401);
});

test('an explicit withdrawal revokes every instance of the account, and only these', async () => {
  const first = await connect.associate();
  const second = await connect.associate(first.login);
  const other = await connect.associate();
  const [firstToken, otherToken] = [await connect.open(first), await connect.open(other)];
  const earlier = connect.now();
  admin.revokeInstance(second.binding.instance_id, earlier);
  connect.skew += 60_000;
  const at = connect.now();
  admin.withdrawAccount(first.device.account_id, at);
  expect((await connect.poll(first, firstToken)).status).toBe(401);
  expect((await connect.poll(other, otherToken)).status).toBe(204);
  const state = async (target: Associated, applied: boolean) => (await connect.send(`${target.path}/revocation`, await proof(target, applied))).body;
  expect(await state(first, false)).toMatchObject({ state: 'revoked', revoked_at: iso(at), acknowledged_at: null });
  expect((await state(second, false)).revoked_at).toBe(iso(earlier));
  expect((await state(other, false)).state).toBe('active');
  const { acknowledged_at } = await state(first, true);
  // Repeating the withdrawal reads the confirmation and keeps the first dates.
  const again = admin.withdrawAccount(first.device.account_id, connect.now() + 60_000);
  expect(again.withdrawnAt).toBe(at);
  expect(again.instances.map(item => [item.binding.instance_id, item.revokedAt, item.acknowledgedAt])).toEqual([
    [first.binding.instance_id, at, Date.parse(acknowledged_at)], [second.binding.instance_id, earlier, null],
  ]);
});

test('a refused device session or an account service outage never withdraws a server', async () => {
  const target = await connect.associate();
  const token = await connect.open(target);
  for (const status of [401, 503]) {
    connect.accounts.override = () => new Response(null, { status });
    expect((await connect.message(target.login, connect.command(target, 'association.read', {}))).status).toBe(status);
    expect((await connect.send(`${target.path}/revocation`, await proof(target, false))).body.state).toBe('active');
    expect((await connect.poll(target, token)).status).toBe(204);
  }
});

test('an account withdrawn by an earlier version loses its instances at startup', async () => {
  const target = await connect.associate();
  await connect.halt();
  const at = connect.now();
  const db = new Database(connect.database);
  try { db.run('INSERT INTO withdrawn_accounts VALUES (?, ?)', [target.device.account_id, at]); } finally { db.close(); }
  await connect.restart();
  const { body } = await connect.send(`${target.path}/revocation`, await proof(target, false));
  expect(body).toMatchObject({ state: 'revoked', revoked_at: iso(at), acknowledged_at: null });
});

test('an account withdrawn during its association gets no instance', async () => {
  const login = connect.accounts.open();
  const created = connect.newOffer();
  const offerToken = await connect.register(created);
  const answer = connect.message(login, connect.confirmation(login, created));
  let delivery = null;
  while (!delivery) delivery = (await connect.send(`/offers/${created.subject.association_id}/poll`, { contract }, offerToken)).body;
  admin.withdrawAccount(login.device.account_id, connect.now());
  const decision = { contract, delivery_id: delivery.delivery_id, accepted: true };
  expect((await connect.send(`/offers/${created.subject.association_id}/decision`, decision, offerToken)).status).toBe(403);
  expect((await answer).status).toBe(401);
  expect(admin.instances()).toEqual([]);
});

test('a v1 database retains the revoked key and date without inventing an acknowledgement', async () => {
  const old = await connect.associate();
  const revoked = connect.now();
  admin.revokeInstance(old.binding.instance_id, revoked);
  await connect.halt();
  const db = new Database(connect.database);
  try {
    db.run('DROP TABLE account_deletions');
    db.run('ALTER TABLE offers DROP COLUMN previous');
    db.run('ALTER TABLE instances DROP COLUMN acknowledged_at');
    db.run('PRAGMA user_version = 1');
  } finally { db.close(); }
  await connect.restart();
  const { body } = await connect.send(`${old.path}/revocation`, await proof(old, false));
  expect(body.revoked_at).toBe(iso(revoked));
  expect(body.acknowledged_at).toBeNull();
});

test('only explicit account deletion is attested, on request, for the matching account', async () => {
  const target = await connect.associate();
  const other = await connect.associate();
  const path = target.path + '/revocation';
  const inspect = async (item: Associated) => (await connect.send(item.path + '/revocation',
    { ...await proof(item, false), include: ['account_deletion'] })).body;
  expect((await inspect(target)).account_deleted_at).toBeNull();
  expect((await connect.send(path, { ...await proof(target, false), include: ['other'] })).status).toBe(400);
  const account = target.device.account_id;
  admin.withdrawAccount(account, connect.now());
  expect((await inspect(target)).account_deleted_at).toBeNull();
  connect.skew += 1_000;
  const at = connect.now();
  admin.withdrawAccount(account, at, 'confirmed-deletion');
  admin.withdrawAccount(account, at + 500, 'confirmed-deletion');
  await connect.restart();
  expect(await inspect(target)).toMatchObject({ state: 'revoked', account_deleted_at: iso(at) });
  expect((await inspect(other)).account_deleted_at).toBeNull();
  expect((await connect.send(path, await proof(target, true))).body).not.toHaveProperty('account_deleted_at');
});

test('an owner without any device left gets access from the machine, unless the account was withdrawn', async () => {
  const target = await connect.associate();
  const token = await connect.open(target);
  // The only device signs out. Its owner signs in again: another session, without rights.
  const login = connect.accounts.open(target.device.account_id);
  const target2 = { ...target, device: login.device, deviceKey: random() };
  expect(login.device.account_id).toBe(target.device.account_id);
  expect(login.device.session_id).not.toBe(target.device.session_id);
  expect((await connect.deliver(login, connect.envelope(target2))).status).toBe(403);

  // What `macro-server authorize-device` records, and the instance then publishes.
  const { session_id, device_id } = login.device;
  const permissions = target.rights.permissions.filter((right: string) => right !== 'invitations.manage');
  const change = { session_id, device_id, generation: 1, permissions };
  expect((await connect.publish(target, token, change)).type).toBe('response');
  const polled = connect.poll(target, token);
  const outcome = connect.deliver(login, connect.envelope(target2));
  const delivery = (await polled).body;
  expect(delivery.actor).toEqual(login.device);
  const message = sealedAnswer(delivery.message);
  expect((await connect.send(`${target.path}/deliveries/${delivery.delivery_id}/result`, { contract, outcome: 'answered', message }, token)).status).toBe(204);
  expect((await outcome).status).toBe(200);

  // The same command on the machine cannot bring a withdrawn account back.
  admin.withdrawAccount(target.device.account_id, connect.now());
  const later = connect.accounts.open(target.device.account_id);
  expect((await connect.send(`${target.path}/messages`, connect.request(target, 'rights.publish',
    { rights: { ...target.rights, ...change, session_id: later.device.session_id, device_id: later.device.device_id } }), token)).status).toBe(401);
  expect((await connect.deliver(later, connect.envelope({ ...target, device: later.device }))).status).not.toBe(200);
  expect((await connect.send(`${target.path}/sessions`, await connect.sessionProof(target, 'generation-after'))).status).not.toBe(200);
});
