// Synthetic account service: a separate HTTPS server that only knows `/me`. It
// answers as docs/macro-pilot/native-transport.md describes, for the service and
// for the client of Desktop.
import { randomUUID } from 'node:crypto';
import type { Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { STATUS_CONTRACT, STATUS_PATH } from '../src/accounts';
import { iso, newToken, type Device } from '../src/protocol';

export class SyntheticAccounts {
  readonly sessions = new Map<string, { account: Wire; device_session: Wire }>();
  /** Replaces the next answers. */
  override: (() => Response | Promise<Response>) | null = null;
  readonly requests: string[] = [];
  private readonly server: ReturnType<typeof Bun.serve>;
  readonly origin: string;

  constructor(tls: { key: string; cert: string }) {
    this.server = Bun.serve({ hostname: '127.0.0.1', port: 0, tls, fetch: request => this.answer(request) });
    this.origin = `https://127.0.0.1:${this.server.port}`;
  }

  private answer(request: Request) {
    const { pathname } = new URL(request.url);
    this.requests.push(`${request.method} ${pathname}`);
    if (this.override) return this.override();
    const request_id = request.headers.get('x-request-id') ?? `request:${randomUUID()}`;
    const headers = { 'x-request-id': request_id, 'cache-control': 'no-store' };
    const refuse = (status: number, code: string) => Response.json({ contract_version: '1.0', type: 'error', request_id,
      error: { code, message: 'Refused', retryable: false } }, { status, headers });
    if (request.method !== 'GET' || pathname !== '/pilot/v1/me') return refuse(404, 'not_found');
    const session = this.sessions.get(request.headers.get('authorization')?.slice(7) ?? '');
    return session ? Response.json({ transport_version: '1.0', ...session }, { headers }) : refuse(401, 'session_revoked');
  }

  open(account_id = `account:github:${Math.floor(Math.random() * 1e9)}`) {
    const device: Device = { account_id, session_id: `session-${randomUUID()}`, device_id: `device-${randomUUID()}` };
    const token = newToken();
    this.sessions.set(token, {
      account: { contract_version: '1.0', type: 'account', account_id, identity: { provider: 'github', subject: '1', login: 'octocat' }, revision: 1 },
      device_session: { contract_version: '1.0', type: 'device_session', ref: { type: 'session', account_id, session_id: device.session_id },
        device_id: device.device_id, state: 'active', issued_at: iso(Date.now() - 1_000), expires_at: iso(Date.now() + 86_400_000), revision: 1 },
    });
    return { device, token };
  }
  stop() { return this.server.stop(true); }
}
/** Synthetic authority on the accounts, on its own origin. It knows no device and
 * answers `macro-account-status-1` to the bearer of its credential alone. */
export class SyntheticAccountStatus {
  readonly credential = newToken();
  readonly states = new Map<string, 'active' | 'inactive'>();
  /** Accounts asked about, one entry for each authenticated question. */
  readonly questions: string[] = [];
  refused = 0;
  /** Replaces the next answers. It receives the correct one. */
  override: ((answer: Wire) => Response | Promise<Response>) | null = null;
  private readonly server: ReturnType<typeof Bun.serve>;
  readonly origin: string;

  constructor(tls: { key: string; cert: string }, private readonly now: () => number) {
    this.server = Bun.serve({ hostname: '127.0.0.1', port: 0, tls, fetch: request => this.answer(request) });
    this.origin = `https://127.0.0.1:${this.server.port}`;
  }
  private async answer(request: Request) {
    if (request.headers.get('authorization') !== `Bearer ${this.credential}`) {
      this.refused++;
      return new Response(null, { status: 401 });
    }
    const { contract, request_id, account_id, ...rest } = await request.json() as Wire;
    if (request.method !== 'POST' || new URL(request.url).pathname !== STATUS_PATH || contract !== STATUS_CONTRACT || Object.keys(rest).length) {
      return new Response(null, { status: 400 });
    }
    this.questions.push(account_id);
    // An account that this authority does not know is not active.
    const answer = { contract, request_id, account_id, state: this.states.get(account_id) ?? 'inactive', observed_at: iso(this.now()) };
    return this.override ? this.override(answer) : Response.json(answer);
  }
  stop() { return this.server.stop(true); }
}
export type Login = ReturnType<SyntheticAccounts['open']>;

// Keep every socket bound until the last allocation. The OS may immediately
// reassign a released port to another listener from the same gateway.
export function freePorts(count: number) {
  const probes: ReturnType<typeof Bun.serve>[] = [];
  try {
    for (let i = 0; i < count; i++) {
      probes.push(Bun.serve({ hostname: '127.0.0.1', port: 0, reusePort: false, fetch: () => new Response() }));
    }
    return probes.map(probe => probe.port!);
  } finally {
    for (const probe of probes) void probe.stop(true);
  }
}

export const freePort = () => freePorts(1)[0];
