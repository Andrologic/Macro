import { expect, it } from 'bun:test';
import { MacroPilotNativeClient, type PilotClientDependencies } from './nativeClient';
import { SERVER_PATHS, ServerDispatch } from './serverTransport';

const secret = (byte: number) => Buffer.alloc(32, byte).toString('base64url');
const account = { contract_version: '1.0', type: 'account', account_id: 'account:github:583231',
  identity: { provider: 'github', subject: '583231', login: 'octocat' }, revision: 1 };
const session = { contract_version: '1.0', type: 'device_session',
  ref: { type: 'session', account_id: account.account_id, session_id: 'session:desktop:01J8T' }, device_id: 'device:desktop:01J8T',
  state: 'active', issued_at: '2026-09-06T10:00:00Z', expires_at: '2026-10-06T10:00:00Z', revision: 1 };
const message = { contract: 'macro-server-1', type: 'request', request_id: 'request-test-01', operation: 'association.read' };

async function setup() {
  const values: Record<string, unknown> = { macro_pilot_native_v1: { configurationId: 'config:test-01', relayOrigin: 'https://relay.example',
    account, deviceSession: session, pendingSecretCleanup: [] } };
  const secrets = new Map([[`session_token:${session.ref.session_id}`, secret(1)]]);
  const requests: { url: string; init: RequestInit }[] = [];
  const native: unknown[] = [];
  const me = { transport_version: '1.0', account, device_session: session };
  const state = { reply: (): Response => Response.json({ ok: true }), me: (): Response => Response.json(me), lease: 'ready', failure: undefined as string | undefined };
  const name = (scope: { kind: string; resource_id: string }) => `${scope.kind}:${scope.resource_id}`;
  const fail = () => { if (state.failure) throw state.failure; };
  const client = new MacroPilotNativeClient({
    fetch: (async (input, init) => {
      const url = String(input);
      requests.push({ url, init: init ?? {} });
      const response = url.endsWith('/me') ? state.me() : state.reply();
      const id = new Headers(init?.headers).get('x-request-id')!;
      const headers = new Headers(response.headers);
      if (!headers.has('x-request-id')) headers.set('x-request-id', id);
      const text = (await response.text()).replaceAll('REQUEST_ID', id);
      return new Response(text, { status: response.status, headers });
    }) as PilotClientDependencies['fetch'],
    getStateSnapshot: async () => ({ schemaVersion: 1, values }),
    setStateValue: async (key, value) => { values[key] = structuredClone(value); return { schemaVersion: 1, values }; },
    secretRead: async scope => secrets.get(name(scope)) ?? null,
    secretWrite: async (scope, value) => { secrets.set(name(scope), value); },
    secretDelete: async scope => { secrets.delete(name(scope)); },
    vaultActivate: async () => ({ generation: '1', status: 'ready' }),
    vaultInvalidate: async () => ({ generation: '2', status: 'ready' }),
    serverDeviceKey: async (scope, generation, create) => {
      native.push([scope, generation, create]);
      if (create) secrets.set(name(scope), secret(2));
      return secrets.has(name(scope)) ? secret(3) : null;
    },
    serverSeal: async () => { fail(); return { encapsulatedKey: secret(4), ciphertext: 'AAAA' }; },
    serverOpen: async () => { fail(); return '{}'; },
    randomBytes: size => crypto.getRandomValues(new Uint8Array(size)),
    sha256: async () => new Uint8Array(32),
    now: () => new Date('2026-09-06T10:00:00Z'),
  });
  await client.initialize();
  requests.length = 0;
  const transport = client.serverTransport();
  return { client, transport, context: transport.context()!, state, requests, secrets, native, values };
}

it('uses the Connect session on fixed routes and never exposes its token', async () => {
  const { transport, context, requests, state } = await setup();
  expect(context).toMatchObject({ relayOrigin: 'https://relay.example', accountId: account.account_id,
    sessionId: session.ref.session_id, deviceId: session.device_id });
  expect(JSON.stringify(context)).not.toContain(secret(1));
  state.reply = () => Response.json({ contracts: ['macro-server-1'] });
  await transport.negotiate(context);
  // Contract errors are messages. The caller correlates and reads them.
  state.reply = () => Response.json({ type: 'error', code: 'association_expired' });
  expect(await transport.send(context, 'messages', message)).toEqual({ type: 'error', code: 'association_expired' });
  expect(requests.map(({ url }) => url)).toEqual(['https://relay.example/pilot/v2/macro-server', 'https://relay.example' + SERVER_PATHS.messages]);
  const [discovery, send] = requests.map(({ init }) => new Headers(init.headers));
  expect(discovery.has('authorization')).toBe(false);
  expect(send.get('authorization')).toBe(`Bearer ${secret(1)}`);
  expect(send.has('x-instance-key')).toBe(false);
  expect(send.get('x-request-id')).toBe(message.request_id);
});

