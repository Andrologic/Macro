import { describe, expect, it, spyOn } from 'bun:test';
import { MacroPilotNativeClient, type PilotClientDependencies } from './nativeClient';

const identity = { account_id: 'account-demo', revision: 4, provider: 'github' as const, subject: '123456', login: 'example', session_id: 'session-demo' };
const account = { contract_version: '1.0', type: 'account', account_id: identity.account_id,
  identity: { provider: 'github', subject: identity.subject, login: identity.login }, revision: 1 };
const session = { contract_version: '1.0', type: 'device_session', ref: { type: 'session', account_id: identity.account_id, session_id: identity.session_id },
  device_id: 'device-demo', state: 'active', issued_at: '2026-09-08T10:00:00Z', revision: 1 };
const devices = ['session-demo', 'session-other'].map((id) => ({ session_id: id, device_id: `device-${id}`, label: id,
  client_kind: 'desktop' as const, state: 'active' as const, created_at: '2026-09-08T10:00:00Z', expires_at: '2026-10-08T10:00:00Z' }));
const page = { snapshot_id: 'snapshot-demo', revision: 4, observed_at: '2026-09-08T10:00:00Z', expires_at: '2026-09-08T10:05:00Z',
  export_policy_revision: 'visible-1', offset: 0, total: 2, next_cursor: null };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
type Request = { type: string; operation?: string; request_id: string; account_id?: string; body?: Record<string, unknown> };
const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
const harness = () => {
  const localData = { projects: ['project-local'], conversations: ['conversation-local'], identities: ['identity-local'] };
  const values: Record<string, unknown> = { localData: structuredClone(localData), macro_pilot_native_v1: {
    configurationId: 'config-demo', relayOrigin: 'https://relay.example', account, deviceSession: session,
    instance: null, instanceAccess: null, instanceCreationId: 'creation-demo', attempt: null,
  } };
  const secrets = new Map([['session_token:session-demo', 'token-secret'], ['instance_key:creation-demo', 'instance-secret']]);
  const requests: Array<{ url: string; body: Request; headers: Headers }> = [];
  let intercept: ((request: Request, url: string) => Promise<Response | undefined> | Response | undefined) | undefined;
  let random = 0;
  const deps: PilotClientDependencies = {
    fetch: async (url, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Request : { type: '', request_id: '' };
      requests.push({ url: String(url), body, headers: new Headers(init?.headers) });
      const override = await intercept?.(body, String(url));
      if (override) return override;
      if (String(url).endsWith('/me')) return json({ account, device_session: session });
      if (body.type === 'negotiate') return json({ negotiation_version: '1.0', type: 'negotiated', request_id: body.request_id, selected_version: '2.0' });
      let result: unknown = { outcome: 'applied', revision: 5 };
      if (body.operation === 'account.get') result = identity;
      if (body.operation === 'sessions.list') result = { page, items: devices };
      return json({ contract_version: '2.0', type: 'response', request_id: body.request_id, account_id: body.account_id, operation: body.operation, result });
    },
    getStateSnapshot: async () => ({ schemaVersion: 1, values }),
    setStateValue: async (key, value) => { values[key] = structuredClone(value); return { schemaVersion: 1, values }; },
    secretRead: async scope => secrets.get(`${scope.kind}:${scope.resource_id}`) ?? null,
    secretWrite: async (scope, secret) => { secrets.set(`${scope.kind}:${scope.resource_id}`, secret); },
    secretDelete: async scope => { secrets.delete(`${scope.kind}:${scope.resource_id}`); },
    randomBytes: size => new Uint8Array(size).fill(++random), sha256: async () => new Uint8Array(32), now: () => new Date('2026-09-08T10:01:00Z'),
  };
  return { client: new MacroPilotNativeClient(deps), deps, requests, values, secrets, localData,
    intercept: (handler: NonNullable<typeof intercept>) => { intercept = handler; } };
};
const response = (request: Request, result: unknown) => json({ contract_version: '2.0', type: 'response', request_id: request.request_id,
  account_id: request.account_id, operation: request.operation, result });

