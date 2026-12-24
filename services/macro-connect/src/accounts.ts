// What the account authority says. The identity of a device only ever comes from
// the account service of Macro Connect, asked with the bearer token of the device.
// The state of an account, with no device around, comes from an optional source,
// asked with a credential of this service. There is no other source here:
// synthetic accounts belong to test/, behind the same HTTPS exchanges.
import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import type { Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { parseStoredJsonStrict } from '../../../contracts/macro-pilot/v2/strict-json.mjs';
import { closed, ensure, isToken, Refusal, same, type Device } from './protocol';

export interface AccountSessions {
  /** Device of an active session, or null once the account service refuses it.
   * Throws `unavailable` when the service cannot tell. Never cached. */
  authenticate(token: string): Promise<Device | null>;
}

/** State of an account, as its authority knew it at `observedAt`. */
export interface AccountObservation { active: boolean; observedAt: number }
export interface AccountStatusSource {
  /** Throws `unavailable` when the source gives no proof. Never cached. */
  observe(accountId: string): Promise<AccountObservation>;
}

const ANSWER_BYTES = 65_536;
const TIMEOUT_MS = 5_000;
export const STATUS_CONTRACT = 'macro-account-status-1';
export const STATUS_PATH = '/internal/v1/account-status';
/** Largest accepted gap between the clocks, or age of the state read by the source. */
const STATUS_SKEW_MS = 60_000;

const directory = new URL('../../../contracts/macro-pilot/v1/', import.meta.url);
const read = (path: string) => JSON.parse(readFileSync(new URL(path, directory), 'utf8'));
const registry = read('schema-set.json') as { resources: { path: string }[] };
const ajv = new Ajv2020({ strict: true });
addFormats(ajv);
ajv.addKeyword({ keyword: 'x-semantic-rules', schemaType: 'array', valid: true });
for (const { path } of registry.resources) ajv.addSchema(read(path));
const identity = (name: string) => ajv.getSchema(`https://schemas.macro.andrologic.ai/macro-pilot/v1/identity.schema.json#/$defs/${name}`)!;
const isAccount = identity('account');
const isSession = identity('deviceSession');

async function boundedText(response: Response) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > ANSWER_BYTES) throw new Error('answer too large');
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}

/** `GET /pilot/v1/me`, as documented in docs/macro-pilot/native-transport.md. */
export class ConnectAccountSessions implements AccountSessions {
  constructor(private readonly origin: string, private readonly ca?: string, private readonly now: () => number = Date.now) {}

  async authenticate(token: string): Promise<Device | null> {
    if (!isToken(token)) return null;
    let body: Wire;
    try {
      const response = await fetch(`${this.origin}/pilot/v1/me`, {
        redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), ...(this.ca && { tls: { ca: this.ca } }),
        headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'x-request-id': `request:${crypto.randomUUID()}` },
      });
      if (response.status === 401) {
        void response.body?.cancel().catch(() => undefined);
        return null;
      }
      if (response.status !== 200) throw new Error('unexpected status');
      body = parseStoredJsonStrict(await boundedText(response)) as Wire;
      const { account, device_session: session } = body;
      if (body.transport_version !== '1.0' || !isAccount(account) || !isSession(session)
        || session.ref.account_id !== account.account_id) throw new Error('unexpected answer');
    } catch {
      // Neither the token nor the answer may reach a log.
      throw new Refusal('unavailable');
    }
    const { account, device_session: session } = body;
    if (session.state !== 'active' || (session.expires_at && this.now() >= Date.parse(session.expires_at))) return null;
    return { account_id: account.account_id, session_id: session.ref.session_id, device_id: session.device_id };
  }
}

/** `macro-account-status-1`, defined in README.md. No deployed service is known to
 * implement it yet. Only `active` authorizes, and only for this question. */
export class HttpsAccountStatus implements AccountStatusSource {
  constructor(private readonly origin: string, private readonly credential: string, private readonly ca?: string,
    private readonly now: () => number = Date.now) {}

  async observe(accountId: string): Promise<AccountObservation> {
    const asked = this.now();
    const question = { contract: STATUS_CONTRACT, request_id: `request:${crypto.randomUUID()}`, account_id: accountId };
    try {
      const response = await fetch(`${this.origin}${STATUS_PATH}`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), ...(this.ca && { tls: { ca: this.ca } }),
        headers: { authorization: `Bearer ${this.credential}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(question),
      });
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => undefined);
        throw new Error('unexpected status');
      }
      const { state, observed_at, ...echo } = closed(parseStoredJsonStrict(await boundedText(response)),
        ['contract', 'request_id', 'account_id', 'state', 'observed_at']);
      // The echo ties the answer to this question: a copy of another one proves nothing.
      ensure(same(echo, question) && (state === 'active' || state === 'inactive'), 'unavailable');
      ensure(typeof observed_at === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/.test(observed_at), 'unavailable');
      const observedAt = Date.parse(observed_at);
      ensure(observedAt >= asked - STATUS_SKEW_MS && observedAt <= this.now() + STATUS_SKEW_MS, 'unavailable');
      return { active: state === 'active', observedAt };
    } catch {
      // Neither the credential nor the answer may reach a log.
      throw new Refusal('unavailable');
    }
  }
}
