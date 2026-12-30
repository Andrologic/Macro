import { describe, expect, mock, test } from 'bun:test';
import type {
  AppUpdateDownloadEvent,
  AppUpdaterClient,
} from '../services/appUpdater';
import { createAppUpdateStore } from './useAppUpdateStore';

const delay = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const update = {
  currentVersion: '0.1.0',
  version: '0.1.1',
  date: '2026-08-19T10:00:00Z',
  notes: '## Changes',
  activationAttempts: 0,
  activationError: null,
};

const buildClient = (options?: {
  hasUpdate?: boolean;
  downloadError?: Error;
  installError?: Error;
  installDeclined?: boolean;
  stagedError?: string;
}) => {
  const reset = mock(async () => undefined);
  const status = mock(async () => ({
    currentVersion: '0.1.0',
    update: options?.stagedError
      ? { ...update, activationError: options.stagedError }
      : null,
  }));
  const checkAndDownload = mock(async (
    onEvent: (event: AppUpdateDownloadEvent) => void,
  ) => {
    if (options?.hasUpdate === false) {
      return { currentVersion: '0.1.0', update: null };
    }
    onEvent({ type: 'started', contentLength: 100 });
    onEvent({ type: 'progress', chunkLength: 40 });
    if (options?.downloadError) throw options.downloadError;
    onEvent({ type: 'progress', chunkLength: 60 });
    onEvent({ type: 'finished' });
    return { currentVersion: '0.1.0', update };
  });
  const client: AppUpdaterClient = {
    status,
    checkAndDownload,
    installAndRelaunch: mock(async () => {
      if (options?.installError) throw options.installError;
      return !options?.installDeclined;
    }),
    reset,
  };
  return { checkAndDownload, client, reset, status };
};

