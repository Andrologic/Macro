import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chmodSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readConfig } from '../src/config';
import { Store } from '../src/store';
import { certificate, contract, Harness, id } from './support';

const source = join(import.meta.dir, '../src');
let connect: Harness;
beforeEach(() => { connect = new Harness(); });
afterEach(() => connect.stop());

test('only an exact and active session of the account service opens an access', async () => {
  const login = connect.accounts.open();
  const request = { contract, type: 'request', request_id: id('request'), account_id: login.device.account_id, operation: 'association.read', body: { association_id: id('association') } };
  const status = async (token = login.token) => (await connect.send('/device/messages', request, token)).status;
  expect(await status()).toBe(200);
  expect(new Set(connect.accounts.requests)).toEqual(new Set(['GET /pilot/v1/me']));
  const asked = connect.accounts.requests.length;
  // Neither a public identifier nor a missing token is even sent there.
  expect(await status(login.device.session_id)).toBe(401);
  expect((await connect.send('/device/messages', request)).status).toBe(401);
  expect(connect.accounts.requests.length).toBe(asked);
  expect(await status('A'.repeat(43))).toBe(401);
  expect((await connect.send('/device/messages', { ...request, account_id: id('account') }, login.token)).status).toBe(404);
  expect((await connect.send('/device/messages', request, login.token, { headers: { 'x-request-id': id('request') } })).status).toBe(400);

  const session = connect.accounts.sessions.get(login.token)!;
  const answer = (change: object, sessionChange: object = {}) => {
    connect.accounts.override = () => Response.json({ transport_version: '1.0', ...session, device_session: { ...session.device_session, ...sessionChange }, ...change });
    return status();
  };
  expect(await answer({})).toBe(200);
  expect(await answer({}, { state: 'revoked', revoked_at: new Date().toISOString() })).toBe(401);
  expect(await answer({}, { expires_at: new Date(Date.now() - 1).toISOString() })).toBe(401);
  // An answer that cannot be trusted is an outage, never an identity.
  expect(await answer({}, { ref: { ...session.device_session.ref, account_id: 'account:github:2' } })).toBe(503);
  expect(await answer({ account: { account_id: login.device.account_id } })).toBe(503);
  expect(await answer({ transport_version: '2.0' })).toBe(503);
  expect(await answer({ padding: 'x'.repeat(70_000) })).toBe(503);
  connect.accounts.override = () => Response.redirect('https://127.0.0.1:1/', 302);
  expect(await status()).toBe(503);
  expect(connect.failures).toEqual([]);
});

test('unknown routes, contracts and shapes are refused', async () => {
  for (const path of ['/', '/offers/', '/instances/short/sessions', '/instances/instance%2f01/sessions', '/offers/challenges?x=1']) {
    expect((await connect.send(path, { contract })).status).toBe(404);
  }
  expect((await connect.send('/offers/challenges')).status).toBe(404);
  expect((await connect.send('/offers/challenges', { contract: 'macro-server-2' })).body.code).toBe('unsupported_version');
  expect((await connect.send('/offers/challenges', { contract, text: 'sign me' })).status).toBe(400);
  expect((await connect.send('/offers/challenges', `{"contract":"${contract}","contract":"${contract}"}`)).status).toBe(400);
  const large = await fetch(`${connect.origin}/pilot/v2/macro-server/offers/challenges`, { method: 'POST', body: ' '.repeat(270_337), tls: { ca: connect.certificate } });
  expect(large.status).toBe(413);
});

