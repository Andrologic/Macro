import { expect, test } from 'bun:test';
import { chmodSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readConfig } from '../src/config';
import { serveDeletions } from '../src/deletion-socket';
import { Store } from '../src/store';
import { certificate, Harness, id } from './support';

const source = join(import.meta.dir, '../src');

test('only the dedicated socket accepts a deletion, and only in a protected directory', async () => {
  const connect = new Harness();
  const store = new Store(connect.database);
  const directory = join(connect.directory, 'run');
  mkdirSync(directory);
  const unix = join(directory, 'deletion.sock');
  let listener: Awaited<ReturnType<typeof serveDeletions>> | undefined;
  try {
    chmodSync(directory, 0o770);
    await expect(serveDeletions(unix, store)).rejects.toThrow('Unsafe');
    chmodSync(directory, 0o750);
    listener = await serveDeletions(unix, store);
    expect(statSync(unix).mode & 0o777).toBe(0o660);
    expect(statSync(unix).gid).toBe(statSync(directory).gid);
    await expect(serveDeletions(unix, store)).rejects.toThrow('in use');
    const account = id('account');
    const send = async (command: string, body: string) =>
      (await fetch(`http://localhost/${command}`, { unix, method: 'POST', body })).status;
    expect(await send('withdraw-account', account)).toBe(404);
    expect(await send('confirm-account-deletion', account + '\n')).toBe(400);
    expect((await connect.send('/confirm-account-deletion', { account_id: account })).status).toBe(404);
    expect(store.isWithdrawn(account)).toBe(false);
    expect(await send('confirm-account-deletion', account)).toBe(200);
    expect(store.deletionConfirmedAt(account)).toBeNumber();
  } finally {
    await listener?.stop(true);
    store.close();
    await connect.stop();
  }
});

test('production requires status and deletion, preserves committed receipts across SIGKILL and accepts retries', async () => {
  const connect = new Harness();
  const file = (name: string) => join(connect.directory, name);
  const unix = file('deletion.sock');
  const account = id('account');
  const command = 'confirm-account-deletion';
  const client = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, join(source, 'deletion-client.ts'), unix, ...args], { stdout: 'pipe', stderr: 'pipe' });
    const [code, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(error).not.toContain(account);
    return { code, output };
  };
  const env = {
    MACRO_CONNECT_MODE: 'production', MACRO_CONNECT_DATABASE: connect.database, MACRO_CONNECT_PORT: String(connect.port),
    MACRO_CONNECT_ORIGIN: connect.origin, MACRO_CONNECT_ACCOUNT_ORIGIN: connect.accounts.origin,
    MACRO_CONNECT_ACCOUNT_STATUS_ORIGIN: connect.status.origin, MACRO_CONNECT_ACCOUNT_STATUS_TOKEN_FILE: file('token'),
    MACRO_CONNECT_DELETION_SOCKET: unix, MACRO_CONNECT_TLS_CERT: file('cert'), MACRO_CONNECT_TLS_KEY: file('key'),
  };
  let relay: ReturnType<typeof Bun.spawn> | undefined;
  async function start() {
    const child = Bun.spawn([process.execPath, join(source, 'main.ts')], { env, stdout: 'pipe', stderr: 'pipe' });
    relay = child;
    const ready = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(ready.value)).toContain(`port ${connect.port}`);
  }
  const store = new Store(connect.database);
  try {
    writeFileSync(file('token'), connect.status.credential, { mode: 0o600 });
    writeFileSync(file('cert'), certificate.cert);
    writeFileSync(file('key'), certificate.key);
    expect(() => readConfig({ ...env, MACRO_CONNECT_MODE: 'prod' })).toThrow('MODE');
    expect(() => readConfig({ ...env, MACRO_CONNECT_ACCOUNT_STATUS_ORIGIN: undefined, MACRO_CONNECT_ACCOUNT_STATUS_TOKEN_FILE: undefined })).toThrow('status');
    for (const path of [undefined, 'relative', '/' + 'x'.repeat(107)]) {
      expect(() => readConfig({ ...env, MACRO_CONNECT_DELETION_SOCKET: path })).toThrow('SOCKET');
    }
    const target = await connect.associate(connect.accounts.open(account));
    const token = await connect.open(target);
    await connect.halt();
    await start();
    expect((await connect.send('')).body.extensions).toContain('macro-server-space-renewal-1');
    expect(await client('withdraw-account', account)).toEqual({ code: 1, output: '' });
    expect(await client(command, account, 'extra')).toEqual({ code: 1, output: '' });
    expect(store.isWithdrawn(account)).toBe(false);
    const first = await client(command, account);
    expect(first.code).toBe(0);
    const confirmed = store.deletionConfirmedAt(account)!;
    const date = new Date(confirmed).toISOString();
    expect(JSON.parse(first.output)).toEqual({ account_id: account, withdrawn_at: date,
      instances: [{ instance_id: target.binding.instance_id, revoked_at: date, acknowledged_at: null }] });
    relay!.kill('SIGKILL');
    await relay!.exited;
    expect(await client(command, account)).toEqual({ code: 1, output: '' });
    await start();
    expect((await connect.poll(target, token)).status).toBe(401);
    expect(await client(command, account)).toEqual(first);
    expect(store.deletionConfirmedAt(account)).toBe(confirmed);
    const unknown = id('account');
    expect(JSON.parse((await client(command, unknown)).output)).toEqual({ account_id: unknown, withdrawn_at: expect.any(String), instances: [] });
  } finally {
    relay?.kill('SIGTERM');
    await relay?.exited;
    store.close();
    await connect.stop();
  }
}, 20_000);
