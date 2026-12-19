import { describe, expect, it, mock } from 'bun:test';

const actualTauriIpc = await import('./tauriIpc');

let nativeWebFetchMock: ReturnType<typeof mock>;
let nativeWebCancelMock: ReturnType<typeof mock>;
let importCounter = 0;

const loadWebFetch = async (options: { tauriAvailable?: boolean } = {}) => {
  mock.restore();
  nativeWebFetchMock = mock();
  nativeWebCancelMock = mock(async () => true);
  mock.module('./tauriIpc', () => ({
    ...actualTauriIpc,
    isTauriAvailable: () => options.tauriAvailable ?? false,
    webFetchExecute: nativeWebFetchMock,
    cancelWebFetchExecution: nativeWebCancelMock,
  }));
  importCounter += 1;
  return import(`./webFetch.ts?web-fetch-test=${importCounter}`);
};

describe('web page fetching', () => {
  it('waits for admitted native cleanup after abort and forwards the exact tool owner', async () => {
    const { fetchWebPage } = await loadWebFetch({ tauriAvailable: true });
    let release!: (value: unknown) => void;
    nativeWebFetchMock.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const controller = new AbortController();
    const chatAdmission = { context: { handle: 'local-handle', runtime: 'local-browser' },
      identity: { conversationId: 'chat', turnId: 'turn', messageId: 'message', callId: 'call' } };
    let finished = false;
    const work = fetchWebPage('https://example.com/article', controller.signal, chatAdmission)
      .then(() => { finished = true; }, (error: unknown) => { finished = true; throw error; });
    const rejected = work.then(() => null, (error: unknown) => error);
    controller.abort();
    await Promise.resolve();
    expect(finished).toBe(false);
    expect(nativeWebFetchMock.mock.calls[0]?.[0]?.chatAdmission).toEqual(chatAdmission);
    expect(nativeWebCancelMock).toHaveBeenCalledTimes(1);
    release({ url: 'https://example.com/article', contentType: 'text/html', bodyBase64: '' });
    expect(await rejected).toMatchObject({ name: 'AbortError' });
  });

  it('cancels native page fetches and does not swallow the abort in favicon fallback', async () => {
    const { fetchWebPage } = await loadWebFetch({ tauriAvailable: true });
    let resolveNative!: (resource: never) => void;
    nativeWebFetchMock.mockImplementationOnce(() => new Promise<never>((resolve) => {
      resolveNative = resolve;
    }));
    const controller = new AbortController();
    const request = fetchWebPage('https://example.com/article', controller.signal);
    controller.abort();

    await expect(request).rejects.toMatchObject({ name: 'AbortError' });
    const executionId = nativeWebFetchMock.mock.calls[0]?.[0]?.executionId;
    expect(executionId).toEqual(expect.any(String));
    expect(nativeWebCancelMock).toHaveBeenCalledWith(executionId);
    resolveNative(undefined as never);
  });

  it('embeds fetched page favicons as data URLs', async () => {
    const { fetchWebPage } = await loadWebFetch({ tauriAvailable: true });
    nativeWebFetchMock
      .mockResolvedValueOnce({
        url: 'https://example.com/article',
        contentType: 'text/html',
        bodyBase64: btoa(`
        <html>
          <head>
            <title>Macro source</title>
            <link rel="icon" href="/assets/favicon.png" type="image/png">
          </head>
          <body><main>Useful page body for context.</main></body>
        </html>
      `),
      })
      .mockResolvedValueOnce({
        url: 'https://example.com/assets/favicon.png',
        contentType: 'image/png',
        bodyBase64: 'AQIDBA==',
      });

    const result = await fetchWebPage('https://example.com/article');

    expect(nativeWebFetchMock).toHaveBeenNthCalledWith(
      2,
      {
        url: 'https://example.com/assets/favicon.png',
        resourceKind: 'favicon',
      },
    );
    expect(result).toEqual(
      expect.objectContaining({
        url: 'https://example.com/article',
        title: 'Macro source',
        snippet: 'Useful page body for context.',
        content: 'Useful page body for context.',
        favicon: 'data:image/png;base64,AQIDBA==',
      }),
    );
  });

  it('keeps page fetches successful when favicon fetching fails', async () => {
    const { fetchWebPage } = await loadWebFetch({ tauriAvailable: true });
    nativeWebFetchMock
      .mockResolvedValueOnce({
        url: 'https://example.com/no-icon',
        contentType: 'text/html',
        bodyBase64: btoa(`
        <html>
          <head><title>No icon</title></head>
          <body><main>Context still matters.</main></body>
        </html>
      `),
      })
      .mockRejectedValueOnce(new Error('favicon unavailable'));

    const result = await fetchWebPage('https://example.com/no-icon');

    expect(nativeWebFetchMock).toHaveBeenNthCalledWith(
      2,
      {
        url: 'https://example.com/favicon.ico',
        resourceKind: 'favicon',
      },
    );
    expect(result.favicon).toBeUndefined();
    expect(result.content).toBe('Context still matters.');
  });

  it('fails closed when the SSRF-confined desktop transport is unavailable', async () => {
    const { fetchWebPage } = await loadWebFetch();

    await expect(fetchWebPage('https://example.com/page')).rejects.toThrow(
      /transport desktop sécurisé/,
    );
    expect(nativeWebFetchMock).not.toHaveBeenCalled();
  });
});
