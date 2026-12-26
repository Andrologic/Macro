import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { PilotError } from './protocol';

/** Keep existing wire identities; encode branch-qualified local IDs without
 * truncating them or losing the branch that selects the local task. */
export function pilotTaskId(localId: string): string {
  if (!localId?.trim()) throw new PilotError('validation_failed');
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(localId)
    ? localId
    : `task:sha256:${bytesToHex(sha256(new TextEncoder().encode(localId)))}`;
}
