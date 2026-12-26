// Macro Connect with the real account server, from its own built checkout. See README.md.
//   bun services/macro-connect/test/account-check.ts <account service directory> [--nginx /path/to/nginx]
// Everything is started here, on loopback, with a new database, simulated GitHub
// identities and random credentials. No existing account can be reached.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { ConnectAccountSessions, HttpsAccountStatus, STATUS_PATH } from '../src/accounts';
import { serveDeletions } from '../src/deletion-socket';
import { ensure, newToken } from '../src/protocol';
import { Store } from '../src/store';
import type { Login } from './accounts';
import { Gateway } from './gateway';
import { certificate, contract, Harness, id, type Associated } from './support';

const [checkout = '', flag, nginx, desktopFlag, ...providerArgs] = process.argv.slice(2);
if (!checkout || !existsSync(join(checkout, 'ops/pilot-server.mjs')) || !existsSync(join(checkout, '.next')) ||
  (flag !== undefined && (flag !== '--nginx' || !nginx || !existsSync(join(checkout, 'ops/nginx/pilot.conf.example')))) ||
  (desktopFlag !== undefined && desktopFlag !== '--desktop') || ![0, 4].includes(providerArgs.length)) {
  throw new Error('Usage: account-check.ts <directory of the account service, installed and built> [--nginx /path/to/nginx]');
}
if (desktopFlag && (!process.env.MACRO_DESKTOP_TEST_BIN || !process.env.MACRO_SPACE_TEST_BIN ||
  !process.env.DBUS_SESSION_BUS_ADDRESS || process.env.HOME !== tmpdir())) {
  throw new Error('For native Desktop use desktop-native.sh --accounts CHECKOUT NGINX');
}
const directory = mkdtempSync(join(tmpdir(), 'macro-account-check-'));
const file = (name: string) => join(directory, name);
const step = (name: string, valid: unknown) => {
  if (!valid) throw new Error(`Failed: ${name}`);
  console.log(`ok ${name}`);
};
async function until(name: string, condition: () => boolean) {
  const deadline = performance.now() + 20_000;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`Never reached: ${name}`);
    await Bun.sleep(20);
  }
}

// The roles of the proxy of the operator: one public origin, and a separate one
// for the status. Both speak HTTPS and overwrite the forwarding headers.
let accountPort = 0;
const front = (allowed: (path: string) => boolean) => Bun.serve({
  hostname: '127.0.0.1', port: 0, tls: certificate, development: false,
  async fetch(request) {
    const { pathname, search } = new URL(request.url);
    if (!allowed(pathname)) return new Response(null, { status: 404 });
    const headers = new Headers(request.headers);
    const host = new URL(publicOrigin).host;
    for (const [name, value] of Object.entries({ host, 'x-forwarded-host': host, 'x-forwarded-proto': 'https', 'x-forwarded-for': '127.0.0.1' })) headers.set(name, value);
    try {
      const reply = await fetch(`http://127.0.0.1:${accountPort}${pathname}${search}`, { method: request.method, headers, redirect: 'manual', body: request.method === 'POST' ? await request.text() : undefined });
      return new Response(await reply.arrayBuffer(), { status: reply.status, headers: { 'content-type': reply.headers.get('content-type') ?? 'text/plain' } });
    } catch { return new Response(null, { status: 502 }); }
  },
});
const gateway = nginx ? new Gateway(directory, checkout, nginx) : null;
const publicFront = gateway ? null : front(path => path.startsWith('/pilot/'));
const statusFront = gateway ? null : front(path => path === STATUS_PATH);
const publicOrigin = gateway ? gateway.origin : `https://127.0.0.1:${publicFront!.port}`;
const statusOrigin = gateway ? gateway.statusOrigin : `https://127.0.0.1:${statusFront!.port}`;
const statusCa = gateway ? gateway.statusCertificate.cert : certificate.cert;

