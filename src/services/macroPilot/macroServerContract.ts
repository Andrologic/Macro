import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { createMacroServerContract } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { shape } from './macroServerShape.generated.mjs';

/** F3 rules with the precompiled schema. `validate.mjs` needs Node. */
export const desktopServerContract = createMacroServerContract({
  shape, sha256Hex: bytes => bytesToHex(sha256(bytes)),
});
