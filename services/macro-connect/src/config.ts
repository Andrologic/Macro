// Everything comes from the environment and nothing sensitive has a default.
import { createPrivateKey, type KeyObject } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { isToken } from './protocol';

export interface Config {
  deletionSocket?: string;
  replacementKey?: KeyObject;
  origin: string; accountOrigin: string; accountCa?: string; database: string;
  /** Optional authority on the state of the accounts. */
  accountStatus?: { origin: string; credential: string; ca?: string };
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

/** The source and its credential go together: half of them is a mistake, not an
 * absent source. */
function accountStatus(environment: Environment): Config['accountStatus'] {
  const { MACRO_CONNECT_ACCOUNT_STATUS_ORIGIN: origin, MACRO_CONNECT_ACCOUNT_STATUS_TOKEN_FILE: path, MACRO_CONNECT_ACCOUNT_STATUS_CA: ca } = environment;
  if (!origin && !path && !ca) return undefined;
  if (!origin || !path) throw new Error('MACRO_CONNECT_ACCOUNT_STATUS_ORIGIN and MACRO_CONNECT_ACCOUNT_STATUS_TOKEN_FILE go together');
  if (statSync(path).mode & 0o007) throw new Error('MACRO_CONNECT_ACCOUNT_STATUS_TOKEN_FILE must not be accessible to other users');
  const credential = readFileSync(path, 'utf8').trim();
  if (!isToken(credential)) throw new Error('MACRO_CONNECT_ACCOUNT_STATUS_TOKEN_FILE must hold 32 random bytes in base64url');
  return { origin: httpsOrigin(environment, 'MACRO_CONNECT_ACCOUNT_STATUS_ORIGIN'), credential, ...(ca && { ca: readFileSync(ca, 'utf8') }) };
}

export function readConfig(environment: Environment): Config {
  const status = accountStatus(environment);
  const mode = environment.MACRO_CONNECT_MODE ?? 'development';
  if (mode !== 'development' && mode !== 'production') throw new Error('Invalid MACRO_CONNECT_MODE');
  const deletionSocket = environment.MACRO_CONNECT_DELETION_SOCKET;
  if (mode === 'production' && !status) throw new Error('Production requires account status');
  if (mode === 'production' || deletionSocket !== undefined) {
    if (!deletionSocket || !isAbsolute(deletionSocket) || deletionSocket.includes('\0') || Buffer.byteLength(deletionSocket) > 107) {
      throw new Error('MACRO_CONNECT_DELETION_SOCKET must be an absolute Unix socket path');
    }
  }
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
    deletionSocket, replacementKey, database: databasePath(environment), hostname, port,
    ...(ca && { accountCa: readFileSync(ca, 'utf8') }), ...(status && { accountStatus: status }),
    ...(cert && key && { tls: { cert: readFileSync(cert, 'utf8'), key: readFileSync(key, 'utf8') } }),
  };
}
