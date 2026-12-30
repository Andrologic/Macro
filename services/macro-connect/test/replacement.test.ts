import { expect, test } from 'bun:test';
import { createPublicKey, verify } from 'node:crypto';
import { canonicalJson } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { Store } from '../src/store';
import { contract, Harness, id, random, signingKey } from './support';

test('a replacement requires the revoked predecessor, its machine, its owner and the new live session', async () => {
  const key = signingKey();
  const relay = new Harness({ replacementKey: key.privateKey });
  const admin = new Store(relay.database);
  try {
    const old = await relay.associate();
    const { machine_id, space_id, account_id, instance_id: revoked_instance_id } = old.binding;
    const next = relay.newOffer({ machine: old.machine, spaceId: space_id });
    const path = old.path + '/offers';
    const register = (offer = next) => relay.registration(offer, challenge => ({
      machine_signature: relay.prove(offer.machine.key.privateKey, 'machine-replacement-offer-proof', challenge,
        { offer: offer.subject, revoked_instance_id }),
    }));
    expect((await relay.send(path, await register())).status).toBe(409);
    admin.revokeInstance(revoked_instance_id, relay.now());
    expect((await relay.send(path, await relay.registration(next))).status).toBe(401);
    expect((await relay.send('/offers', await register())).status).toBe(401);
    expect((await relay.send(path, await register(relay.newOffer({ spaceId: space_id })))).status).toBe(404);
    const token = (await relay.send(path, await register())).body.offer_token;
    await relay.restart();
    const other = relay.accounts.open();
    expect((await relay.message(other, relay.confirmation(other, next))).body.code).toBe('forbidden');
    const [answer] = await Promise.all([relay.message(old.login, relay.confirmation(old.login, next)), relay.decide(next, token)]);
    const binding = answer.body.result.receipt.result.binding;
    const instance_id = binding.instance_id;
    const current = { ...old, ...next, binding, path: '/instances/' + instance_id };
    const session = await relay.open(current);
    const nonce = random();
    const body = { contract, nonce, revoked_instance_id };
    const url = current.path + '/replacement';
    expect((await relay.send(url, body)).status).toBe(401);
    expect((await relay.send(url, { ...body, nonce: '' }, session)).status).toBe(400);
    expect((await relay.send(url, { ...body, revoked_instance_id: id('instance') }, session)).status).toBe(404);
    expect((await relay.send(url, { ...body, account_id }, session)).status).toBe(400);
    const proof = (await relay.send(url, body, session)).body;
    const value = { relay_origin: relay.origin, machine_id, space_id, account_id, instance_id, revoked_instance_id, nonce };
    const bytes = Buffer.from(canonicalJson({ domain: contract + '/instance-replacement', value }));
    expect(verify(null, bytes, createPublicKey(key.privateKey), Buffer.from(proof.signature, 'base64url'))).toBe(true);
    admin.revokeInstance(instance_id, relay.now());
    expect((await relay.send(url, body, session)).status).toBe(401);
    expect(relay.failures).toEqual([]);
  } finally { admin.close(); await relay.stop(); }
});