test('the operator revokes an instance or withdraws an account while the service runs', async () => {
  const admin = async (...args: string[]) => {
    const child = Bun.spawn(['bun', join(source, 'admin.ts'), ...args], { env: { ...process.env, MACRO_CONNECT_DATABASE: connect.database }, stdout: 'pipe', stderr: 'pipe' });
    return { output: await new Response(child.stdout).text(), code: await child.exited };
  };
  const [alice, bruno] = [await connect.associate(), await connect.associate()];
  const [first, second] = [await connect.open(alice), await connect.open(bruno)];
  expect((await admin('instances')).output.trim().split('\n')).toHaveLength(2);
  expect((await admin('revoke-instance', alice.binding.instance_id)).code).toBe(0);
  expect((await connect.poll(alice, first)).status).toBe(401);
  expect((await connect.send(`${alice.path}/sessions`, await connect.sessionProof(alice, id('generation')))).status).toBe(401);
  expect((await connect.deliver(alice.login, connect.envelope(alice))).status).toBe(404);

  const withdrawal = await admin('withdraw-account', bruno.binding.account_id);
  expect(withdrawal.code).toBe(0);
  const { withdrawn_at } = JSON.parse(withdrawal.output);
  expect(JSON.parse(withdrawal.output)).toEqual({ account_id: bruno.binding.account_id, withdrawn_at: expect.any(String),
    instances: [{ instance_id: bruno.binding.instance_id, revoked_at: withdrawn_at, acknowledged_at: null }] });
  // The caller may have lost the answer: repeating changes nothing.
  expect(await admin('withdraw-account', bruno.binding.account_id)).toEqual(withdrawal);
  const reader = new Store(connect.database);
  try {
    expect(reader.deletionConfirmedAt(bruno.binding.account_id)).toBeNull();
    expect(await admin('confirm-account-deletion', bruno.binding.account_id)).toEqual(withdrawal);
    expect(reader.deletionConfirmedAt(bruno.binding.account_id)).toBeNumber();
  } finally { reader.close(); }
  expect((await connect.deliver(bruno.login, connect.envelope(bruno))).status).toBe(401);
  const validate = connect.request(bruno, 'mandate.validate', { mandate_id: id('mandate'), mandate_revision: 1, deployment_id: id('deployment'),
    deployment_revision: 1, plan_sha256: 'a'.repeat(64), applied_through_sequence: 0 });
  expect((await connect.send(`${bruno.path}/messages`, validate, second)).status).toBe(401);
  expect((await admin('revoke-instance', id('instance'))).code).toBe(1);
  expect((await admin('open-session', id('account'))).code).toBe(1);
  await connect.restart();
  expect((await connect.poll(alice, first)).status).toBe(401);
});

test('the database holds no token, link secret or envelope, and belongs to one process and origin', async () => {
  const target = await connect.associate();
  const token = await connect.open(target);
  const envelope = connect.envelope(target, { expires_at: new Date(Date.now() + 300).toISOString() });
  await connect.deliver(target.login, envelope);
  const stored = connect.dump();
  expect(stored).toContain(target.binding.instance_id);
  for (const secret of [target.token, token, target.offerToken, target.secret, envelope.ciphertext]) expect(stored).not.toContain(secret);

  const origins = { origin: connect.origin, accountOrigin: connect.accounts.origin };
  expect(() => new Store(connect.database, origins)).toThrow('another Macro Connect process');
  await connect.halt();
  expect(() => new Store(connect.database, { ...origins, accountOrigin: 'https://other.example' })).toThrow('another relay or account origin');
  expect(() => new Store(join(connect.directory, 'missing.db'))).toThrow();
});

