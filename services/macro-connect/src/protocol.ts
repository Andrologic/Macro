// Shared vocabulary of the service: refusals, encodings and possession proofs.
// The contract itself stays in contracts/macro-pilot/v2/macro-server.
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import schema from '../../../contracts/macro-pilot/v2/macro-server/schema.json';
import { canonicalJson, CONTRACT, type SessionActor, type Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';

export const PREFIX = '/pilot/v2/macro-server';
/** Route `/space-rights`, for a space without any mandate to renew. */
export const SPACE_RENEWAL_EXTENSION = 'macro-server-space-renewal-1';
/** Same limit as the Rust producer and Desktop. */
export const BODY_BYTES = 270_336;
export const ERROR_CODES: readonly string[] = schema.$defs.errorCode.enum;
/** First rights of a personal server. Invitations are out of scope. */
export const FIRST_PERMISSIONS: readonly string[] = schema.$defs.permission.enum.filter(name => name !== 'invitations.manage');

const STATUS: Record<string, number> = {
  unauthorized: 401, session_revoked: 401, forbidden: 403, not_found: 404, association_used: 409, already_associated: 409,
  operation_conflict: 409, message_too_large: 413, resource_limit: 429, unavailable: 503,
};

export type Device = Pick<SessionActor, 'account_id' | 'session_id' | 'device_id'>;

/** Expected refusal. Its code is public and never contains a diagnostic. */
export class Refusal extends Error {
  constructor(readonly code: string) { super(code); }
  get status() { return STATUS[this.code] ?? 400; }
}
export function ensure(condition: unknown, code: string): asserts condition {
  if (!condition) throw new Refusal(code);
}
export function check(result: { valid: boolean; code: string | null }) {
  if (!result.valid) throw new Refusal(result.code!);
}

export const iso = (time: number) => new Date(time).toISOString();
export const same = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);
export const isId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(value);

/** Refuse any missing or additional field. */
export function closed(value: unknown, fields: readonly string[]): Wire {
  ensure(value && typeof value === 'object' && !Array.isArray(value), 'validation_failed');
  ensure(same(Object.keys(value).sort(), [...fields].sort()), 'validation_failed');
  return value as Wire;
}

// 256-bit bearer secrets. Only their digest is stored, so a copied database opens nothing.
export const newToken = () => randomBytes(32).toString('base64url');
export const isToken = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
export const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
export const matchesHash = (token: string, hash: string) => timingSafeEqual(Buffer.from(tokenHash(token), 'hex'), Buffer.from(hash, 'hex'));

export type Proof = 'machine-replacement-offer-proof' | 'machine-offer-proof' | 'space-offer-proof' | 'service-session-proof' | 'instance-revocation-proof';

/** Exact bytes covered by a proof of possession, as signed by the Rust producer. */
export function proofBytes(domain: Proof, relayOrigin: string, challenge: Wire, subject: Wire) {
  return Buffer.from(canonicalJson({ domain: `${CONTRACT}/${domain}`, value: { relay_origin: relayOrigin, challenge, subject } }));
}

export function verifyProof(key: string, bytes: Uint8Array, signature: unknown) {
  ensure(typeof signature === 'string' && /^[A-Za-z0-9_-]{85}[AQgw]$/.test(signature), 'unauthorized');
  let valid = false;
  try {
    const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key }, format: 'jwk' });
    valid = verify(null, bytes, publicKey, Buffer.from(signature, 'base64url'));
  } catch { /* An invalid point is a refusal like any other. */ }
  ensure(valid, 'unauthorized');
}
