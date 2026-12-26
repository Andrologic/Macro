import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { setRemoteAuthToken } from './providers/remoteAuthToken';
import {
  canUseRemoteKernel,
  getRemoteToolModePolicy,
} from './remoteKernelApi';

type FetchCall = {
  url: string;
  init?: RequestInit;
};

const ENV_KEYS = [
  'VITE_BACKEND_TRANSPORT',
  'VITE_REMOTE_API_BASE_URL',
  'VITE_REMOTE_BACKEND_URL',
  'VITE_REMOTE_API_PREFIX',
  'VITE_REMOTE_AUTH_TOKEN',
  'VITE_REMOTE_TIMEOUT_MS',
];

const originalEnv: Record<string, string | undefined> = {};
const originalFetch = globalThis.fetch;
let fetchCalls: FetchCall[] = [];

const setEnv = (key: string, value?: string) => {
  if (value === undefined) {
    delete process.env[key];
    return;
  }
  process.env[key] = value;
};

const jsonResponse = (payload: unknown, status = 200): Response => {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
};

describe('remoteKernelApi', () => {
  beforeEach(() => {
    setRemoteAuthToken('test-token');
    fetchCalls = [];
    ENV_KEYS.forEach((key) => {
      originalEnv[key] = process.env[key];
      delete process.env[key];
    });

    globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      fetchCalls.push({ url: String(url), init });
      return jsonResponse({});
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    setRemoteAuthToken(null);
    ENV_KEYS.forEach((key) => {
      setEnv(key, originalEnv[key]);
    });
    globalThis.fetch = originalFetch;
  });

  it('detects remote kernel capability from env', () => {
    setEnv('VITE_BACKEND_TRANSPORT', 'remote');
    setEnv('VITE_REMOTE_API_BASE_URL', 'http://127.0.0.1:8787');
    expect(canUseRemoteKernel()).toBe(true);
  });

  it('calls the mode policy endpoint with apiPrefix and auth header', async () => {
    setEnv('VITE_BACKEND_TRANSPORT', 'remote');
    setEnv('VITE_REMOTE_API_BASE_URL', 'http://127.0.0.1:8787');
    setEnv('VITE_REMOTE_API_PREFIX', '/custom');
    setRemoteAuthToken('token');

    globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      fetchCalls.push({ url: String(url), init });
      return jsonResponse({
        allowed_tool_ids: ['read', 'grep'],
        enforce_macro_only_writes: false,
      });
    }) as unknown as typeof fetch;

    const result = await getRemoteToolModePolicy('Implement', 'project-1');
    expect(result.allowed_tool_ids).toEqual(['read', 'grep']);
    expect(fetchCalls[0].url).toBe(
      'http://127.0.0.1:8787/custom/tools/mode-policy?mode=Implement&projectId=project-1',
    );
    expect((fetchCalls[0].init?.headers as Record<string, string>).Authorization).toBe(
      'Bearer token',
    );
  });

  it('rejects mode policies that do not match the remote contract', async () => {
    setEnv('VITE_BACKEND_TRANSPORT', 'remote');
    setEnv('VITE_REMOTE_API_BASE_URL', 'http://127.0.0.1:8787');
    globalThis.fetch = mock(async () => jsonResponse({ allowed_tool_ids: 'read' })) as unknown as typeof fetch;

    await expect(getRemoteToolModePolicy('Implement')).rejects.toMatchObject({
      code: 'REMOTE_INVALID_RESPONSE',
    });
  });

  it('rejects invalid JSON and oversized remote responses before decoding a payload', async () => {
    setEnv('VITE_BACKEND_TRANSPORT', 'remote');
    setEnv('VITE_REMOTE_API_BASE_URL', 'http://127.0.0.1:8787');
    globalThis.fetch = mock(async () => new Response('{', {
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;

    await expect(getRemoteToolModePolicy('Implement')).rejects.toMatchObject({
      code: 'REMOTE_INVALID_RESPONSE',
    });

    globalThis.fetch = mock(async () => jsonResponse({
      allowed_tool_ids: ['read'],
      enforce_macro_only_writes: false,
      padding: 'x'.repeat(1_228_800),
    })) as unknown as typeof fetch;

    await expect(getRemoteToolModePolicy('Implement')).resolves.toMatchObject({
      allowed_tool_ids: ['read'],
    });

    globalThis.fetch = mock(async () => new Response('ignored', {
      headers: {
        'content-type': 'application/json',
        'content-length': '67108865',
      },
    })) as unknown as typeof fetch;

    await expect(getRemoteToolModePolicy('Implement')).rejects.toMatchObject({
      code: 'REMOTE_RESPONSE_TOO_LARGE',
    });
  });

  it('aborts requests when the configured timeout elapses', async () => {
    let abortObserved = false;

    setEnv('VITE_BACKEND_TRANSPORT', 'remote');
    setEnv('VITE_REMOTE_API_BASE_URL', 'http://127.0.0.1:8787');
    setEnv('VITE_REMOTE_TIMEOUT_MS', '5');

    globalThis.fetch = mock((_url: string | URL | Request, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        signal?.addEventListener('abort', () => {
          abortObserved = true;
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }) as unknown as typeof fetch;

    await expect(getRemoteToolModePolicy('Implement', 'project-1')).rejects.toMatchObject({
      code: 'REMOTE_TIMEOUT',
    });
    expect(abortObserved).toBe(true);
  });

  it('forwards caller cancellation through remote tool policy checks', async () => {
    let abortObserved = false;

    setEnv('VITE_BACKEND_TRANSPORT', 'remote');
    setEnv('VITE_REMOTE_API_BASE_URL', 'http://127.0.0.1:8787');

    globalThis.fetch = mock((_url: string | URL | Request, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        signal?.addEventListener('abort', () => {
          abortObserved = true;
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }) as unknown as typeof fetch;

    const controller = new AbortController();
    const policy = getRemoteToolModePolicy('Implement', undefined, controller.signal);
    controller.abort();

    await expect(policy).rejects.toMatchObject({ name: 'AbortError' });
    expect(abortObserved).toBe(true);
  });

});