describe('account session activity', () => {
  const activity = '2026-09-08T10:00:30.000Z';
  const lists = (h: ReturnType<typeof harness>) => h.requests.filter(item => item.body.operation === 'sessions.list');
  const compatibilityError = (request: Request) => json({ contract_version: '2.0', type: 'error',
    request_id: request.request_id, account_id: request.account_id, operation: request.operation,
    code: 'validation_failed', retryable: false }, 400);

  it('requests activity on every page and retains observed, absent and revoked dates exactly', async () => {
    const h = harness(); await h.client.initialize();
    const items = [devices[0], { ...devices[1], last_seen_at: activity },
      { ...devices[1], session_id: 'session-revoked', state: 'revoked' as const, last_seen_at: activity }];
    h.intercept(request => {
      if (request.operation !== 'sessions.list') return;
      expect(request.body?.include_last_seen).toBe(true);
      const offset = request.body?.continuation ? 1 : 0;
      return response(request, { page: { ...page, offset, total: 3, next_cursor: offset === 0 ? 'cursor-activity' : null },
        items: offset === 0 ? items.slice(0, 1) : items.slice(1) });
    });
    const catalog = await h.client.getAccountCatalog();
    expect(catalog.sessions).toEqual(items);
    expect(catalog.sessions[0]).not.toHaveProperty('last_seen_at');
    expect(lists(h).map(item => item.body.body)).toEqual([
      { include_last_seen: true },
      { include_last_seen: true, continuation: { snapshot_id: page.snapshot_id, cursor: 'cursor-activity' } },
    ]);
    await expect(h.client.revokeSession('session-revoked')).rejects.toMatchObject({ code: 'forbidden' });
    expect(h.requests.some(item => item.body.operation === 'session.revoke')).toBe(false);
    expect(h.requests.find(item => item.body.type === 'negotiate')?.body).not.toHaveProperty('capabilities');
  });

  it.each([false, true])('restarts the legacy projection after validation_failed, on continuation=%s', async onContinuation => {
    const h = harness(); await h.client.initialize();
    h.intercept(request => {
      if (request.operation !== 'sessions.list') return;
      const body = request.body!;
      if (body.include_last_seen) {
        if (!onContinuation || body.continuation) return compatibilityError(request);
        return response(request, { page: { ...page, snapshot_id: 'snapshot-activity', next_cursor: 'cursor-activity' },
          items: [{ ...devices[0], last_seen_at: activity }] });
      }
      const offset = body.continuation ? 1 : 0;
      expect(body).toEqual(offset === 0 ? {} : { continuation: { snapshot_id: 'snapshot-legacy', cursor: 'cursor-legacy' } });
      return response(request, { page: { ...page, snapshot_id: 'snapshot-legacy', offset, next_cursor: offset === 0 ? 'cursor-legacy' : null },
        items: [devices[offset]] });
    });
    expect(await h.client.getAccountCatalog()).toEqual({ identity, sessions: devices, revision: identity.revision });
    expect(lists(h).map(item => item.body.body)).toEqual([
      { include_last_seen: true },
      ...(onContinuation ? [{ include_last_seen: true, continuation: { snapshot_id: 'snapshot-activity', cursor: 'cursor-activity' } }] : []),
      {}, { continuation: { snapshot_id: 'snapshot-legacy', cursor: 'cursor-legacy' } },
    ]);
    // Compatibility is scoped to this capture, so a later refresh tries the opt-in again.
    await h.client.getAccountCatalog();
    expect(lists(h)[onContinuation ? 4 : 3].body.body).toEqual({ include_last_seen: true });
  });

  it('does not replay validation_failed after the legacy retry or permit a mutation from a failed refresh', async () => {
    const h = harness(); await h.client.initialize(); await h.client.getAccountCatalog();
    const before = lists(h).length;
    h.intercept(request => request.operation === 'sessions.list' ? compatibilityError(request) : undefined);
    await expect(h.client.getAccountCatalog()).rejects.toMatchObject({ code: 'validation_failed' });
    expect(lists(h).slice(before).map(item => item.body.body)).toEqual([{ include_last_seen: true }, {}]);
    await expect(h.client.revokeSession('session-other')).rejects.toMatchObject({ code: 'stale_revision' });
  });

  it.each([
    ['unauthorized', 401], ['session_revoked', 401], ['forbidden', 403], ['not_found', 404],
    ['conflict', 409], ['stale_revision', 409], ['snapshot_expired', 400], ['resource_limit', 400],
    ['unavailable', 503], ['invalid_response', 400], ['offline', 0],
  ] as const)('never falls back for %s', async (code, status) => {
    const h = harness(); await h.client.initialize();
    h.intercept(request => {
      if (request.operation !== 'sessions.list') return;
      if (code === 'offline') throw new TypeError('synthetic network failure');
      return json({ code }, status);
    });
    await expect(h.client.getAccountCatalog()).rejects.toMatchObject({ code });
    expect(lists(h).map(item => item.body.body)).toEqual([{ include_last_seen: true }]);
    if (code === 'unauthorized' || code === 'session_revoked') expect(h.client.getState().deviceSession).toBeNull();
  });

  it('rejects malformed activity instead of downgrading or inventing a creation date', async () => {
    const h = harness(); await h.client.initialize();
    h.intercept(request => request.operation === 'sessions.list' ? response(request, {
      page, items: devices.map(item => ({ ...item, last_seen_at: 'invalid-date' })),
    }) : undefined);
    await expect(h.client.getAccountCatalog()).rejects.toMatchObject({ code: 'invalid_response' });
    expect(lists(h)).toHaveLength(1);
  });

  it('rejects an activity field in the legacy response', async () => {
    const h = harness(); await h.client.initialize();
    h.intercept(request => request.operation !== 'sessions.list' ? undefined : request.body?.include_last_seen
      ? compatibilityError(request)
      : response(request, { page, items: devices.map(item => ({ ...item, last_seen_at: activity })) }));
    await expect(h.client.getAccountCatalog()).rejects.toMatchObject({ code: 'invalid_response' });
    expect(lists(h)).toHaveLength(2);
  });

  it('cancels a refused opt-in without starting a legacy capture', async () => {
    const h = harness(); await h.client.initialize();
    const controller = new AbortController();
    h.intercept(request => {
      if (request.operation !== 'sessions.list') return;
      controller.abort();
      return compatibilityError(request);
    });
    await expect(h.client.getAccountCatalog(controller.signal)).rejects.toMatchObject({ code: 'context_changed' });
    expect(lists(h)).toHaveLength(1);
  });
});

