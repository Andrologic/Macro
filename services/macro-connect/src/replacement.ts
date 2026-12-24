// The host is offline. Only an assertion for its outstanding nonce may cross
// the untrusted space. The service key is independent of TLS and machine keys.
import { sign, type KeyObject } from 'node:crypto';
import { canonicalJson, CONTRACT, type Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { ensure, isId, isToken } from './protocol';
import type { Store } from './store';

export function predecessor(store: Store, id: string, offer: Wire, now: number) {
  const old = store.instance(id);
  ensure(old && old.binding.machine_id === offer.machine.machine_id &&
    old.binding.machine_signing_public_key === offer.machine.signing_public_key &&
    old.binding.space_id === offer.space.space_id && old.binding.usage === 'personal' &&
    offer.space.usage === 'personal', 'not_found');
  ensure(old.revokedAt !== null && old.revokedAt > 0 && old.revokedAt <= now, 'operation_conflict');
  return old.binding.account_id as string;
}

export function attest(store: Store, key: KeyObject | undefined, origin: string, binding: Wire, body: Wire, now: number) {
  ensure(key, 'unavailable');
  const { machine_id, space_id, account_id, instance_id, association_id } = binding;
  const { nonce, revoked_instance_id } = body;
  ensure(isId(revoked_instance_id) && isToken(nonce), 'validation_failed');
  const offer = store.offer(association_id);
  ensure(offer && offer.previous === revoked_instance_id && offer.receipt && offer.receipt.instance_id === instance_id &&
    Date.parse(offer.receipt.recorded_at) <= now, 'not_found');
  ensure(predecessor(store, revoked_instance_id, offer.offer, now) === account_id && !store.isWithdrawn(account_id), 'forbidden');
  const value = { relay_origin: origin, machine_id, space_id, account_id, instance_id, revoked_instance_id, nonce };
  const bytes = Buffer.from(canonicalJson({ domain: `${CONTRACT}/instance-replacement`, value }));
  return { contract: CONTRACT, signature: sign(null, bytes, key).toString('base64url') };
}
