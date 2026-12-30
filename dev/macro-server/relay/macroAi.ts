// Temporary HTTPS peer for the Linux integration test. All identities and
// replies are synthetic. These routes are not a Macro AI protocol proposal.
import { ephemeralCertificate } from './certificate';

const tls = ephemeralCertificate();
const access = new Map<string, string>();
const closed = new Set<string>();
const calls = new Set<string>();
// Spaces whose next report waits in `held` until the test gives its measure.
const holding = new Set<string>();
const held = new Map<string, (units: number) => void>();
const bothHeld = Promise.withResolvers<void>();

/** Simulated model: list the run folder, then submit a report with the run input.
 * Refuses a request that Argentic did not build from the published version. */
function complete(content: string, call: string) {
  const { model, stream, messages } = JSON.parse(content);
  const sent = JSON.stringify(messages);
  const orders = /orders\W+(\d+)/.exec(sent)?.[1];
  if (model !== 'model' || !stream || !orders
    || !sent.includes('Report the orders.') || !sent.includes('Count every order once.')) return null;
  const listed = messages.find((message: { role: string }) => message.role === 'tool');
  if (listed && (listed.tool_call_id !== 'list-1' || !JSON.stringify(listed).includes('next_cursor'))) return null;
  const [id, name, input] = listed
    ? ['submit-1', 'agsdl_submit_result', { results: { report: `${call}: ${orders} orders` } }]
    : ['list-1', 'list', { path: '.' }];
  const chunk = { choices: [{ index: 0, finish_reason: 'tool_calls', delta: { tool_calls: [
    { index: 0, id, function: { name, arguments: JSON.stringify(input) } }] } }] };
  return { submitted: Boolean(listed), reply: `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n` };
}

const server = Bun.serve({
  hostname: '127.0.0.1', port: 0, tls, development: false, maxRequestBodySize: 1 << 20,
  idleTimeout: 60,
  async fetch(request) {
    const reject = () => new Response(null, { status: 403 });
    if (request.method !== 'POST') return reject();
    const path = new URL(request.url).pathname;
    const body = await request.json();
    // Commands of the test, not of the service.
    if (path === '/hold') {
      holding.add(body.space);
      return new Response(null, { status: 204 });
    }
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
    // Argentic sends JSON. The test also sends plain texts of its own.
    const answer = body.content.startsWith('{') ? complete(body.content, key) : { submitted: false, reply: key };
    if (!answer) return reject();
    // Closing the access refuses new calls, but lets an admitted one finish.
    const units = !answer.submitted || !holding.delete(match[0]) ? 3 : await new Promise<number>(resolve => {
      held.set(match[0], resolve);
      if (held.size === 2) bothHeld.resolve();
    });
    return Response.json({ reply: answer.reply, units });
  },
});
console.log(JSON.stringify([server.port, tls.cert]));
await Bun.stdin.stream().getReader().read();
// Do not wait for a held answer: a failed test would leave this process behind.
void server.stop(true);
process.exit(0);