describe('native account v2 over the HTTP boundary', () => {
  it.each([identity.session_id, 'former-session'])('recovers only server credentials owned by the active session (%s)', async owner => {
    const h = harness();
    (h.values.macro_pilot_native_v1 as Record<string, unknown>).serverSessionId = owner;
    h.deps.vaultActivate = async () => ({ generation: '1', status: 'intervention_required' });
    const recovered: string[][] = [];
    h.deps.vaultResume = async scopes => {
      recovered.push(scopes.map(scope => scope.kind + ':' + scope.resource_id));
      return { generation: '2', status: 'ready' };
    };
    await h.client.initialize();
    expect(recovered).toHaveLength(0);
    await h.client.resumeVaultAccess();
    expect(recovered).toEqual([[
      'session_token:session-demo', 'instance_key:creation-demo',
      ...(owner === identity.session_id ? ['server_binding:session-demo', 'server_device_key:session-demo'] : []),
    ]]);
  });

  it('requires explicit vault recovery and never turns refresh into an interactive retry', async () => {
    const h = harness();
    let blocked = true;
    let reads = 0;
    let resumes = 0;
    let generation = '2';
    const read = h.deps.secretRead;
    h.deps.vaultActivate = async () => ({ generation, status: blocked ? 'intervention_required' : 'ready' });
    h.deps.vaultInvalidate = async () => ({ generation: String(Number(generation) + 1), status: 'ready' });
    h.deps.secretRead = async (scope, lease) => { reads++; expect(lease).toBe(generation); return read(scope); };
    h.deps.vaultResume = async (scopes, lease) => {
      resumes++; expect(lease).toBe(generation);
      expect(scopes.map(scope => scope.kind)).toEqual(['session_token', 'instance_key']);
      blocked = false; generation = '3'; return { generation, status: 'ready' };
    };
    await h.client.initialize();
    for (let index = 0; index < 4; index++) {
      await expect(h.client.getAccountCatalog()).rejects.toMatchObject({ code: 'vault_intervention_required' });
    }
    expect(reads).toBe(0); expect(resumes).toBe(0); expect(h.requests).toHaveLength(0);
    await h.client.resumeVaultAccess();
    expect(resumes).toBe(1); expect(reads).toBe(1);
    expect(h.client.getState()).toMatchObject({ status: 'connected', vaultStatus: 'ready', lastError: null });
  });

  it('restores the session without waiting for stale credential cleanup', async () => {
    const h = harness();
    const persisted = h.values.macro_pilot_native_v1 as Record<string, unknown>;
    persisted.pendingSecretCleanup = [{ configuration_id: 'config-demo', relay_origin: 'https://relay.example',
      kind: 'instance_key', resource_id: 'old-creation' }];
    const deleting = deferred<void>();
    h.deps.secretDelete = async () => deleting.promise;
    expect((await h.client.initialize()).status).toBe('connected');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect((h.values.macro_pilot_native_v1 as Record<string, unknown>).pendingSecretCleanup).toHaveLength(1);
    expect(h.requests).toHaveLength(1);
    deleting.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
  });

  it('invalidates a pending activation and a late recovery instead of restoring a logged-out session', async () => {
    for (const phase of ['activation', 'recovery'] as const) {
      const h = harness();
      const entered = deferred<void>();
      const pending = deferred<{ generation: string; status: 'ready' }>();
      const invalidated: string[] = [];
      let held = phase === 'activation';
      h.deps.vaultActivate = async () => {
        if (held) { entered.resolve(); held = false; return pending.promise; }
        return { generation: '2', status: 'ready' };
      };
      h.deps.vaultInvalidate = async generation => {
        invalidated.push(generation); return { generation: '4', status: 'ready' };
      };
      h.deps.vaultResume = async () => { entered.resolve(); return pending.promise; };
      let old: Promise<unknown>;
      if (phase === 'activation') old = h.client.initialize().catch(error => error);
      else { await h.client.initialize(); old = h.client.resumeVaultAccess().catch(error => error); }
      await entered.promise;
      await expect(h.client.logout()).resolves.toEqual({ revocationConfirmed: false });
      expect(h.client.getState()).toMatchObject({ status: 'signed_out', deviceSession: null });
      pending.resolve({ generation: '3', status: 'ready' });
      expect(await old).toMatchObject({ code: 'context_changed' });
      expect(invalidated).toContain('3');
      if (phase === 'recovery') expect(invalidated).toContain('2');
      expect(h.client.getState()).toMatchObject({ status: 'signed_out', deviceSession: null });
      expect((h.values.macro_pilot_native_v1 as Record<string, unknown>).deviceSession).toBeNull();
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  });

  it('keeps a suspension visible when an earlier session metadata write completes', async () => {
    const h = harness();
    let notify!: (lease: { generation: string; status: 'suspended' }) => void;
    h.deps.vaultSubscribe = async listener => { notify = listener; return () => undefined; };
    h.deps.vaultActivate = async () => ({ generation: '2', status: 'ready' });
    const entered = deferred<void>();
    const pending = deferred<void>();
    const write = h.deps.setStateValue;
    h.deps.setStateValue = async (key, value) => { entered.resolve(); await pending.promise; return write(key, value); };
    const restoring = h.client.initialize();
    await entered.promise;
    notify({ generation: '3', status: 'suspended' });
    pending.resolve();
    await restoring;
    expect(h.client.getState()).toMatchObject({ status: 'vault_unavailable', vaultStatus: 'suspended', lastError: 'vault_suspended' });
    const sent = h.requests.length;
    await expect(h.client.getAccountCatalog()).rejects.toMatchObject({ code: 'vault_suspended' });
    expect(h.requests).toHaveLength(sent);
  });

  it('suspends on OS notification and cannot restore a tombstoned session on startup', async () => {
    const h = harness();
    let notify!: (lease: { generation: string; status: 'suspended' }) => void;
    h.deps.vaultSubscribe = async listener => { notify = listener; return () => undefined; };
    h.deps.vaultActivate = async () => ({ generation: '2', status: 'ready' });
    h.deps.vaultInvalidate = async () => ({ generation: '4', status: 'suspended' });
    await h.client.initialize();
    notify({ generation: '3', status: 'suspended' });
    const sent = h.requests.length;
    await expect(h.client.getAccountCatalog()).rejects.toMatchObject({ code: 'vault_suspended' });
    expect(h.requests).toHaveLength(sent);
    h.deps.secretDelete = async () => { throw 'intervention_required'; };
    await h.client.logout();
    await new Promise(resolve => setTimeout(resolve, 0));
    const persisted = h.values.macro_pilot_native_v1 as Record<string, unknown>;
    expect(persisted.pendingSecretCleanup).toHaveLength(2);
    const resumedScopes: string[] = [];
    h.deps.vaultResume = async scopes => {
      resumedScopes.push(...scopes.map(scope => `${scope.kind}:${scope.resource_id}`));
      return { generation: '5', status: 'ready' };
    };
    await h.client.resumeVaultAccess();
    expect(resumedScopes).toHaveLength(1);
    expect(resumedScopes[0]).toStartWith('claim_secret:attempt');
    expect(resumedScopes).not.toContain('session_token:session-demo');
    expect(h.client.getState().deviceSession).toBeNull();
    expect(h.requests).toHaveLength(sent);
    // Even an older mixed snapshot cannot resurrect a session named by its tombstone.
    persisted.deviceSession = session; persisted.account = account;
    const restarted = new MacroPilotNativeClient(h.deps);
    expect((await restarted.initialize()).deviceSession).toBeNull();
    expect(h.requests).toHaveLength(sent);
    await new Promise(resolve => setTimeout(resolve, 0));
  });

  it('starts the transport deadline after the vault releases the session token', async () => {
    const h = harness(); await h.client.initialize();
    const pending = deferred<string>();
    const entered = deferred<void>();
    const read = h.deps.secretRead;
    let first = true;
    h.deps.secretRead = scope => {
      if (!first) return read(scope);
      first = false; entered.resolve(); return pending.promise;
    };
    const deadlines: AbortController[] = [];
    const timeout = spyOn(AbortSignal, 'timeout').mockImplementation(milliseconds => {
      expect(milliseconds).toBe(30_000);
      const controller = new AbortController(); deadlines.push(controller); return controller.signal;
    });
    try {
      const result = h.client.getAccountCatalog();
      await entered.promise;
      // Simulate spending longer than a transport deadline in the native prompt.
      deadlines.forEach(controller => controller.abort());
      pending.resolve('token-secret');
      await expect(result).resolves.toEqual({ identity, sessions: devices, revision: 4 });
      expect(deadlines).toHaveLength(3);
    } finally { timeout.mockRestore(); }
  });

  it('recovers the public connection state after authenticated account refresh unlocks the vault', async () => {
    const h = harness();
    const read = h.deps.secretRead;
    h.deps.secretRead = async () => { throw new Error('vault_unavailable'); };
    await h.client.initialize();
    expect(h.client.getState()).toMatchObject({ status: 'vault_unavailable', lastError: 'vault_unavailable' });
    expect(h.requests).toHaveLength(0);
    h.intercept(() => json({ status: 'ready' }));
    await h.client.request('GET', '/ready');
    expect(h.client.getState().status).toBe('vault_unavailable');
    h.intercept(() => undefined);
    h.deps.secretRead = read;
    expect(await h.client.getAccountCatalog()).toEqual({ identity, sessions: devices, revision: 4 });
    expect(h.client.getState()).toMatchObject({ status: 'connected', lastError: null });
  });

  it.each(['abort', 'logout'] as const)('cancels a vault wait on %s without publishing a late vault result', async mode => {
    const h = harness(); await h.client.initialize();
    const entered = deferred<void>();
    let rejectVault!: (error: Error) => void;
    const pending = new Promise<string>((_resolve, reject) => { rejectVault = reject; });
    const originalRead = h.deps.secretRead;
    let first = true;
    h.deps.secretRead = scope => {
      if (!first) return originalRead(scope);
      first = false; entered.resolve(); return pending;
    };
    const controller = new AbortController();
    const result = h.client.getAccountCatalog(controller.signal).catch(error => error);
    await entered.promise;
    if (mode === 'abort') controller.abort();
    else await h.client.logout();
    expect(await result).toMatchObject({ code: 'context_changed' });
    const state = h.client.getState();
    const sent = h.requests.length;
    rejectVault(new Error('vault_unavailable'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(h.client.getState()).toEqual(state);
    expect(h.requests).toHaveLength(sent);
    expect(h.requests.filter(request => request.body.operation === 'account.get')).toHaveLength(0);
    expect(state.status).toBe(mode === 'abort' ? 'connected' : 'signed_out');
  });

  it.each(['network', 'missing', 'revoked'] as const)('distinguishes %s failure after vault recovery', async failure => {
    const h = harness(); const read = h.deps.secretRead;
    h.deps.secretRead = async () => { throw new Error('vault_unavailable'); };
    await h.client.initialize();
    h.deps.secretRead = failure === 'missing' ? async () => null : read;
    h.intercept(() => {
      if (failure === 'network') throw new Error('connection refused');
      return json({ code: 'session_revoked' }, 401);
    });
    await expect(h.client.getAccountCatalog()).rejects.toMatchObject({
      code: failure === 'network' ? 'offline' : failure === 'missing' ? 'unauthorized' : 'session_revoked',
    });
    expect(h.client.getState().status).toBe(failure === 'network' ? 'offline' : 'signed_out');
    expect(h.requests).toHaveLength(failure === 'missing' ? 0 : 1);
  });

  it('loads verified identity and sessions without an instance or producer key', async () => {
    const h = harness(); await h.client.initialize();
    expect(await h.client.getAccountCatalog()).toEqual({ identity, sessions: devices, revision: 4 });
    const calls = h.requests.slice(1);
    expect(calls[0].url).toBe('https://relay.example/pilot/extensions/negotiate');
    expect(calls[0].body).not.toHaveProperty('instance_id');
    for (const call of calls) {
      expect(call.headers.get('authorization')).toBe('Bearer token-secret');
      expect(call.headers.get('x-instance-key')).toBeNull();
      expect(call.headers.get('x-request-id')).toBe(call.body.request_id);
    }
  });

  it('fails closed on wrong correlation and missing account extension', async () => {
    const h = harness(); await h.client.initialize();
    h.intercept(request => request.type === 'negotiate' ? json({ negotiation_version: '1.0', type: 'negotiated', request_id: 'wrong', selected_version: '2.0' }) : undefined);
    await expect(h.client.getAccountCatalog()).rejects.toMatchObject({ code: 'invalid_response' });
    h.intercept(() => json({}, 404));
    await expect(h.client.getAccountCatalog()).rejects.toMatchObject({ code: 'extension_unavailable' });
    expect(h.client.getState().deviceSession).not.toBeNull();
  });

  it('uses one immutable paginated catalog and rejects changing metadata or repeated devices', async () => {
    for (const fault of ['none', 'revision', 'duplicate']) {
      const h = harness(); await h.client.initialize();
      h.intercept(request => {
        if (request.operation !== 'sessions.list') return;
        const second = Boolean(request.body?.continuation);
        if (second) expect(request.body?.continuation).toEqual({ snapshot_id: 'snapshot-demo', cursor: 'cursor-next' });
        return response(request, { page: { ...page, offset: second ? 1 : 0, next_cursor: second ? null : 'cursor-next',
          revision: second && fault === 'revision' ? 5 : 4 }, items: [devices[second && fault !== 'duplicate' ? 1 : 0]] });
      });
      if (fault === 'none') expect((await h.client.getAccountCatalog()).sessions).toHaveLength(2);
      else await expect(h.client.getAccountCatalog()).rejects.toMatchObject({ code: fault === 'revision' ? 'stale_revision' : 'invalid_response' });
    }
  });

  it('refuses foreign devices and unconfirmed deletion without sending mutations', async () => {
    const h = harness(); await h.client.initialize(); await h.client.getAccountCatalog();
    const count = h.requests.length;
    await expect(h.client.revokeSession('foreign-device')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(h.client.deleteAccount({ ...identity, login: 'someone-else' })).rejects.toMatchObject({ code: 'invalid_configuration' });
    expect(h.requests).toHaveLength(count);
    expect(await h.client.deleteAccount(identity)).toEqual({ revocationConfirmed: true });
    expect(h.requests.at(-1)?.body.body?.confirmation).toBe('delete_cloud_account');
  });

  it('blocks concurrent mutations before a second HTTP effect', async () => {
    const h = harness(); await h.client.initialize(); await h.client.getAccountCatalog();
    const pending = deferred<Response>();
    const started = deferred<Request>();
    h.intercept(request => { if (request.operation === 'session.revoke') { started.resolve(request); return pending.promise; } });
    const first = h.client.revokeSession('session-other');
    await expect(h.client.revokeSession('session-other')).rejects.toMatchObject({ code: 'conflict' });
    const request = await started.promise;
    pending.resolve(response(request, { outcome: 'applied', revision: 5 }));
    await expect(first).resolves.toEqual({ revocationConfirmed: true });
    expect(h.requests.filter(r => r.body.operation === 'session.revoke')).toHaveLength(1);
    expect(String(request.body?.idempotency_key).length).toBeGreaterThanOrEqual(16);
  });

  for (const operation of ['session.revoke', 'sessions.revoke_all', 'account.delete', 'session.logout'] as const) {
    it(`clears relay secrets after lost ${operation} acknowledgement, preserves all local records, never retries`, async () => {
      const h = harness(); await h.client.initialize(); await h.client.getAccountCatalog();
      h.intercept(request => { if (request.operation === operation) throw new Error('lost response'); return undefined; });
      const result = operation === 'session.revoke' ? await h.client.revokeSession('session-demo') :
        operation === 'sessions.revoke_all' ? await h.client.revokeAllSessions() :
          operation === 'account.delete' ? await h.client.deleteAccount(identity) : await h.client.logout();
      expect(result).toEqual({ revocationConfirmed: false });
      expect(h.client.getState()).toMatchObject({ status: 'signed_out', account: null, instance: null, deviceSession: null });
      await new Promise(resolve => setTimeout(resolve, 0)); // Allow deferred credential cleanup.
      expect(h.secrets.size).toBe(0);
      expect(h.values.localData).toEqual(h.localData);
      expect(h.requests.filter(r => r.body.operation === operation)).toHaveLength(1);
      await expect(h.client.getAccountCatalog()).rejects.toMatchObject({ code: 'unauthorized' });
      expect(h.requests.filter(r => r.body.operation === operation)).toHaveLength(1);
    });
  }

  it('clears a revoked session on account reads and keeps definitive stale mutations actionable', async () => {
    const h = harness(); await h.client.initialize(); await h.client.getAccountCatalog();
    h.intercept(request => request.operation === 'account.delete' ? json({ code: 'stale_revision' }, 409) : undefined);
    await expect(h.client.deleteAccount(identity)).rejects.toMatchObject({ code: 'stale_revision' });
    expect(h.client.getState().deviceSession).not.toBeNull();
    h.intercept(request => request.operation === 'account.get' ? json({ code: 'session_revoked' }, 401) : undefined);
    await expect(h.client.getAccountCatalog()).rejects.toMatchObject({ code: 'session_revoked' });
    expect(h.client.getState()).toMatchObject({ status: 'signed_out', deviceSession: null, sessionEndReason: 'session_revoked' });
    await h.client.initialize();
    expect(h.client.getState().sessionEndReason).toBe('session_revoked');
    await new Promise(resolve => setTimeout(resolve, 0)); // Allow deferred credential cleanup.
    expect(h.secrets.size).toBe(0);
  });

  it('discards old account responses after revocation and origin replacement', async () => {
    const h = harness(); await h.client.initialize();
    const pending = deferred<Response>();
    const started = deferred<Request>();
    h.intercept((request, url) => {
      if (request.operation === 'account.get') { started.resolve(request); return pending.promise; }
      if (url.endsWith('/revoked')) return json({ code: 'session_revoked' }, 401);
      if (url.endsWith('/auth/attempts')) return json({ transport_version: '1.0', attempt_id: 'attempt-new', poll_secret: 'poll-secret',
        user_code: 'ABCD', verification_uri: 'https://github.com/login/device', expires_at: '2026-09-08T10:10:00Z', interval: 5 });
    });
    const loading = h.client.getAccountCatalog().catch(error => error);
    const original = await started.promise;
    await expect(h.client.request('GET', '/revoked', undefined, { authenticated: true })).rejects.toMatchObject({ code: 'session_revoked' });
    await h.client.connect('https://new-relay.example', 'New desktop');
    pending.resolve(response(original, identity));
    expect(await loading).toMatchObject({ code: 'context_changed' });
    expect(h.client.getState()).toMatchObject({ relayOrigin: 'https://new-relay.example', status: 'authorizing', account: null });
    expect(h.requests.filter(r => r.body.operation === 'sessions.list')).toHaveLength(0);
  });

  it('grants all current permissions in the v1 association API', async () => {
    const h = harness();
    const state = h.values.macro_pilot_native_v1 as Record<string, unknown>;
    state.instance = { ref: { instance_id: 'instance-demo' } };
    await h.client.initialize();
    h.intercept((_request, url) => url.endsWith('/resolve') ? json({ status: 'granted' }) : undefined);
    await h.client.resolveAccess('access-demo', 'grant');
    expect(h.requests.at(-1)?.body as unknown).toEqual({ transport_version: '1.0', verdict: 'grant', permissions: ['supervise', 'respond', 'approve_tools', 'review'] });
  });
  it('treats a revoked caller acknowledgement as uncertain and rejects stale captures', async () => {
    const h = harness(); await h.client.initialize(); await h.client.getAccountCatalog();
    h.intercept(request => request.operation === 'sessions.revoke_all' ? json({ code: 'session_revoked' }, 401) : undefined);
    await expect(h.client.revokeAllSessions()).resolves.toEqual({ revocationConfirmed: false });
    expect(h.client.getState().deviceSession).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 0)); // Allow deferred credential cleanup.
    expect(h.secrets.size).toBe(0);
    const expired = harness(); await expired.client.initialize();
    expired.intercept(request => request.operation === 'sessions.list' ? response(request, {
      page: { ...page, observed_at: '2026-09-08T09:50:00Z', expires_at: '2026-09-08T09:55:00Z' }, items: devices,
    }) : undefined);
    await expect(expired.client.getAccountCatalog()).rejects.toMatchObject({ code: 'snapshot_expired' });
  });

  it('retains failed secret cleanup for startup and blocks reusing its credentials', async () => {
    const h = harness(); await h.client.initialize(); await h.client.getAccountCatalog();
    const remove = h.deps.secretDelete;
    h.deps.secretDelete = async scope => { if (scope.kind === 'instance_key') throw new Error('vault locked'); await remove(scope); };
    await expect(h.client.deleteAccount(identity)).resolves.toEqual({ revocationConfirmed: true });
    expect(h.client.getState().deviceSession).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 0)); // Allow deferred credential cleanup.
    expect(h.secrets.has('session_token:session-demo')).toBe(false);
    expect(h.values.macro_pilot_native_v1).toHaveProperty('pendingSecretCleanup');
    await expect(h.client.getAccountCatalog()).rejects.toMatchObject({ code: 'unauthorized' });
    h.deps.secretDelete = remove;
    await new MacroPilotNativeClient(h.deps).initialize();
    await new Promise(resolve => setTimeout(resolve, 0)); // Allow deferred credential cleanup.
    expect(h.secrets.size).toBe(0);
    expect(h.values.localData).toEqual(h.localData);
  });

  it('deletes the bearer even if relay metadata cannot be cleared', async () => {
    const h = harness(); await h.client.initialize(); await h.client.getAccountCatalog();
    h.deps.setStateValue = async () => { throw new Error('storage unavailable'); };
    await expect(h.client.deleteAccount(identity)).rejects.toMatchObject({ code: 'vault_unavailable' });
    expect(h.client.getState().deviceSession).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 0)); // Allow deferred credential cleanup.
    expect(h.secrets.size).toBe(0);
    await expect(h.client.request('GET', '/me', undefined, { authenticated: true })).rejects.toMatchObject({ code: 'unauthorized' });
    expect(h.values.localData).toEqual(h.localData);
  });

  for (const operation of ['session.revoke', 'sessions.revoke_all', 'account.delete', 'session.logout'] as const) {
    it(`normalizes a failed response body after ${operation} and prevents bearer replay`, async () => {
      const h = harness(); await h.client.initialize(); await h.client.getAccountCatalog();
      h.intercept(request => request.operation === operation ? new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError('connection reset while reading body')); },
      }), { status: 200 }) : undefined);
      const result = operation === 'session.revoke' ? await h.client.revokeSession('session-demo') :
        operation === 'sessions.revoke_all' ? await h.client.revokeAllSessions() :
          operation === 'account.delete' ? await h.client.deleteAccount(identity) : await h.client.logout();
      expect(result).toEqual({ revocationConfirmed: false });
      await new Promise(resolve => setTimeout(resolve, 0)); // Allow deferred credential cleanup.
      expect(h.secrets.size).toBe(0);
      expect(h.client.getState().deviceSession).toBeNull();
      const sent = h.requests.length;
      await expect(h.client.getAccountCatalog()).rejects.toMatchObject({ code: 'unauthorized' });
      expect(h.requests).toHaveLength(sent);
      expect(h.values.localData).toEqual(h.localData);
    });
  }

  for (const phase of ['headers', 'body'] as const) {
    it(`lets logout cancel a stalled ${phase} read without allowing concurrent mutations`, async () => {
      const h = harness(); await h.client.initialize();
      const started = deferred<Request>();
      const logoutStarted = deferred<Request>();
      const pendingRead = deferred<Response>();
      const pendingLogout = deferred<Response>();
      let bodyCancelled = false;
      const bodyReading = deferred<void>();
      let readSignal: AbortSignal | null | undefined;
      const originalFetch = h.deps.fetch;
      h.deps.fetch = (url, init) => {
        if (String(init?.body).includes('account.get')) readSignal = init?.signal;
        return originalFetch(url, init);
      };
      h.intercept(request => {
        if (request.operation === 'account.get') {
          started.resolve(request);
          return phase === 'headers' ? pendingRead.promise : new Response(new ReadableStream({ pull() { bodyReading.resolve(); }, cancel() { bodyCancelled = true; } }, { highWaterMark: 0 }));
        }
        if (request.operation === 'session.logout') { logoutStarted.resolve(request); return pendingLogout.promise; }
      });
      const read = h.client.getAccountCatalog().catch(error => error);
      const original = await started.promise;
      if (phase === 'body') await bodyReading.promise;
      const logout = h.client.logout();
      const logoutRequest = await logoutStarted.promise;
      expect(readSignal?.aborted).toBe(true);
      expect(await read).toMatchObject({ code: 'context_changed' });
      await expect(h.client.logout()).rejects.toMatchObject({ code: 'conflict' });
      await expect(h.client.revokeSession('session-other')).rejects.toMatchObject({ code: 'conflict' });
      pendingLogout.resolve(response(logoutRequest, { outcome: 'applied', revision: 5 }));
      await expect(logout).resolves.toEqual({ revocationConfirmed: true });
      await new Promise(resolve => setTimeout(resolve, 0)); // Allow deferred credential cleanup.
      expect(h.secrets.size).toBe(0);
      if (phase === 'body') expect(bodyCancelled).toBe(true);
      pendingRead.resolve(response(original, identity));
      expect(h.requests.filter(request => request.body.operation === 'sessions.list')).toHaveLength(0);
    });
  }

  it('bounds an account request even if transport ignores its abort signal', async () => {
    const h = harness(); await h.client.initialize();
    const deadline = new AbortController();
    const timeout = spyOn(AbortSignal, 'timeout').mockImplementation(milliseconds => {
      expect(milliseconds).toBe(30_000);
      return deadline.signal;
    });
    try {
      const started = deferred<Request>();
      const pending = deferred<Response>();
      h.intercept(request => { if (request.operation === 'account.get') { started.resolve(request); return pending.promise; } });
      const read = h.client.getAccountCatalog().catch(error => error);
      await started.promise;
      deadline.abort();
      expect(await read).toMatchObject({ code: 'offline' });
      expect(h.client.getState()).toMatchObject({ status: 'offline', lastError: 'offline' });
      expect(h.client.getState().deviceSession).not.toBeNull();
    } finally { timeout.mockRestore(); }
  });

  it.each([false, true])('joins a concurrent session revocation during logout, storage failure=%s', async fail => {
    const h = harness();
    await h.client.initialize();
    const started = deferred<Request>();
    const reply = deferred<Response>();
    const writing = deferred<void>();
    const resume = deferred<void>();
    const save = h.deps.setStateValue;
    h.deps.setStateValue = async (key, value) => {
      writing.resolve();
      await resume.promise;
      if (fail) throw new Error('storage unavailable');
      return save(key, value);
    };
    h.intercept((request, url) => {
      if (request.operation === 'session.logout') { started.resolve(request); return reply.promise; }
      if (url.endsWith('/poll')) return json({ code: 'session_revoked' }, 401);
    });

    let settled = false;
    const logout = h.client.logout().catch(error => error).finally(() => { settled = true; });
    const request = await started.promise;
    const poll = h.client.request('POST', '/poll', {}, { authenticated: true, producer: true }).catch(error => error);
    await writing.promise;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    resume.resolve();
    expect(await poll).toMatchObject({ code: fail ? 'vault_unavailable' : 'session_revoked' });
    if (fail) expect(await logout).toMatchObject({ code: 'vault_unavailable' });
    else {
      expect(await logout).toEqual({ revocationConfirmed: false });
      expect(h.client.getState()).toMatchObject({ status: 'signed_out', lastError: null, sessionEndReason: null, logoutRevocationConfirmed: false });
      expect(h.values.macro_pilot_native_v1).toMatchObject({ deviceSession: null, account: null });
    }
    reply.resolve(response(request, { outcome: 'applied', revision: 5 }));
    expect(h.requests.filter(r => r.body.operation === 'session.logout')).toHaveLength(1);
    expect(h.client.getState().deviceSession).toBeNull();
  });

  it('lets logout preempt the initial session read without restoring stale connection state', async () => {
    const h = harness();
    const started = deferred<void>();
    const pending = deferred<Response>();
    h.intercept((_request, url) => { if (url.endsWith('/me')) { started.resolve(); return pending.promise; } });
    const initialize = h.client.initialize().catch(error => error);
    await started.promise;
    await expect(h.client.logout()).resolves.toEqual({ revocationConfirmed: true });
    expect(await initialize).toMatchObject({ code: 'context_changed' });
    pending.resolve(json({ account, device_session: session }));
    expect(h.client.getState()).toMatchObject({ status: 'signed_out', deviceSession: null, account: null });
    await new Promise(resolve => setTimeout(resolve, 0)); // Allow deferred credential cleanup.
    expect(h.secrets.size).toBe(0);
  });

  it.each([false, true])('keeps logout final when an older metadata write settles, rejected=%s', async (rejectWrite) => {
    const h = harness();
    const writing = deferred<void>();
    const resume = deferred<void>();
    const removed = deferred<void>();
    const setState = h.deps.setStateValue;
    const deleteSecret = h.deps.secretDelete;
    let held = false;
    h.deps.setStateValue = async (key, value) => {
      if (!held && (value as { deviceSession?: unknown }).deviceSession) {
        held = true; writing.resolve(); await resume.promise;
        if (rejectWrite) throw new Error('native persistence failed');
      }
      return setState(key, value);
    };
    h.deps.secretDelete = async scope => { await deleteSecret(scope); if (!h.secrets.size) removed.resolve(); };
    const initializing = h.client.initialize().catch(error => error);
    await writing.promise;
    const logout = h.client.logout();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(h.client.getState()).toMatchObject({ status: 'signed_out', deviceSession: null });
    await expect(h.client.contentSecretValues()).rejects.toMatchObject({ code: 'unauthorized' });
    resume.resolve();
    await expect(logout).resolves.toEqual({ revocationConfirmed: true });
    await removed.promise;
    expect(h.secrets.size).toBe(0);
    expect(await initializing).toMatchObject({ code: 'context_changed' });
    expect(h.client.getState()).toMatchObject({ status: 'signed_out', deviceSession: null, account: null });
    expect(h.values.macro_pilot_native_v1).toMatchObject({ deviceSession: null, account: null, instance: null });
    expect(h.values.localData).toEqual(h.localData);
    expect((await new MacroPilotNativeClient(h.deps).initialize()).deviceSession).toBeNull();
  });

});