describe('app update store', () => {
  test('shows an up-to-date result only for an explicit check', async () => {
    const { client } = buildClient({ hasUpdate: false });
    const store = createAppUpdateStore(client, 5);

    expect(await store.getState().checkForUpdates()).toBe('upToDate');
    expect(store.getState().phase).toBe('upToDate');
    await delay(10);
    expect(store.getState().phase).toBe('idle');

    expect(await store.getState().checkForUpdates({ explicit: false })).toBe('upToDate');
    expect(store.getState().phase).toBe('idle');
  });

  test('waits for an in-flight check before discarding its staged result', async () => {
    let finishCheck!: () => void;
    let emitEvent!: (event: AppUpdateDownloadEvent) => void;
    const checkFinished = new Promise<void>((resolve) => { finishCheck = resolve; });
    const calls: string[] = [];
    const client: AppUpdaterClient = {
      status: mock(async () => ({ currentVersion: '0.1.0', update: null })),
      checkAndDownload: mock(async (onEvent: (event: AppUpdateDownloadEvent) => void) => {
        emitEvent = onEvent;
        calls.push('check');
        await checkFinished;
        calls.push('staged');
        return { currentVersion: '0.1.0', update };
      }),
      installAndRelaunch: mock(async () => true),
      reset: mock(async () => { calls.push('discard'); }),
    };
    const store = createAppUpdateStore(client);

    const checking = store.getState().checkForUpdates({ explicit: false });
    await store.getState().initialize();
    expect(client.status).not.toHaveBeenCalled();
    const resetting = store.getState().reset();
    expect(store.getState()).toMatchObject({
      phase: 'idle',
      availableUpdate: null,
      checkInProgress: false,
    });
    emitEvent({ type: 'started', contentLength: 100 });
    emitEvent({ type: 'progress', chunkLength: 100 });
    expect(store.getState()).toMatchObject({
      phase: 'idle',
      availableUpdate: null,
      downloadedBytes: 0,
    });
    finishCheck();
    await Promise.all([checking, resetting]);

    expect(calls).toEqual(['check', 'staged', 'discard']);
    expect(store.getState().phase).toBe('idle');
  });

  test('invalidates an in-flight initialization before resetting the channel', async () => {
    let finishStatus!: (value: { currentVersion: string; update: typeof update }) => void;
    const statusResult = new Promise<{ currentVersion: string; update: typeof update }>((resolve) => {
      finishStatus = resolve;
    });
    const reset = mock(async () => undefined);
    const client: AppUpdaterClient = {
      status: mock(() => statusResult),
      checkAndDownload: mock(async () => ({ currentVersion: '0.1.0', update: null })),
      installAndRelaunch: mock(async () => true),
      reset,
    };
    const store = createAppUpdateStore(client);

    const initializing = store.getState().initialize();
    const resetting = store.getState().reset();
    finishStatus({ currentVersion: '0.1.0', update });
    await Promise.all([initializing, resetting]);

    expect(reset).toHaveBeenCalledTimes(1);
    expect(store.getState()).toMatchObject({
      phase: 'idle',
      availableUpdate: null,
      currentVersion: null,
    });
  });

  test('downloads an available update and records progress', async () => {
    const { client } = buildClient();
    const store = createAppUpdateStore(client);

    expect(await store.getState().checkForUpdates()).toBe('ready');
    expect(store.getState()).toMatchObject({
      phase: 'ready',
      currentVersion: '0.1.0',
      downloadedBytes: 100,
      totalBytes: 100,
      availableUpdate: { version: '0.1.1' },
    });
  });

  for (const source of ['status', 'checkAndDownload'] as const) {
    test(`${source} keeps a running installer active without checking or installing again`, async () => {
      const { client } = buildClient();
      const active = { ...update, activationPhase: 'activating' as const };
      const snapshot = mock(async () => ({ currentVersion: update.currentVersion, update: active }));
      const store = createAppUpdateStore({ ...client, [source]: snapshot });

      if (source === 'status') await store.getState().initialize();
      else expect(await store.getState().checkForUpdates()).toBe('installing');

      expect(await store.getState().checkForUpdates({ explicit: false })).toBe('installing');
      expect(await store.getState().installAndRestart([])).toEqual({ outcome: 'cancelled' });
      expect(store.getState()).toMatchObject({
        phase: 'installing', availableUpdate: active, error: null, errorOperation: null,
        checkInProgress: false,
      });
      expect(snapshot).toHaveBeenCalledTimes(1);
      expect(client.checkAndDownload).not.toHaveBeenCalled();
      expect(client.installAndRelaunch).not.toHaveBeenCalled();
    });

    test(`${source} preserves an unconfirmed activation for manual retry`, async () => {
      const { client } = buildClient();
      const interrupted = {
        ...update,
        activationPhase: 'unconfirmed' as const,
        activationError: 'UPDATE_ACTIVATION_UNCONFIRMED',
      };
      const snapshot = mock(async () => ({ currentVersion: update.currentVersion, update: interrupted }));
      const store = createAppUpdateStore({ ...client, [source]: snapshot });

      if (source === 'status') await store.getState().initialize();
      else expect(await store.getState().checkForUpdates()).toBe('error');

      expect(await store.getState().checkForUpdates({ explicit: false })).toBe('error');
      expect(snapshot).toHaveBeenCalledTimes(1);
      expect(client.checkAndDownload).not.toHaveBeenCalled();
      expect(store.getState()).toMatchObject({
        phase: 'error', errorOperation: 'install', availableUpdate: interrupted,
        error: 'The update could not be installed',
      });
      expect(await store.getState().installAndRestart([])).toEqual({ outcome: 'started' });
      expect(client.installAndRelaunch).toHaveBeenCalledTimes(1);
    });
  }

  test('clears the installing state once the new version is reported as current', async () => {
    const { client } = buildClient();
    const store = createAppUpdateStore(client);
    store.setState({ phase: 'installing', availableUpdate: { ...update, activationPhase: 'activating' } });
    client.status = async () => ({ currentVersion: update.version, update: null });
    await store.getState().initialize();
    expect(store.getState()).toMatchObject({ phase: 'idle', availableUpdate: null, currentVersion: update.version });
  });

  test('reports an installation error when the checked update failed activation', async () => {
    const { client } = buildClient();
    const failedUpdate = { ...update, activationError: 'Activation failed' };
    const store = createAppUpdateStore({
      ...client,
      checkAndDownload: async () => ({ currentVersion: update.currentVersion, update: failedUpdate }),
    });

    expect(await store.getState().checkForUpdates()).toBe('error');
    expect(store.getState()).toMatchObject({
      phase: 'error',
      errorOperation: 'install',
      error: 'The update could not be installed',
      availableUpdate: failedUpdate,
    });
  });

  test('leaves the localized check failure heading to the UI without duplicating it as a detail', async () => {
    const { client } = buildClient();
    const offline = async () => { throw new Error('offline'); };
    const store = createAppUpdateStore({ ...client, status: offline, checkAndDownload: offline });
    const failure = { phase: 'error', errorOperation: 'check', error: null };

    await store.getState().initialize();
    expect(store.getState()).toMatchObject(failure);
    expect(await store.getState().checkForUpdates({ explicit: true })).toBe('error');
    expect(store.getState()).toMatchObject(failure);
  });

  test('classifies a failure after progress as a download error', async () => {
    const { client } = buildClient({ downloadError: new Error('offline') });
    const store = createAppUpdateStore(client);

    expect(await store.getState().checkForUpdates()).toBe('error');
    expect(store.getState()).toMatchObject({
      phase: 'error',
      error: 'The update could not be downloaded',
      errorOperation: 'download',
    });
  });

  test('restores a staged installation error from native state', async () => {
    const { client } = buildClient({ stagedError: 'installation failed' });
    const store = createAppUpdateStore(client);

    await store.getState().initialize();
    expect(store.getState()).toMatchObject({
      phase: 'error',
      errorOperation: 'install',
      error: 'The update could not be installed',
      availableUpdate: { version: '0.1.1' },
    });
  });

  test('installs only when an update is ready', async () => {
    const { client } = buildClient();
    const store = createAppUpdateStore(client);

    expect(await store.getState().installAndRestart([])).toEqual({ outcome: 'cancelled' });
    await store.getState().checkForUpdates();
    expect(await store.getState().installAndRestart([])).toEqual({ outcome: 'started' });
    expect(client.installAndRelaunch).toHaveBeenCalledTimes(1);
  });

  test('a stale status cannot make an already started installation available again', async () => {
    const { client } = buildClient();
    let finishStatus!: () => void;
    const gate = new Promise<void>((resolve) => { finishStatus = resolve; });
    client.status = async () => {
      await gate;
      return { currentVersion: update.currentVersion, update };
    };
    const store = createAppUpdateStore(client);
    await store.getState().checkForUpdates();
    const previousStatus = store.getState().initialize();
    expect(await store.getState().installAndRestart([])).toEqual({ outcome: 'started' });

    finishStatus();
    await previousStatus;
    expect(store.getState().phase).toBe('installing');
    expect(await store.getState().installAndRestart([])).toEqual({ outcome: 'cancelled' });
    expect(client.installAndRelaunch).toHaveBeenCalledTimes(1);
  });

  test('keeps the staged update ready when native downgrade confirmation is declined', async () => {
    const { client } = buildClient({ installDeclined: true });
    const store = createAppUpdateStore(client);
    await store.getState().checkForUpdates();

    expect(await store.getState().installAndRestart([])).toEqual({ outcome: 'cancelled' });
    expect(store.getState()).toMatchObject({
      phase: 'ready',
      error: null,
      availableUpdate: { version: '0.1.1' },
    });
  });

  for (const shutdownStarted of [false, true]) {
    test(`preserves the native retirement decision on preparation failure (${shutdownStarted})`, async () => {
      const installError = Object.assign(new Error(), { code: 'UPDATE_PREPARATION_FAILED', shutdownStarted });
      const { client } = buildClient({ installError });
      const store = createAppUpdateStore(client);
      await store.getState().checkForUpdates();
      expect(await store.getState().installAndRestart(['approved'])).toEqual({ outcome: 'prepareFailed', shutdownStarted });
      expect(client.installAndRelaunch).toHaveBeenCalledWith(update.version, ['approved']);
      expect(store.getState().phase).toBe('ready');
    });
  }

  test('keeps the staged update when installation fails and permits retry', async () => {
    const { client } = buildClient({ installError: new Error('installer rejected') });
    const store = createAppUpdateStore(client);
    await store.getState().checkForUpdates();

    expect(await store.getState().installAndRestart([])).toEqual({ outcome: 'installFailed', shutdownStarted: true });
    expect(store.getState()).toMatchObject({
      phase: 'error',
      error: 'The update could not be installed',
      availableUpdate: { version: '0.1.1' },
    });
  });
  test('releases installing state when the native cache has disappeared and permits redownload', async () => {
    const { client } = buildClient({ installError: new Error('UPDATE_STAGED_PACKAGE_MISSING') });
    const store = createAppUpdateStore(client);
    await store.getState().checkForUpdates();
    store.getState().openDetails();
    expect(await store.getState().installAndRestart([])).toEqual({ outcome: 'installFailed', shutdownStarted: true });
    expect(store.getState().phase).toBe('error');
    store.getState().closeDetails();
    expect(store.getState().detailsOpen).toBe(false);
    await store.getState().reset();
    expect(await store.getState().checkForUpdates()).toBe('ready');
  });

  test('clears a staged update when resetting the native cache fails', async () => {
    const resetError = new Error('cache reset denied');
    const { client, reset } = buildClient();
    reset.mockRejectedValueOnce(resetError);
    const store = createAppUpdateStore(client);
    await store.getState().checkForUpdates();

    await expect(store.getState().reset()).rejects.toBe(resetError);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(store.getState()).toMatchObject({
      phase: 'error',
      errorOperation: 'cleanup',
      availableUpdate: null,
      downloadedBytes: 0,
      totalBytes: null,
    });
    expect(await store.getState().installAndRestart([])).toEqual({ outcome: 'cancelled' });
  });

  test('blocks concurrent checks and installs while reset is pending', async () => {
    let rejectReset!: (error: Error) => void;
    const resetError = new Error('cache reset denied');
    const { client, checkAndDownload, reset } = buildClient();
    reset.mockImplementationOnce((): Promise<undefined> => new Promise<undefined>((_, reject) => {
      rejectReset = reject;
    }));
    const store = createAppUpdateStore(client);
    await store.getState().checkForUpdates();

    const resetting = store.getState().reset();
    const checking = store.getState().checkForUpdates();
    const installing = store.getState().installAndRestart([]);

    expect(checkAndDownload).toHaveBeenCalledTimes(1);
    expect(store.getState().phase).toBe('idle');
    await Promise.resolve();
    rejectReset(resetError);

    await expect(resetting).rejects.toBe(resetError);
    expect(await checking).toBe('error');
    expect(await installing).toEqual({ outcome: 'cancelled' });
    expect(checkAndDownload).toHaveBeenCalledTimes(1);
    expect(store.getState()).toMatchObject({
      phase: 'error',
      errorOperation: 'cleanup',
      availableUpdate: null,
    });
  });

  test('keeps failed package details until cleanup succeeds and retries only on explicit checks', async () => {
    const { client, reset, checkAndDownload } = buildClient({ stagedError: 'activation failed' });
    const store = createAppUpdateStore(client);
    await store.getState().initialize();
    store.getState().openDetails();
    reset.mockRejectedValueOnce(new Error('cache busy'));
    const resetting = store.getState().reset();
    expect(store.getState()).toMatchObject({ detailsOpen: true, checkInProgress: true });
    await expect(resetting).rejects.toThrow('cache busy');
    expect(store.getState()).toMatchObject({
      phase: 'error',
      errorOperation: 'cleanup',
      detailsOpen: true,
      availableUpdate: { version: update.version },
      checkInProgress: false,
    });
    expect(store.getState().error).toBeNull();
    expect(await store.getState().installAndRestart([])).toEqual({ outcome: 'cancelled' });
    store.getState().closeDetails();
    expect(await store.getState().checkForUpdates({ explicit: false })).toBe('error');
    expect(reset).toHaveBeenCalledTimes(1);
    reset.mockRejectedValueOnce(new Error('still busy'));
    const retry = store.getState().checkForUpdates({ explicit: true });
    expect(store.getState()).toMatchObject({ errorOperation: 'cleanup', checkInProgress: true });
    expect(await retry).toBe('error');
    expect(store.getState()).toMatchObject({ errorOperation: 'cleanup', checkInProgress: false });
    expect(checkAndDownload).not.toHaveBeenCalled();
    expect(await store.getState().checkForUpdates({ explicit: true })).toBe('ready');
    expect(reset).toHaveBeenCalledTimes(3);
    expect(checkAndDownload).toHaveBeenCalledTimes(1);
    expect(store.getState()).toMatchObject({ error: null, errorOperation: null, detailsOpen: false });
  });

  test('resynchronizes the staged update without discarding it when a channel save fails', async () => {
    const { client, reset } = buildClient();
    const status = mock(async () => ({ currentVersion: update.currentVersion, update }));
    const store = createAppUpdateStore({ ...client, status });
    store.setState({ channel: 'stable' });
    expect(await store.getState().checkForUpdates()).toBe('ready');

    await expect(store.getState().reset(async () => {
      throw new Error('preference rejected');
    })).rejects.toThrow('preference rejected');

    expect(reset).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledTimes(1);
    expect(store.getState()).toMatchObject({
      channel: 'stable', phase: 'ready', availableUpdate: update,
    });
    expect(await store.getState().installAndRestart([])).toEqual({ outcome: 'started' });
    expect(client.installAndRelaunch).toHaveBeenCalledTimes(1);
  });

  test('queues a channel save callback behind an in-flight reset', async () => {
    let finishReset!: () => void;
    const calls: string[] = [];
    const { client, reset } = buildClient();
    reset.mockImplementationOnce(() => new Promise<undefined>((resolve) => {
      finishReset = () => {
        calls.push('first reset');
        resolve(undefined);
      };
    }));
    const store = createAppUpdateStore(client);

    const firstReset = store.getState().reset();
    let callbackFinished = false;
    const queuedReset = store.getState().reset(async () => {
      calls.push('save');
      callbackFinished = true;
      return 'preview' as const;
    });

    await Promise.resolve();
    expect(callbackFinished).toBe(false);
    finishReset();
    await firstReset;
    await queuedReset;

    expect(callbackFinished).toBe(true);
    expect(store.getState().channel).toBe('preview');
    expect(calls).toEqual(['first reset', 'save']);
    expect(reset).toHaveBeenCalledTimes(2);
  });

  test('rejects a check while a queued reset transition is still running', async () => {
    let finishReset!: () => void;
    const { client, reset, checkAndDownload } = buildClient();
    reset.mockImplementationOnce(() => new Promise<undefined>((resolve) => {
      finishReset = () => resolve(undefined);
    }));
    const store = createAppUpdateStore(client);

    const firstReset = store.getState().reset();
    const queuedReset = store.getState().reset(async () => undefined);
    const check = store.getState().checkForUpdates();

    expect(await check).toBe('error');
    expect(checkAndDownload).not.toHaveBeenCalled();
    finishReset();
    await firstReset;
    await queuedReset;
  });

  test('ignores late downloads throughout channel persistence and failed cleanup', async () => {
    const { client, status, reset } = buildClient();
    let finishDownload!: (value: { currentVersion: string; update: typeof update }) => void;
    let emit!: (event: AppUpdateDownloadEvent) => void;
    client.checkAndDownload = (onEvent) => {
      emit = onEvent;
      return new Promise((resolve) => { finishDownload = resolve; });
    };
    let finishSave!: () => void;
    const save = mock(() => new Promise<'preview'>((resolve) => {
      finishSave = () => resolve('preview');
    }));
    reset.mockRejectedValueOnce(new Error('cleanup failed'));
    const store = createAppUpdateStore(client);
    const checking = store.getState().checkForUpdates();
    const resetting = store.getState().reset(save);
    const rejected = resetting.catch((error: unknown) => error);
    emit({ type: 'started', contentLength: 100 });
    finishDownload({ currentVersion: '0.1.0', update });
    expect(await checking).toBe('error');
    await Promise.resolve();
    expect(store.getState().availableUpdate).toBeNull();
    expect(save).toHaveBeenCalledTimes(1);
    expect(await store.getState().installAndRestart([])).toEqual({ outcome: 'cancelled' });
    expect(await store.getState().checkForUpdates()).toBe('error');
    expect(store.getState().channel).toBeNull();
    finishSave();
    expect(await rejected).toEqual(new Error('cleanup failed'));
    expect(store.getState().channel).toBe('preview');
    await expect(store.getState().reset(async () => {
      throw new Error('second save rejected');
    })).rejects.toThrow('second save rejected');
    expect(store.getState()).toMatchObject({ channel: 'preview', errorOperation: 'cleanup' });
    expect(reset).toHaveBeenCalledTimes(1);
    await store.getState().initialize();
    expect(status).not.toHaveBeenCalled();
    expect(store.getState().availableUpdate).toBeNull();
    await store.getState().reset();
    await store.getState().initialize();
    expect(status).toHaveBeenCalledTimes(1);
  });

});
