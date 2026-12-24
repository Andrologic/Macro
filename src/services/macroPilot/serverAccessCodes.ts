import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { canonicalJson } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { parseStoredJsonStrict } from '../../../contracts/macro-pilot/v2/strict-json.mjs';
import { identifier } from '../operateRevocationJournal';
import type { ConfirmedAssociation } from './serverRecord';

/** Two texts that a person carries between two of their devices, because F3 has
 * no operation to announce a device or discover a server. Neither is secret:
 * only identifiers and public keys. Replacing one is the risk, hence `keyCheck`. */
interface Holder { relay_origin: string; account_id: string; session_id: string; device_id: string }
export interface DeviceCode extends Holder { label: string; public_key: string }
export interface ServerCode extends Holder, ConfirmedAssociation {}

const KINDS = { device: 'macro-device-1:', server: 'macro-access-1:' } as const;
const MAX_CODE = 8_192;
const HOLDER = { relay_origin: 'origin', account_id: 'id', session_id: 'id', device_id: 'id' } as const;
const DEVICE = { ...HOLDER, label: 'label', public_key: 'key' } as const;
const SERVER = { ...HOLDER, binding: 'object', machine: 'object' } as const;
const BINDING = { association_id: 'id', offer_sha256: 'digest', account_id: 'id', machine_id: 'id', space_id: 'id', instance_id: 'id',
  usage: 'usage', machine_signing_public_key: 'key', instance_signing_public_key: 'key', instance_encryption_public_key: 'key' } as const;
const MACHINE = { machine_id: 'id', label: 'label', platform: 'label', architecture: 'label' } as const;

const key = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
const checks: Record<string, (value: unknown) => boolean> = {
  id: identifier, key,
  digest: value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value),
  usage: value => value === 'personal' || value === 'invited',
  // Shown to the person who decides, so no control or direction characters.
  label: value => typeof value === 'string' && !!value.trim() && value.length <= 120 && !/[\p{Cc}\p{Cf}]/u.test(value),
  origin: value => { try { return typeof value === 'string' && new URL(value).origin === value && value.startsWith('https://'); } catch { return false; } },
  object: value => !!value && typeof value === 'object',
};

function closed(value: unknown, fields: Record<string, string>) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join() === Object.keys(fields).sort().join()
    && Object.entries(fields).every(([name, check]) => checks[check]((value as Record<string, unknown>)[name]));
}

const encode = (kind: keyof typeof KINDS, value: DeviceCode | ServerCode) =>
  KINDS[kind] + btoa(String.fromCharCode(...utf8ToBytes(canonicalJson(value)))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');

function decode(kind: keyof typeof KINDS, text: string): unknown {
  // Messaging applications wrap long lines.
  const compact = text.replace(/\s+/gu, '');
  if (compact.length > MAX_CODE || !compact.startsWith(KINDS[kind])) return null;
  try {
    const binary = atob(compact.slice(KINDS[kind].length).replaceAll('-', '+').replaceAll('_', '/'));
    return parseStoredJsonStrict(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, char => char.charCodeAt(0))));
  } catch { return null; }
}

/** A computer name is free text. Keep what the other device will accept. */
export const deviceLabel = (name: string) => name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 120) || 'Macro Desktop';
export const writeDeviceCode = (code: DeviceCode) => encode('device', code);
export const writeServerCode = (code: ServerCode) => encode('server', code);

export function readDeviceCode(text: string): DeviceCode | null {
  const value = decode('device', text);
  return closed(value, DEVICE) ? value as DeviceCode : null;
}

export function readServerCode(text: string): ServerCode | null {
  const value = decode('server', text);
  if (!closed(value, SERVER)) return null;
  const { binding, machine, account_id } = value as ServerCode;
  return closed(binding, BINDING) && closed(machine, MACHINE)
    && binding.machine_id === machine.machine_id && binding.account_id === account_id ? value as ServerCode : null;
}

/** Same short text on both screens. A substituted key changes it. */
export const keyCheck = (publicKey: string) =>
  bytesToHex(sha256(utf8ToBytes('macro-desktop/key-check:' + publicKey))).slice(0, 16).replace(/(.{4})(?=.)/g, '$1 ');
