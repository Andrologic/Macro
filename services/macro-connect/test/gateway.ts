// Optional Linux exercise of the actual proxy and the two separate entry points.
// Only ephemeral loopback ports. No system configuration, services or keys.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ephemeralCertificate } from '../../../dev/macro-server/relay/certificate';
import { freePort } from './accounts';
import { certificate, RelayPeer } from './support';

const local = '127.0.0.1';
const endpoint = (port: number) => `https://${local}:${port}`;
const read = (file: string) => readFileSync(file, 'utf8');

export class Gateway extends RelayPeer {
  readonly now = Date.now;
  readonly failures: string[] = [];
  readonly origin: string;
  readonly statusOrigin: string;
  readonly statusCertificate = ephemeralCertificate();
  readonly database: string;
  readonly accountPort: number;
  private readonly relayPort: number;
  private readonly nginx: string[];
  private proxy?: ReturnType<Gateway['spawn']>;
  private relay?: ReturnType<Gateway['spawn']>;

  constructor(private readonly directory: string, checkout: string, nginx: string) {
    super();
    const [http, https, status, relay, accounts] = Array.from({ length: 5 }, freePort);
    if (new Set([http, https, status, relay, accounts]).size !== 5) throw new Error('Try again with distinct ports');
    this.origin = endpoint(https);
    this.statusOrigin = endpoint(status);
    this.relayPort = relay;
    this.accountPort = accounts;
    this.database = join(directory, 'connect.db');

    // Take the routing rules from the same checkout as the Node process.
    // Replace both virtual hosts, certificate paths and loopback ports only.
    const ports: Record<string, number> = { 8080: http, 8443: https, 8444: status, 8787: relay, 3000: accounts };
    const routing = read(join(checkout, 'ops/nginx/pilot.conf.example'))
      .replaceAll('pilot.example.invalid', local)
      .replaceAll('accounts.internal.example.invalid', local)
      .replaceAll('/REPLACE_WITH_CERTIFICATE_CHAIN.pem', 'public.pem')
      .replaceAll('/REPLACE_WITH_PRIVATE_KEY.pem', 'public.key')
      .replaceAll('/REPLACE_WITH_INTERNAL_CERTIFICATE_CHAIN.pem', 'internal.pem')
      .replaceAll('/REPLACE_WITH_INTERNAL_PRIVATE_KEY.pem', 'internal.key')
      .replace(/\b(8080|8443|8444|8787|3000)\b/g, port => String(ports[port]));
    const write = (name: string, contents: string) => writeFileSync(join(directory, name), contents, { mode: 0o600 });
    mkdirSync(join(directory, 'logs'), { mode: 0o700 });
    write('public.pem', certificate.cert);
    write('public.key', certificate.key);
    write('internal.pem', this.statusCertificate.cert);
    write('internal.key', this.statusCertificate.key);
    write('gateway.conf', `
daemon off;
worker_processes 1;
pid gateway.pid;
events {}
http {
  client_body_temp_path body;
  proxy_temp_path proxy;
  fastcgi_temp_path fastcgi;
  scgi_temp_path scgi;
  uwsgi_temp_path uwsgi;
  ${read(join(import.meta.dir, '../ops/edge.conf'))}
  ${routing}
}`);
    this.nginx = [nginx, '-p', directory + '/', '-e', 'stderr', '-c', 'gateway.conf'];
  }

  private spawn(command: string[], env: Record<string, string> = {}) {
    return Bun.spawn(command, {
      cwd: this.directory, env: { PATH: process.env.PATH, HOME: this.directory, ...env },
      stdout: 'pipe', stderr: 'pipe',
    });
  }

  async start() {
    const check = this.spawn([...this.nginx, '-t']);
    if (await check.exited !== 0) throw new Error(`nginx -t: ${await new Response(check.stderr).text()}`);
    this.proxy = this.spawn(this.nginx);
    await this.startRelay();
  }

  private async startRelay() {
    const relay = this.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../src/main.ts')], {
      MACRO_CONNECT_MODE: 'production',
      MACRO_CONNECT_ORIGIN: this.origin,
      MACRO_CONNECT_ACCOUNT_ORIGIN: this.origin,
      MACRO_CONNECT_ACCOUNT_CA: join(this.directory, 'public.pem'),
      MACRO_CONNECT_ACCOUNT_STATUS_ORIGIN: this.statusOrigin,
      MACRO_CONNECT_ACCOUNT_STATUS_CA: join(this.directory, 'internal.pem'),
      MACRO_CONNECT_ACCOUNT_STATUS_TOKEN_FILE: join(this.directory, 'token'),
      MACRO_CONNECT_DATABASE: this.database,
      MACRO_CONNECT_DELETION_SOCKET: join(this.directory, 'deletion.sock'),
      MACRO_CONNECT_PORT: String(this.relayPort),
    });
    this.relay = relay;
    // Do not generate spurious 502 responses while the relay opens its database.
    const reader = relay.stdout.getReader();
    const timer = setTimeout(() => relay.kill('SIGTERM'), 10_000);
    try {
      const { done } = await reader.read();
      if (done) throw new Error('Macro Connect exited before signalling readiness');
    } finally {
      clearTimeout(timer);
      reader.releaseLock();
    }
    const deadline = performance.now() + 10_000;
    while (performance.now() < deadline && relay.exitCode === null && this.proxy?.exitCode === null) {
      try {
        if ((await this.send('')).status === 200) return;
      } catch { /* A missing upstream or listener is expected during startup. */ }
      await Bun.sleep(50);
    }
    throw new Error('The local HTTPS gateway or relay did not start');
  }

  private async stopRelay() {
    if (!this.relay) return;
    this.relay.kill('SIGTERM');
    if (await this.relay.exited !== 0 || (await new Response(this.relay.stderr).text()).length) {
      this.failures.push('Unexpected relay exit or diagnostic');
    }
    this.relay = undefined;
  }

  async restart() {
    await this.stopRelay();
    await this.startRelay();
  }

  async stop() {
    await this.stopRelay();
    if (!this.proxy) return;
    this.proxy.kill('SIGTERM');
    if (await this.proxy.exited !== 0) this.failures.push('Unexpected proxy exit');
    this.proxy = undefined;
  }

  validLog() {
    const lines = read(join(this.directory, 'logs/macro-services.log')).trim().split('\n');
    if (!lines.every(line => /^[0-9T:+-]+ (accounts|connect|status) [1-5]\d\d \d+\.\d+$/.test(line))) return false;
    const counts = new Map<string, number>();
    for (const line of lines) {
      const [, service, status] = line.split(' ');
      const key = `${service} ${status}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const throttled = [...counts.keys()].some(key => key.endsWith(' 429'));
    if (throttled) console.error('Gateway throttled the test', Object.fromEntries(counts));
    return !throttled && ['accounts', 'connect', 'status'].every(service => counts.has(`${service} 200`));
  }
}