it('distinguishes a withdrawn delivery during credential lookup from a lost HTTP reply', async () => {
  const { transport, context, state, requests } = await setup();
  let eligible = true;
  let sent = 0;
  const dispatch = () => new ServerDispatch(() => { sent++; }, () => eligible);
  const deliver = (attempt: ServerDispatch) =>
    attempt.delegate(() => transport.send(context, 'deliveries', message, attempt));
  const withdrawn = dispatch();
  const cancelled = deliver(withdrawn);
  eligible = false;
  await expect(cancelled).rejects.toThrow('context_changed');
  expect(requests).toHaveLength(0);
  expect(withdrawn.unsent).toBe(true);
  expect(sent).toBe(0);

  eligible = true;
  state.reply = () => { throw new Error('lost'); };
  const lost = dispatch();
  await expect(deliver(lost)).rejects.toThrow('offline');
  expect(requests).toHaveLength(1);
  expect(lost.unsent).toBe(false);
  expect(sent).toBe(1);
});

it.each([[403, 'forbidden'], [404, 'not_found'], [503, 'unavailable']])('rejects an HTTP %i refusal', async (status, code) => {
  const { transport, context, state, client } = await setup();
  state.reply = () => Response.json({ contract: 'macro-server-1', code }, { status });
  await expect(transport.send(context, 'deliveries', message)).rejects.toMatchObject({ code });
  // The rest of Macro Connect keeps working.
  expect(client.getState().status).toBe('connected');
});

it('reads published rights only on the authenticated device route and checks an isolated 401', async () => {
  const { transport, context, state, requests, client } = await setup();
  const request = { contract: message.contract, extension: 'macro-server-device-rights-1', request_id: message.request_id, instance_id: 'instance-test' };
  state.reply = () => Response.json(request, { status: 202 });
  await expect(transport.send(context, 'rights', request)).rejects.toMatchObject({ code: 'invalid_response' });
  expect(requests[0].url).toBe('https://relay.example/pilot/v2/macro-server/device/rights');
  expect(new Headers(requests[0].init.headers).get('authorization')).toBe('Bearer ' + secret(1));
  state.reply = () => Response.json({ code: 'unauthorized' }, { status: 401 });
  await expect(transport.send(context, 'rights', request)).rejects.toMatchObject({ code: 'unauthorized' });
  expect(requests.at(-1)!.url).toEndWith('/pilot/v1/me');
  expect(client.getState().status).toBe('connected');
});

it('rejects an answer to another request and an oversized answer', async () => {
  const { transport, context, state } = await setup();
  state.reply = () => Response.json({}, { headers: { 'x-request-id': 'request-other-1' } });
  await expect(transport.send(context, 'messages', message)).rejects.toMatchObject({ code: 'invalid_response' });
  state.reply = () => Response.json({ text: 'x'.repeat(280_000) });
  await expect(transport.send(context, 'messages', message)).rejects.toMatchObject({ code: 'response_too_large' });
});

it('only ends the Connect session when /me confirms it', async () => {
  const { transport, context, state, client, requests } = await setup();
  state.reply = () => Response.json({ contract: 'macro-server-1', code: 'unauthorized' }, { status: 401 });
  await expect(transport.send(context, 'messages', message)).rejects.toMatchObject({ code: 'unauthorized' });
  expect(client.getState().status).toBe('connected');
  expect(requests.at(-1)!.url).toEndWith('/pilot/v1/me');
  state.me = () => Response.json({ contract_version: '1.0', type: 'error', request_id: 'REQUEST_ID',
    error: { code: 'session_revoked', message: 'Revoked', retryable: false } }, { status: 401 });
  await expect(transport.send(context, 'messages', message)).rejects.toThrow();
  expect(client.getState().status).toBe('signed_out');
  expect(transport.isCurrent(context)).toBe(false);
  expect(transport.context()).toBeNull();
});

it('refuses a forged message without closing the vault, unlike a vault failure', async () => {
  const { transport, context, state, client } = await setup();
  const input = { senderPublicKey: secret(5), encapsulatedKey: secret(6), associatedData: '{}', ciphertext: 'AAAA' };
  state.failure = 'integrity_failed';
  await expect(transport.open(context, input)).rejects.toMatchObject({ code: 'invalid_response' });
  expect(client.getState().status).toBe('connected');
  state.failure = 'intervention_required';
  await expect(transport.open(context, input)).rejects.toMatchObject({ code: 'vault_intervention_required' });
  expect(client.getState().status).toBe('vault_unavailable');
  expect(transport.context()).toBeNull();
});

it('removes the device key and the pinned association at logout', async () => {
  const { client, transport, context, secrets, native, values, state } = await setup();
  expect(await transport.deviceKey(context, false)).toBeNull();
  expect(JSON.stringify(values)).not.toContain('serverSessionId');
  expect(await transport.deviceKey(context, true)).toBe(secret(3));
  expect(client.getState().ownsServerKey).toBe(true);
  await transport.writePin(context, secret(7));
  expect(await transport.readPin(context)).toBe(secret(7));
  expect(native.at(-1)).toEqual([{ configuration_id: 'config:test-01', relay_origin: 'https://relay.example',
    kind: 'server_device_key', resource_id: session.ref.session_id }, '1', true]);
  state.reply = () => { throw new Error('offline'); };
  await client.logout();
  expect(client.getState().ownsServerKey).toBe(false);
  await new Promise(resolve => setTimeout(resolve, 20));
  expect([...secrets.keys()]).toEqual([]);
  await expect(transport.seal(context, { recipientPublicKey: secret(5), associatedData: '', message: '' })).rejects.toThrow();
});