describe('silent native recovery', () => {
  it('rechecks the session once for the matching suspended generation without explicit resume', async () => {
    const h = harness();
    let notify!: Parameters<NonNullable<PilotClientDependencies['vaultSubscribe']>>[0];
    h.deps.vaultSubscribe = async listener => { notify = listener; return () => undefined; };
    h.deps.vaultActivate = async () => ({ generation: '2', status: 'ready' });
    h.deps.vaultResume = async () => { throw Error('Interactive recovery must not be called'); };
    await h.client.initialize();
    notify({ generation: '3', status: 'suspended' });
    notify({ generation: '2', status: 'ready' });
    expect(h.client.getState().vaultStatus).toBe('suspended');
    notify({ generation: '3', status: 'ready' });
    notify({ generation: '3', status: 'ready' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(h.client.getState()).toMatchObject({ status: 'connected', vaultStatus: 'ready', lastError: null });
    expect(h.requests.filter(request => request.url.endsWith('/me'))).toHaveLength(2);
  });

  it.each(['logout', 'cancelled', 'intervention_required'] as const)('ignores ready after %s', async transition => {
    const h = harness();
    let notify!: Parameters<NonNullable<PilotClientDependencies['vaultSubscribe']>>[0];
    h.deps.vaultSubscribe = async listener => { notify = listener; return () => undefined; };
    h.deps.vaultActivate = async () => ({ generation: '2', status: 'ready' });
    h.deps.vaultInvalidate = async () => ({ generation: '4', status: 'suspended' });
    await h.client.initialize();
    notify({ generation: '3', status: 'suspended' });
    if (transition === 'logout') await h.client.logout();
    else notify({ generation: '3', status: transition });
    notify({ generation: '3', status: 'ready' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(h.client.getState().status).not.toBe('connected');
    expect(h.requests.filter(request => request.url.endsWith('/me'))).toHaveLength(1);
  });
});

it.each(['silent', 'explicit'] as const)('keeps pre-lock persistence behind fresh %s verification', async mode => {
  const h = harness();
  let notify!: Parameters<NonNullable<PilotClientDependencies['vaultSubscribe']>>[0];
  h.deps.vaultSubscribe = async listener => { notify = listener; return () => undefined; };
  h.deps.vaultActivate = async () => ({ generation: '2', status: 'ready' });
  h.deps.vaultResume = async () => ({ generation: '3', status: 'ready' });
  const entered = deferred<void>();
  const pending = deferred<void>();
  const fresh = deferred<Response>();
  const write = h.deps.setStateValue;
  let once = true;
  h.deps.setStateValue = async (key, value) => {
    if (once) { once = false; entered.resolve(); await pending.promise; }
    return write(key, value);
  };
  let me = 0;
  h.intercept((_body, url) => { if (url.endsWith('/me') && ++me === 2) return fresh.promise; });
  const observations: string[] = [];
  h.client.subscribe(() => observations.push(h.client.getState().status));
  const restoring = h.client.initialize();
  await entered.promise;
  notify({ generation: '3', status: 'suspended' });
  observations.length = 0;
  let recovery: Promise<void> | undefined;
  if (mode === 'silent') notify({ generation: '3', status: 'ready' });
  else recovery = h.client.resumeVaultAccess();
  await new Promise(resolve => setTimeout(resolve, 0));
  pending.resolve();
  await restoring;
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(me).toBe(2);
  expect(observations).not.toContain('connected');
  expect(observations).not.toContain('offline');
  expect(h.client.getState()).toMatchObject({ status: 'vault_unavailable', vaultStatus: 'ready' });
  fresh.resolve(json({ account, device_session: session }));
  await recovery;
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(h.client.getState().status).toBe('connected');
});

it('requires fresh verification when startup discovers an already suspended native lease', async () => {
  const h = harness();
  let notify!: Parameters<NonNullable<PilotClientDependencies['vaultSubscribe']>>[0];
  h.deps.vaultSubscribe = async listener => { notify = listener; return () => undefined; };
  h.deps.vaultActivate = async () => ({ generation: '3', status: 'suspended' });
  const fresh = deferred<Response>();
  h.intercept((_body, url) => url.endsWith('/me') ? fresh.promise : undefined);
  await h.client.initialize();
  notify({ generation: '3', status: 'ready' });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(h.requests.filter(request => request.url.endsWith('/me'))).toHaveLength(1);
  expect(h.client.getState()).toMatchObject({ status: 'vault_unavailable', vaultStatus: 'ready' });
  await expect(h.client.request('POST', '/instances/instance-demo/deliveries/poll', {},
    { authenticated: true, producer: true })).rejects.toMatchObject({ code: 'vault_suspended' });
  fresh.resolve(json({ account, device_session: session }));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(h.client.getState().status).toBe('connected');
});
