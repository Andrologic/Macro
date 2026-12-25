// Check the adapter of `/pilot/v1/me` against the synthetic fixture of the real
// account server, which runs from its own checkout. See README.md.
//   bun services/macro-connect/test/account-check.ts http://127.0.0.1:<port>
// It deletes the account of the fixture, so it only accepts a loopback address
// and the simulated sign-in code.
import { createHash, randomUUID } from 'node:crypto';
import type { Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { ConnectAccountSessions, STATUS_PATH } from '../src/accounts';
import { ensure, isId, newToken } from '../src/protocol';

const origin = process.argv[2] ?? '';
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error('Usage: account-check.ts http://127.0.0.1:<port>');

async function send(method: string, path: string, body?: Wire, token?: string) {
  const request_id = body?.request_id ?? `request:${randomUUID()}`;
  const response = await fetch(`${origin}${path}`, {
    method, redirect: 'error', signal: AbortSignal.timeout(10_000), body: body && JSON.stringify(body),
    headers: { 'x-request-id': request_id, ...(body && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }) },
  });
  const text = await response.text();
  return { status: response.status, body: (text.startsWith('{') ? JSON.parse(text) : null) as Wire };
}
const step = (name: string, valid: unknown) => {
  if (!valid) throw new Error(`Failed: ${name}`);
  console.log(`ok ${name}`);
};

/** Device Flow of docs/macro-pilot/native-transport.md, with GitHub simulated. */
async function signIn(): Promise<string> {
  const claim_secret = newToken();
  const transport_version = '1.0';
  const attempt = (await send('POST', '/pilot/v1/auth/attempts', { transport_version, client_kind: 'desktop', device_label: 'Synthetic desktop',
    claim_challenge: createHash('sha256').update(claim_secret).digest('base64url') })).body;
  if (attempt.user_code !== 'TEST-CODE') throw new Error('Not the synthetic fixture');
  const path = `/pilot/v1/auth/attempts/${attempt.attempt_id}`;
  for (let turn = 0; turn < 5; turn++) {
    await Bun.sleep(attempt.interval * 1_000);
    const { body } = await send('POST', `${path}/poll`, { transport_version }, attempt.poll_secret);
    if (body.status !== 'identified') continue;
    const claimed = await send('POST', `${path}/claim`, { transport_version, account_id: body.account.account_id, claim_secret }, attempt.poll_secret);
    return claimed.body.session_token;
  }
  throw new Error('The simulated sign-in did not finish');
}

const accounts = new ConnectAccountSessions(origin);
const token = await signIn();
const device = await accounts.authenticate(token);
ensure(device, 'unauthorized');
step('an active session gives a device', isId(device.account_id) && isId(device.session_id) && isId(device.device_id));
step('an unknown token gives none', await accounts.authenticate(newToken()) === null);
step(`${STATUS_PATH} is not served`, (await send('POST', STATUS_PATH, {}, token)).status === 404);

const other = await signIn();
const { account_id } = device;
const account = (operation: string, body: Wire, bearer: string) => send('POST', '/pilot/v2/account/requests',
  { contract_version: '2.0', type: 'request', request_id: `request:${randomUUID()}`, account_id, operation, body }, bearer);
for (const bearer of [token, other]) {
  await send('POST', '/pilot/extensions/negotiate', { negotiation_version: '1.0', type: 'negotiate', request_id: `request:${randomUUID()}`, supported_versions: ['2.0'] }, bearer);
}
await account('session.logout', { idempotency_key: `intent:${randomUUID()}` }, other);
step('a closed session gives none, and the other one remains', await accounts.authenticate(other) === null && await accounts.authenticate(token));

const { revision } = (await account('account.get', {}, token)).body.result;
await account('account.delete', { expected_revision: revision, idempotency_key: `intent:${randomUUID()}`, confirmation: 'delete_cloud_account' }, token);
step('a deleted account gives none, like any refused session', await accounts.authenticate(token) === null);
const again = await accounts.authenticate(await signIn());
step('the same person then gets another account_id', again && again.account_id !== account_id);
