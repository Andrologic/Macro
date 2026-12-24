// Everything comes from the environment and nothing sensitive has a default.
import { createPrivateKey, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export interface Config {
  replacementKey?: KeyObject;
  origin: string; accountOrigin: string; accountCa?: string; database: string;
  hostname: string; port: number; tls?: { key: string; cert: string };
}
type Environment = Record<string, string | undefined>;

const LOOPBACK = ['127.0.0.1', '::1'];

function required(environment: Environment, name: string): string {
  const value = environment[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}
/** The origin is signed as text, so only its canonical form is accepted. */
function httpsOrigin(environment: Environment, name: string): string {
  const value = required(environment, name);
  let origin: string | null = null;
  try { origin = new URL(value).origin; } catch { /* Refused below. */ }
  if (origin !== value || !value.startsWith('https://')) throw new Error(`${name} must be an HTTPS origin without a path`);
  return value;
}
export function databasePath(environment: Environment): string {
  const path = required(environment, 'MACRO_CONNECT_DATABASE');
  if (!isAbsolute(path)) throw new Error('MACRO_CONNECT_DATABASE must be an absolute path');
  return path;
}

export function readConfig(environment: Environment): Config {
  const { MACRO_CONNECT_TLS_CERT: cert, MACRO_CONNECT_TLS_KEY: key, MACRO_CONNECT_ACCOUNT_CA: ca } = environment;
  const path = environment.MACRO_CONNECT_REPLACEMENT_KEY;
  const replacementKey = path ? createPrivateKey(readFileSync(path)) : undefined;
  if (replacementKey && replacementKey.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 replacement key');
  const hostname = environment.MACRO_CONNECT_HOST || '127.0.0.1';
  const port = Number(environment.MACRO_CONNECT_PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('MACRO_CONNECT_PORT must be a port number');
  if (!cert !== !key) throw new Error('MACRO_CONNECT_TLS_CERT and MACRO_CONNECT_TLS_KEY go together');
  if (!cert && !LOOPBACK.includes(hostname)) throw new Error('Without TLS, MACRO_CONNECT_HOST must be a loopback address');
  return {
    origin: httpsOrigin(environment, 'MACRO_CONNECT_ORIGIN'), accountOrigin: httpsOrigin(environment, 'MACRO_CONNECT_ACCOUNT_ORIGIN'),
    replacementKey, database: databasePath(environment), hostname, port,
    ...(ca && { accountCa: readFileSync(ca, 'utf8') }),
    ...(cert && key && { tls: { cert: readFileSync(cert, 'utf8'), key: readFileSync(key, 'utf8') } }),
  };
}
