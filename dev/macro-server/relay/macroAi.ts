// Temporary HTTPS peer for the Linux integration test. All identities and
// replies are synthetic. These routes are not a Macro AI protocol proposal.
import { ephemeralCertificate } from './relay';

const tls = ephemeralCertificate();
const access = new Map<string, string>();
const closed = new Set<string>();
const calls = new Set<string>();
const server = Bun.serve({
  hostname: '127.0.0.1', port: 0, tls, development: false, maxRequestBodySize: 4096,
  async fetch(request) {
    const reject = () => new Response(null, { status: 403 });
    if (request.method !== 'POST') return reject();
    const path = new URL(request.url).pathname;
    const body = await request.json();
    if (path === '/open' || path === '/close') {
      const id = body.space;
      if (!/^[a-z2-7]{26}$/.test(id) || body.instance !== 'instance-' + id
        || body.account !== 'account-' + id || body.origin !== 'https://relay.example.test') return reject();
      if (path === '/close') {
        access.delete(id);
        closed.add(id);
        return new Response(null, { status: 204 });
      }
      if (closed.has(id)) return reject();
      const token = access.get(id) ?? crypto.randomUUID();
      access.set(id, token);
      return new Response(token);
    }
    const match = [...access].find(([, token]) => request.headers.get('authorization') === 'Bearer ' + token);
    if (!match || path !== '/call' || body.unit !== 'synthetic-unit' || body.maximum < 3) return reject();
    const key = match[0] + '/' + body.id;
    if (calls.has(key)) return new Response(null, { status: 409 });
    calls.add(key);
    return Response.json({ reply: match[0], units: 3 });
  },
});
console.log(JSON.stringify([server.port, tls.cert]));
for await (const _ of Bun.stdin.stream()) break;
await server.stop(true);