const credential = newToken();
writeFileSync(file('key'), randomBytes(32).toString('base64url'), { mode: 0o600 });
writeFileSync(file('token'), credential, { mode: 0o600 });
const person = (number: number) => writeFileSync(file('identity'), JSON.stringify({ id: number, login: `synthetic-${number}` }));
person(1);

const connect = gateway ?? new Harness({ authority: { origin: publicOrigin, status: { origin: statusOrigin, credential } } });

// Initially no listener. Then lose the first receipt after the transaction.
const socket = file('deletion.sock');
const mode = (value: 'offline' | 'lost' | 'ok') => writeFileSync(file('mode'), value);
mode(gateway ? 'offline' : 'lost');
writeFileSync(file('calls'), '');
writeFileSync(file('confirm'), `#!/bin/sh
if [ "$#" != 2 ] || [ "$1" != confirm-account-deletion ] || [ "$2" != "$(cat '${file('expected')}')" ]; then
  echo unexpected >> '${file('calls')}'
  exit 1
fi
echo attempt >> '${file('calls')}'
if [ "$(cat '${file('mode')}')" = offline ]; then exit 1; fi
confirm() {
  '${process.execPath}' --no-env-file '${join(import.meta.dir, '../src/deletion-client.ts')}' '${socket}' "$@"
}
if [ "$(cat '${file('mode')}')" = lost ]; then
  confirm "$@" > /dev/null
  exit 1
fi
confirm "$@"
`, { mode: 0o700 });
const calls = () => readFileSync(file('calls'), 'utf8').split('\n').filter(Boolean).length;

let server: ReturnType<typeof Bun.spawn> | undefined;
let output = '';
async function start() {
  output = '';
  const child = Bun.spawn(['node', '--import', 'tsx', '--import', join(import.meta.dir, 'account-github.mjs'), 'ops/pilot-server.mjs'], {
    cwd: checkout, stdout: 'pipe', stderr: 'pipe',
    env: { PATH: process.env.PATH, HOME: directory, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1', PORT: gateway ? String(gateway.accountPort) : '0',
      MACRO_PILOT_ORIGIN: publicOrigin, MACRO_TRUSTED_PROXY_IPS: '127.0.0.1', MACRO_ACCOUNT_DB: file('accounts.sqlite'), MACRO_PILOT_KEY_FILE: file('key'),
      MACRO_CONNECT_STATUS_TOKEN_FILE: file('token'), MACRO_CONNECT_DELETION_COMMAND: file('confirm'),
      GITHUB_OAUTH_CLIENT_ID: 'synthetic', GITHUB_OAUTH_USER_AGENT: 'Macro-tests', MACRO_CHECK_IDENTITY: file('identity') },
  });
  server = child;
  for (const stream of [child.stdout, child.stderr]) void (async () => { for await (const chunk of stream) output += new TextDecoder().decode(chunk); })();
  const port = () => /loopback port (\d+)/.exec(output)?.[1];
  await until('account server ready', () => !!port() || child.exitCode !== null);
  if (!port()) throw new Error('Account server did not start');
  accountPort = Number(port());
}
async function stop(signal: NodeJS.Signals) {
  server?.kill(signal);
  await server?.exited;
}

async function send(method: string, path: string, body?: Wire, token?: string) {
  const request_id = body?.request_id ?? `request:${randomUUID()}`;
  const response = await fetch(`${publicOrigin}${path}`, {
    method, redirect: 'error', signal: AbortSignal.timeout(10_000), body: body && JSON.stringify(body), tls: { ca: certificate.cert },
    headers: { 'x-request-id': request_id, ...(body && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }) },
  } as RequestInit);
  const text = await response.text();
  return { status: response.status, body: (text.startsWith('{') ? JSON.parse(text) : null) as Wire };
}
const accounts = new ConnectAccountSessions(publicOrigin, certificate.cert);
const status = new HttpsAccountStatus(statusOrigin, credential, statusCa);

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

