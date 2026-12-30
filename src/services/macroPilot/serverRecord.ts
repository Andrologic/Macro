import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { associationTranscript, canonicalJson, CONTRACT, type MacroServerContract, type Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { identifier, persistScopedJournal, type RevocationStorage } from '../operateRevocationJournal';
import type { ServerIdentity } from './serverTransport';

export interface Machine { machine_id: string; label: string; platform: string; architecture: string }
export interface ConfirmedAssociation { binding: Wire; machine: Machine }
/** Kept until its receipt is known. It holds a proof bound to one offer, never
 * the secret of the link. */
export interface PendingConfirmation { request: Wire; offer: Wire }

export interface AssociationLink { origin: string; association_id: string; offer_sha256: string; secret: string }

const LINK_FIELDS = ['association_id', 'offer_sha256', 'secret'];

/** Everything after `#` stays on this device, so refuse a link that would put
 * it elsewhere. The path only helps the person who opens it in a browser. */
export function parseAssociationLink(text: string): AssociationLink | null {
  let url: URL;
  try { url = new URL(text.trim()); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.search) return null;
  const fragment = new URLSearchParams(url.hash.slice(1));
  if ([...fragment.keys()].sort().join() !== LINK_FIELDS.join()) return null;
  const [association_id, offer_sha256, secret] = LINK_FIELDS.map(name => fragment.get(name)!);
  if (!identifier(association_id) || !/^[0-9a-f]{64}$/.test(offer_sha256) || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(secret)) return null;
  return { origin: url.origin, association_id, offer_sha256, secret };
}

/** The key is the ASCII text of the secret, as in the link. */
export function confirmationRequest(link: AssociationLink, accountId: string, deviceKey: string): Wire {
  const request: Wire = {
    contract: CONTRACT, type: 'request', operation: 'association.confirm',
    request_id: crypto.randomUUID(), account_id: accountId,
    body: { association_id: link.association_id, offer_sha256: link.offer_sha256,
      operation_id: crypto.randomUUID(), device_encryption_public_key: deviceKey },
  };
  request.body.confirmation_hmac = bytesToHex(hmac(sha256, utf8ToBytes(link.secret), associationTranscript(request)));
  return request;
}

const scopeOf = (context: ServerIdentity) =>
  JSON.stringify([context.relayOrigin, context.accountId, context.sessionId, context.deviceId]);

/** Public identities only, in Macro's local settings. Their digest lives in the
 * system vault: an entry changed in the database is not trusted. */
export function associationPin(context: ServerIdentity, { binding, machine }: ConfirmedAssociation): string {
  const digest = sha256(utf8ToBytes(canonicalJson({ domain: 'macro-desktop/server-association', scope: scopeOf(context), binding, machine })));
  return btoa(String.fromCharCode(...digest)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

export function associationRecord(storage: RevocationStorage, context: ServerIdentity, contract: MacroServerContract) {
  const state: { confirmed?: ConfirmedAssociation; pending?: PendingConfirmation } = {};
  const scope = scopeOf(context);
  const persistence = persistScopedJournal(storage, 'macroServer:association:v1:' + scope, scope,
    () => JSON.stringify({ scope, entries: state.confirmed || state.pending ? [state] : [] }),
    ([entry]) => {
      if (!entry) return;
      const { confirmed, pending } = entry as typeof state;
      if (pending && (!contract.validateMessage(pending.request).valid || pending.request.operation !== 'association.confirm'
        || pending.request.account_id !== context.accountId
        || contract.offerDigest(pending.offer) !== pending.request.body.offer_sha256)) throw new Error('invalid_association_record');
      Object.assign(state, { confirmed, pending });
    }, () => {
      if (![context.accountId, context.sessionId, context.deviceId].every(identifier)) throw new Error('invalid_association_scope');
    });
  return { state, restore: persistence.restore, save: persistence.save };
}
