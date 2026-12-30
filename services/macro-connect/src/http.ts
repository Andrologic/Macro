// HTTPS surface. It decodes, routes and encodes. No route administers the
// service or issues a device session.
import { CONTRACT, type Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { parseStoredJsonStrict } from '../../../contracts/macro-pilot/v2/strict-json.mjs';
import { BODY_BYTES, closed, ensure, isId, isToken, PREFIX, Refusal } from './protocol';
import { ConnectService, type ServiceOptions } from './service';

/** Longer than one question to the account service. */
const STOP_MS = 6_000;

export interface HttpOptions extends ServiceOptions {
  hostname: string; port: number;
  /** Absent behind a local proxy that terminates TLS. */
  tls?: { key: string; cert: string };
  /** Receives the class of an unexpected failure, never a body or a token. */
  report?: (failure: string) => void;
}

async function body(request: Request, fields?: string[]): Promise<Wire> {
  const bytes = await request.arrayBuffer();
  ensure(bytes.byteLength <= BODY_BYTES, 'message_too_large');
  let value: unknown;
  try { value = parseStoredJsonStrict(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw new Refusal('validation_failed'); }
  ensure((value as Wire | null)?.contract === CONTRACT, 'unsupported_version');
  return fields ? closed(value, fields) : value as Wire;
}
function bearer(request: Request): string {
  const token = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
  ensure(isToken(token), 'unauthorized');
  return token;
}

/** A null answer is an empty 204. */
async function route(service: ConnectService, path: string, request: Request): Promise<Wire | null> {
  if (path === '/device/messages' || path === '/device/deliveries' || path === '/device/rights') {
    const token = bearer(request);
    const message = await body(request);
    // Asked after the body arrived, so that a slow upload cannot outlive its session.
    const caller = await service.caller(token);
    const correlation = request.headers.get('x-request-id');
    ensure(correlation === null || correlation === message.request_id, 'validation_failed');
    if (path === '/device/rights') return service.deviceRights(caller, message);
    if (path === '/device/messages') return service.deviceMessage(caller, message);
    return { contract: CONTRACT, ...await service.submit(caller, message, request.signal) };
  }
  if (path === '/offers/challenges') {
    await body(request, ['contract']);
    return service.challenge('offer');
  }
  if (path === '/offers') {
    return service.registerOffer(await body(request, ['contract', 'challenge_id', 'offer', 'offer_sha256', 'machine_signature', 'space_signature']));
  }
  const [, resource, id, action] = /^\/(offers|instances)\/([^/]+)\/(.+)$/.exec(path) ?? [];
  ensure(isId(id), 'not_found');
  if (resource === 'offers') {
    ensure(action === 'poll' || action === 'decision', 'not_found');
    const token = bearer(request);
    service.offerSession(id, token);
    if (action === 'poll') {
      await body(request, ['contract']);
      return service.pollOffer(id, token, request.signal);
    }
    const { delivery_id, accepted } = await body(request, ['contract', 'delivery_id', 'accepted']);
    return service.decide(id, token, delivery_id, accepted);
  }
  if (action === 'offers') {
    return service.registerOffer(await body(request, ['contract', 'challenge_id', 'offer', 'offer_sha256', 'machine_signature', 'space_signature']), id);
  }
  if (action === 'revocation/challenges') {
    await body(request, ['contract']);
    return service.challenge({ instance: id, revocation: true });
  }
  if (action === 'revocation') {
    const message = await body(request);
    const fields = ['contract', 'challenge_id', 'subject', 'signature'];
    if (Object.hasOwn(message, 'include')) fields.push('include');
    return service.revocation(id, closed(message, fields));
  }
  if (action === 'sessions/challenges') {
    await body(request, ['contract']);
    return service.challenge({ instance: id });
  }
  if (action === 'sessions') return service.openSession(id, await body(request, ['contract', 'challenge_id', 'subject', 'signature']));

  // The session is checked before the body is read, then again by each call.
  const [, delivery, effect] = /^deliveries\/([^/]+)\/(authorize|result)$/.exec(action) ?? [];
  ensure(delivery || action === 'replacement' || action === 'recovery' || action === 'space-rights' || action === 'messages' || action === 'deliveries/poll', 'not_found');
  const token = bearer(request);
  service.session(id, token);
  if (action === 'replacement') return service.replacement(id, token, await body(request, ['contract', 'revoked_instance_id', 'nonce']));
  if (action === 'recovery') {
    const { former_instance_ids } = await body(request, ['contract', 'former_instance_ids']);
    return service.recovery(id, token, former_instance_ids);
  }
  if (action === 'space-rights') return service.spaceRights(id, token, await body(request, ['contract', 'applied_through_sequence', 'space_rights']));
  if (action === 'messages') return service.instanceMessage(id, token, await body(request));
  if (effect === 'result') {
    service.result(id, token, delivery, await body(request));
    return null;
  }
  await body(request, ['contract']);
  return effect === 'authorize' ? service.authorize(id, token, delivery) : service.poll(id, token, request.signal);
}

export function serveConnect({ hostname, port, tls, report = () => undefined, ...options }: HttpOptions) {
  const service = new ConnectService(options);
  const headers = { 'cache-control': 'no-store' };
  const server = Bun.serve({
    hostname, port, ...(tls && { tls }), maxRequestBodySize: BODY_BYTES, idleTimeout: 75, development: false,
    async fetch(request) {
      try {
        ensure(!service.closed, 'unavailable');
        const { pathname, search } = new URL(request.url);
        ensure((pathname === PREFIX || pathname.startsWith(`${PREFIX}/`)) && !search, 'not_found');
        const path = pathname.slice(PREFIX.length);
        if (path === '') {
          ensure(request.method === 'GET', 'not_found');
          const { extensions } = service;
          return Response.json({ contracts: [CONTRACT], ...(extensions.length && { extensions }) }, { headers });
        }
        ensure(request.method === 'POST', 'not_found');
        const reply = await route(service, path, request);
        return reply === null ? new Response(null, { status: 204, headers }) : Response.json(reply, { headers });
      } catch (error) {
        if (!(error instanceof Refusal)) report(error instanceof Error ? `${error.name}${'code' in error ? ` ${String(error.code)}` : ''}` : 'unknown');
        const refusal = error instanceof Refusal ? error : new Refusal('unavailable');
        return Response.json({ contract: CONTRACT, code: refusal.code }, { status: refusal.status, headers });
      }
    },
  });
  return {
    port: server.port!, service,
    async stop() {
      // A graceful stop would keep serving the open connections of a proxy.
      // Answer what is waiting, then close them all.
      service.close();
      const deadline = performance.now() + STOP_MS;
      while (server.pendingRequests > 0 && performance.now() < deadline) await Bun.sleep(10);
      await server.stop(true);
    },
  };
}
