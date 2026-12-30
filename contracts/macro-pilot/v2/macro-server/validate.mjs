import { readFileSync } from 'node:fs';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { createMacroServerContract } from './rules.mjs';

// Chargeur Bun/Node. Desktop peut fournir à rules.mjs une forme précompilée.
const directory = new URL('./', import.meta.url);
const read = path => JSON.parse(readFileSync(new URL(path, directory), 'utf8'));
const registry = read('schema-set.json');
const ajv = new Ajv2020({ strict: true, allowUnionTypes: false, strictRequired: false });
addFormats(ajv);
for (const resource of registry.resources) {
  const schema = read(resource.path);
  if (schema.$id !== resource.id) throw new Error(`Schema id mismatch: ${resource.path}`);
  ajv.addSchema(schema);
}
export const shape = ajv.getSchema(registry.root);
export const macroServerContract = createMacroServerContract({ shape, sha256Hex: bytes => bytesToHex(sha256(bytes)) });
