import { describe, expect, mock, test } from 'bun:test';
import {
  TauriAppUpdaterClient,
  type NativeUpdaterBindings,
} from './appUpdater';
import type { NativeStagedUpdateDto } from './tauriIpc';

const snapshot = (currentVersion = '0.1.0', overrides: Partial<NativeStagedUpdateDto> = {}) => ({
  currentVersion,
  update: {
    currentVersion,
    version: '0.2.0',
    date: '2026-08-19T10:20:30Z',
    notes: '## Changes',
    target: 'stable-windows-x86_64',
    sha256: 'abc',
    packageSize: 12,
    phase: 'staged',
    activationAttempts: 0,
    error: null,
    ...overrides,
  } satisfies NativeStagedUpdateDto,
});

const createFixture = (currentVersion = '0.1.0') => {
  let progressListener: ((event: {
    type: 'started' | 'progress' | 'finished';
    contentLength?: number;
    chunkLength?: number;
  }) => void) | null = null;
  const status = mock(async () => ({ currentVersion, update: null }));
  const checkAndStage = mock(async () => {
    progressListener?.({ type: 'started', contentLength: 12 });
    progressListener?.({ type: 'progress', chunkLength: 12 });
    progressListener?.({ type: 'finished' });
    return snapshot(currentVersion);
  });
  const installNow = mock(async () => true);
  const discard = mock(async () => undefined);
  const unlisten = mock(() => undefined);
  const bindings: NativeUpdaterBindings = {
    status,
    checkAndStage,
    installNow,
    discard,
    listenForProgress: mock(async (listener) => {
      progressListener = listener;
      return unlisten;
    }),
  };
  return { bindings, checkAndStage, discard, installNow, status, unlisten };
};

describe('TauriAppUpdaterClient', () => {
  test('stages an update and maps native progress', async () => {
    const fixture = createFixture();
    const client = new TauriAppUpdaterClient(async () => fixture.bindings);
    const events: unknown[] = [];

    await expect(client.checkAndDownload((event) => events.push(event))).resolves.toEqual({
      currentVersion: '0.1.0',
      update: {
        currentVersion: '0.1.0',
        version: '0.2.0',
        date: '2026-08-19T10:20:30Z',
        notes: '## Changes',
        activationAttempts: 0,
        activationPhase: 'staged',
        activationError: null,
      },
    });
    expect(fixture.checkAndStage).toHaveBeenCalledWith();
    expect(events).toEqual([
      { type: 'started', contentLength: 12 },
      { type: 'progress', chunkLength: 12 },
      { type: 'finished' },
    ]);
    expect(fixture.unlisten).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['unconfirmed', 'activating', 'UPDATE_ACTIVATION_UNCONFIRMED', 'UPDATE_ACTIVATION_UNCONFIRMED'],
    ['activating', 'activating', null, null],
    ['failed', 'failed', null, 'UPDATE_ACTIVATION_FAILED'],
  ] as const)('preserves the %s state on both snapshot paths', async (
    activationPhase, phase, error, activationError,
  ) => {
    const fixture = createFixture();
    const result = snapshot('0.1.0', { phase, error, activationAttempts: 1 });
    const client = new TauriAppUpdaterClient(async () => ({
      ...fixture.bindings,
      status: async () => result,
      checkAndStage: async () => result,
    }));

    for (const response of [await client.status(), await client.checkAndDownload(() => {})]) {
      expect(response.update).toMatchObject({ activationPhase, activationError, activationAttempts: 1 });
    }
    expect(fixture.installNow).not.toHaveBeenCalled();
  });

  test('drops an activation once the requested version is running', async () => {
    const fixture = createFixture();
    const result = snapshot('0.1.0', { phase: 'activating' });
    result.currentVersion = result.update.version;
    const client = new TauriAppUpdaterClient(async () => ({
      ...fixture.bindings,
      status: async () => result,
    }));
    expect(await client.status()).toEqual({ currentVersion: '0.2.0', update: null });
  });

  test('delegates installation and discard to the native updater', async () => {
    const fixture = createFixture();
    const client = new TauriAppUpdaterClient(async () => fixture.bindings);

    expect(await client.installAndRelaunch('0.2.0', ['approved'])).toBe(true);
    expect(fixture.installNow).toHaveBeenCalledWith('0.2.0', ['approved']);
    await client.reset();

    expect(fixture.installNow).toHaveBeenCalledTimes(1);
    expect(fixture.discard).toHaveBeenCalledTimes(1);
  });
});
