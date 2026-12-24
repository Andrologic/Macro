import type { Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { PREFIX, type TestRelay } from './relay';

// The fixture creates the session locally. All subsequent device traffic uses TLS.
export function deviceClient(relay: TestRelay, sessionId: string) {
  const token = relay.deviceToken(sessionId);
  return async function post(route: 'messages' | 'deliveries', message: Wire): Promise<Wire> {
    const response = await fetch(relay.origin + PREFIX + '/device/' + route, {
      method: 'POST', redirect: 'error', tls: { ca: relay.certificate },
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json',
        'x-request-id': message.request_id },
      body: JSON.stringify(message), signal: AbortSignal.timeout(65_000),
    });
    if (response.status !== 200) throw new Error('device exchange failed: ' + response.status);
    return await response.json() as Wire;
  };
}