test('the program starts from its configuration alone and stops cleanly', async () => {
  const paths = { cert: join(connect.directory, 'cert'), key: join(connect.directory, 'key') };
  writeFileSync(paths.cert, certificate.cert);
  writeFileSync(paths.key, certificate.key);
  const complete = {
    MACRO_CONNECT_ORIGIN: 'https://connect.example', MACRO_CONNECT_ACCOUNT_ORIGIN: connect.accounts.origin, MACRO_CONNECT_ACCOUNT_CA: paths.cert,
    MACRO_CONNECT_DATABASE: join(connect.directory, 'program.db'), MACRO_CONNECT_TLS_CERT: paths.cert, MACRO_CONNECT_TLS_KEY: paths.key,
  };
  for (const name of ['MACRO_CONNECT_ORIGIN', 'MACRO_CONNECT_ACCOUNT_ORIGIN', 'MACRO_CONNECT_DATABASE', 'MACRO_CONNECT_TLS_KEY']) {
    expect(() => readConfig({ ...complete, [name]: undefined })).toThrow(name);
  }
  expect(() => readConfig({ ...complete, MACRO_CONNECT_ACCOUNT_ORIGIN: 'http://127.0.0.1' })).toThrow('HTTPS');
  expect(() => readConfig({ ...complete, MACRO_CONNECT_ORIGIN: 'https://connect.example/' })).toThrow('HTTPS');
  expect(() => readConfig({ ...complete, MACRO_CONNECT_HOST: '0.0.0.0', MACRO_CONNECT_TLS_CERT: undefined, MACRO_CONNECT_TLS_KEY: undefined })).toThrow('loopback');

  // Half of an account status source is a mistake, not an absent source.
  const secret = join(connect.directory, 'status-token');
  const status = { MACRO_CONNECT_ACCOUNT_STATUS_ORIGIN: connect.status.origin, MACRO_CONNECT_ACCOUNT_STATUS_TOKEN_FILE: secret, MACRO_CONNECT_ACCOUNT_STATUS_CA: paths.cert };
  writeFileSync(secret, `${connect.status.credential}\n`, { mode: 0o600 });
  expect(readConfig(complete).accountStatus).toBeUndefined();
  expect(readConfig({ ...complete, ...status }).accountStatus).toEqual({ origin: connect.status.origin, credential: connect.status.credential, ca: certificate.cert });
  for (const name of ['MACRO_CONNECT_ACCOUNT_STATUS_ORIGIN', 'MACRO_CONNECT_ACCOUNT_STATUS_TOKEN_FILE']) {
    expect(() => readConfig({ ...complete, ...status, [name]: undefined })).toThrow('go together');
  }
  expect(() => readConfig({ ...complete, ...status, MACRO_CONNECT_ACCOUNT_STATUS_ORIGIN: 'http://127.0.0.1' })).toThrow('HTTPS');
  chmodSync(secret, 0o604);
  expect(() => readConfig({ ...complete, ...status })).toThrow('other users');
  chmodSync(secret, 0o600);
  writeFileSync(secret, 'short');
  expect(() => readConfig({ ...complete, ...status })).toThrow('32 random bytes');
  writeFileSync(secret, connect.status.credential);

  const port = connect.port;
  await connect.halt();
  const child = Bun.spawn(['bun', join(source, 'main.ts')], { env: { PATH: process.env.PATH, ...complete, MACRO_CONNECT_PORT: String(port) }, stdout: 'pipe', stderr: 'pipe' });
  const reader = child.stdout.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain(`port ${port}`);
  expect((await connect.send('')).body).toEqual({ contracts: [contract], extensions: ['macro-server-account-deletion-1', 'macro-server-device-rights-1'] });
  const login = connect.accounts.open();
  const read = { contract, type: 'request', request_id: id('request'), account_id: login.device.account_id, operation: 'association.read', body: { association_id: id('association') } };
  expect((await connect.message(login, read)).body.code).toBe('not_found');
  child.kill('SIGTERM');
  expect(await child.exited).toBe(0);
  expect(await new Response(child.stderr).text()).toBe('');

  const informed = Bun.spawn(['bun', join(source, 'main.ts')], { env: { PATH: process.env.PATH, ...complete, ...status, MACRO_CONNECT_PORT: String(port) }, stdout: 'pipe', stderr: 'pipe' });
  const output = informed.stdout.getReader();
  const started = new TextDecoder().decode((await output.read()).value);
  expect(started).toContain(`port ${port}`);
  expect(started).not.toContain(connect.status.credential);
  expect((await connect.send('')).body.extensions).toEqual(['macro-server-account-deletion-1', 'macro-server-device-rights-1', 'macro-server-space-rights-1', 'macro-server-space-renewal-1']);
  informed.kill('SIGTERM');
  expect(await informed.exited).toBe(0);
}, 20_000); // Two starts of the program.

test('the service never imports the test relay or a fixture', () => {
  for (const file of readdirSync(source)) {
    const imports = [...readFileSync(join(source, file), 'utf8').matchAll(/from '([^']+)'/g)].map(match => match[1]);
    for (const path of imports) expect(path).not.toMatch(/dev\/|fixtures|test/);
  }
});
