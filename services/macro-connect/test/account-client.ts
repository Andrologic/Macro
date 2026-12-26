// Device flow of the disposable account service, used directly and in the offline VM.
import { createHash, randomUUID } from 'node:crypto';
import type { Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { ConnectAccountSessions } from '../src/accounts';
import { ensure, newToken } from '../src/protocol';
import type { Login } from './accounts';

export function accountClient(publicOrigin: string, ca: string) {
  async function send(method: string, path: string, body?: Wire, token?: string) {
    const request_id = body?.request_id ?? `request:${randomUUID()}`;
    const response = await fetch(`${publicOrigin}${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(10_000), body: body && JSON.stringify(body), tls: { ca },
      headers: { 'x-request-id': request_id, ...(body && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }) },
    } as RequestInit);
    const text = await response.text();
    return { status: response.status, body: (text.startsWith('{') ? JSON.parse(text) : null) as Wire };
  }
  const accounts = new ConnectAccountSessions(publicOrigin, ca);

  /** Device Flow of docs/macro-pilot/native-transport.md, then the reading of `/me`. */
  async function signIn(): Promise<Login> {
    const claim_secret = newToken();
    const transport_version = '1.0';
    const attempt = (await send('POST', '/pilot/v1/auth/attempts', { transport_version, client_kind: 'desktop', device_label: 'Synthetic desktop',
      claim_challenge: createHash('sha256').update(claim_secret).digest('base64url') })).body;
    if (attempt.user_code !== 'TEST-CODE') throw new Error('GitHub is not simulated');
    const path = `/pilot/v1/auth/attempts/${attempt.attempt_id}`;
    for (let turn = 0; turn < 5; turn++) {
      await Bun.sleep(attempt.interval * 1_000);
      const { body } = await send('POST', `${path}/poll`, { transport_version }, attempt.poll_secret);
      if (body.status !== 'identified') continue;
      const claimed = await send('POST', `${path}/claim`, { transport_version, account_id: body.account.account_id, claim_secret }, attempt.poll_secret);
      const token = claimed.body.session_token as string;
      const device = await accounts.authenticate(token);
      ensure(device, 'unauthorized');
      return { token, device };
    }
    throw new Error('The simulated sign-in did not finish');
  }
  async function account({ token, device }: Login, operation: string, body: Wire = {}) {
    await send('POST', '/pilot/extensions/negotiate', { negotiation_version: '1.0', type: 'negotiate', request_id: `request:${randomUUID()}`, supported_versions: ['2.0'] }, token);
    const request = (name: string, content: Wire) => send('POST', '/pilot/v2/account/requests',
      { contract_version: '2.0', type: 'request', request_id: `request:${randomUUID()}`, account_id: device.account_id, operation: name, body: content }, token);
    const change = { idempotency_key: `intent:${randomUUID()}`, ...body };
    if (operation === 'session.logout') return request(operation, change);
    return request(operation, { ...change, expected_revision: (await request('account.get', {})).body.result.revision });
  }

  return { send, accounts, signIn, account };
}
