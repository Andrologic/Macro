// Temporary HTTPS peer for the Linux integration test. All identities and
// replies are synthetic. These routes are not a Macro AI protocol proposal.
import { ephemeralCertificate } from './relay';

const tls = ephemeralCertificate();
const access = new Map<string, string>();
const closed = new Set<string>();
const calls = new Set<string>();
// A call named `held` waits here, by space, until the test gives its measure.
const held = new Map<string, (units: number) => void>();
const bothHeld = Promise.withResolvers<void>();
const server = Bun.serve({
  hostname: '127.0.0.1', port: 0, tls, development: false, maxRequestBodySize: 4096,
  idleTimeout: 60,
  async fetch(request) {
    const reject = () => new Response(null, { status: 403 });
    if (request.method !== 'POST') return reject();
    const path = new URL(request.url).pathname;
    const body = await request.json();
    // Commands of the test, not of the service.
    if (path === '/held') {
      await bothHeld.promise;
      return Response.json([...held.keys()].sort());
    }
    if (path === '/release') {
      const answer = held.get(body.space);
      if (!answer) return new Response(null, { status: 404 });
      held.delete(body.space);
      answer(body.units);
      return new Response(null, { status: 204 });
    }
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
    // Closing the access refuses new calls, but lets an admitted one finish.
    const units = body.id !== 'held' ? 3 : await new Promise<number>(resolve => {
      held.set(match[0], resolve);
      if (held.size === 2) bothHeld.resolve();
    });
    return Response.json({ reply: match[0] + '/' + body.id, units });
  },
});
console.log(JSON.stringify([server.port, tls.cert]));
await Bun.stdin.stream().getReader().read();
await server.stop(true);