/** The renewal that an instance asks for without Desktop nor mandate. */
async function renew(target: Associated, token: string) {
  const { status, body } = await connect.send(`${target.path}/space-rights`, { contract, applied_through_sequence: 0,
    space_rights: { space_id: target.binding.space_id, rights_generation: target.rights.generation } }, token);
  return status === 200 ? 'renewed' : body.code as string;
}
/** What the instance reads with its own signature, even once revoked. */
async function attestation({ path, binding, key }: Associated, applied = false) {
  const challenge = (await connect.send(`${path}/revocation/challenges`, { contract })).body;
  const { account_id, instance_id, space_id } = binding;
  const subject = { account_id, instance_id, space_id, applied };
  return (await connect.send(`${path}/revocation`, { contract, challenge_id: challenge.challenge_id, subject, include: ['account_deletion'],
    signature: connect.prove(key.privateKey, 'instance-revocation-proof', challenge, subject) })).body;
}
const active = async (accountId: string) => (await status.observe(accountId)).active;
const refused = (answer: Promise<unknown>) => answer.then(() => false, error => error.code === 'unavailable');

let logValid = false;
try {
  await start();
  if (gateway) {
    await gateway.start();
    const discovery = (await gateway.send('')).body;
    step('the public origin announces the contract and both renewal extensions', discovery.contracts.includes(contract) &&
      discovery.extensions.includes('macro-server-space-rights-1') && discovery.extensions.includes('macro-server-space-renewal-1'));
    const internal = await fetch(`${statusOrigin}/pilot/v1/me`, { tls: { ca: statusCa } } as RequestInit);
    step('the private listener does not route user sessions', internal.status === 404);
  }
  const [desktop, other] = await Promise.all([signIn(), signIn()]);
  person(2);
  const neighbour = await signIn();
  person(1);
  const { account_id } = desktop.device;
  step('two sessions of one account, and another account', other.device.account_id === account_id && neighbour.device.account_id !== account_id);
  step('an unknown token gives no device', await accounts.authenticate(newToken()) === null);
  step('the status is active for a known account only', await active(account_id) && !await active(id('account')));
  step('a wrong service credential proves nothing', await refused(new HttpsAccountStatus(statusOrigin, newToken(), statusCa).observe(account_id)));
  step('the public origin does not serve the status', (await send('POST', STATUS_PATH, {}, credential)).status === 404);

  const [mine, theirs] = [await connect.associate(desktop), await connect.associate(neighbour)];
  const [session, theirSession] = [await connect.open(mine), await connect.open(theirs)];
  step('rights are renewed from the real status', await renew(mine, session) === 'renewed');

  if (gateway) {
    // Let Connect, not nginx, end both requests on its normal deadlines.
    const start = performance.now();
    const [idle, unanswered] = await Promise.all([
      gateway.poll(theirs, theirSession).then(reply => ({ ...reply, elapsed: performance.now() - start })),
      gateway.deliver(desktop, gateway.envelope(mine)),
    ]);
    step('the idle poll reached the 25-second relay deadline', idle.status === 204 && idle.elapsed >= 24_000);
    step('the unanswered delivery reached the 60-second relay deadline', performance.now() - start >= 59_000 &&
      unanswered.status === 200 && unanswered.body.outcome === 'refused' &&
      unanswered.body.code === 'instance_offline' && unanswered.body.contract === contract);
  }

  await account(other, 'session.logout');
  step('a closed session gives no device', await accounts.authenticate(other.token) === null && await accounts.authenticate(desktop.token));
  await account(desktop, 'sessions.revoke_all');
  step('every session of the account is now refused', await accounts.authenticate(desktop.token) === null);
  step('yet the account is active and its rights are renewed', await active(account_id) && await renew(mine, session) === 'renewed');
  const reader = new Store(connect.database);
  let listener: Awaited<ReturnType<typeof serveDeletions>> | undefined;
  try {
    step('no deletion was sent and nothing was withdrawn', calls() === 0 && !reader.isWithdrawn(account_id) && (await attestation(mine)).state === 'active');

    const again = await signIn();
    step('signing in again keeps the account', again.device.account_id === account_id);
    writeFileSync(file('expected'), account_id);
    const deletion = await account(again, 'account.delete', { confirmation: 'delete_cloud_account' });
    // Deletion ends the caller's own session. The 401 alone proves nothing.
    step('the deletion ends the session, status and renewal at once', deletion.status === 401 &&
      !await active(account_id) && await renew(mine, session) === 'forbidden');
    await until('first attempt', () => calls() > 0 && output.includes('"status":"retry"'));
    step('a failed transmission withdraws nothing', !reader.isWithdrawn(account_id) && (await attestation(mine)).account_deleted_at === null);

    await stop('SIGKILL');
    step('without the account service, no proof', await refused(status.observe(account_id)));
    if (gateway) step('a status outage cannot renew the other account', await renew(theirs, theirSession) === 'unavailable');
    if (gateway) mode('lost');
    else listener = await serveDeletions(socket, reader);
    await start();
    await until('confirmation without its answer', () => reader.deletionConfirmedAt(account_id) !== null && output.includes('"status":"retry"'));
    const first = await attestation(mine);
    step('after a crash, the deletion reaches Connect and is attested', first.state === 'revoked' && first.account_deleted_at && first.revoked_at);
    const acknowledgement = await attestation(mine, true);
    step('the instance signs its withdrawal separately', first.acknowledged_at === null && acknowledgement.acknowledged_at);
    mode('ok');
    await until('confirmation', () => output.includes('"status":"confirmed"'));
    const { observed_at: _, challenge_id: __, ...last } = await attestation(mine);
    step('the repetition keeps the first dates', last.account_deleted_at === first.account_deleted_at && last.revoked_at === first.revoked_at && last.acknowledged_at === acknowledgement.acknowledged_at);
    step('only the deleted account was sent', !readFileSync(file('calls'), 'utf8').includes('unexpected') && reader.deletionConfirmedAt(neighbour.device.account_id) === null);
    step('the instance has lost its session', await renew(mine, session) === 'unauthorized');

    const total = calls();
    await stop('SIGTERM');
    if (gateway) {
      await gateway.restart();
      const after = await attestation(mine);
      step('the production relay keeps the withdrawal and signed acknowledgement after restart',
        after.account_deleted_at === first.account_deleted_at && after.revoked_at === first.revoked_at &&
        after.acknowledged_at === acknowledgement.acknowledged_at);
    }
    await start();
    const fresh = await signIn();
    step('nothing is sent again after a restart', calls() === total);
    step('the same person gets another account', fresh.device.account_id !== account_id && await active(fresh.device.account_id));
    const next = await connect.associate(fresh);
    step('which can associate a server', await renew(next, await connect.open(next)) === 'renewed');
    step('the other account kept its rights', await renew(theirs, theirSession) === 'renewed' && !reader.isWithdrawn(neighbour.device.account_id));
    if (desktopFlag) {
      const { nativeJourney } = await import('../../../dev/macro-server/system-test/connect-native');
      const root = mkdtempSync(file('desktop-'));
      const providers = await nativeJourney(root, publicOrigin, { accountId: fresh.device.account_id }, { ca: certificate.cert }, providerArgs);
      step(`Desktop signed in, recovered the association and read both reports from two ${providers} providers through nginx`,
        providers === (providerArgs.length ? 'local' : 'simulated'));
    }
  } finally { await listener?.stop(true); reader.close(); }
} finally {
  await stop('SIGTERM');
  await connect.stop();
  await Promise.all([publicFront?.stop(true), statusFront?.stop(true)]);
  try {
    if (gateway && existsSync(file('logs/macro-services.log'))) logValid = gateway.validLog();
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
if (gateway) step('the proxy used aggregate fields and allowed normal traffic', logValid);
step('Connect reported no unexpected failure', connect.failures.length === 0);
