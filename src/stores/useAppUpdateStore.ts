import { create, type StoreApi, type UseBoundStore } from 'zustand';
import {
  appUpdaterClient,
  appUpdateErrorDetail,
  type AppUpdateMetadata,
  type AppUpdaterClient,
} from '../services/appUpdater';
import type { UpdateChannel } from '../services/updateChannels';
import { shutdownStartedAfterFailure } from '../services/windowShutdown';

type BeforeReset = () => Promise<UpdateChannel | void>;

export type AppUpdatePhase =
  | 'idle'
  | 'checking'
  | 'upToDate'
  | 'downloading'
  | 'ready'
  | 'installing'
  | 'error';

export type AppUpdateCheckOutcome = 'upToDate' | 'ready' | 'installing' | 'error';
export type AppInstallResult =
  | { outcome: 'started' | 'cancelled' }
  | { outcome: 'prepareFailed' | 'installFailed'; shutdownStarted: boolean };

const activationState = (update: AppUpdateMetadata) => {
  const failed = Boolean(update.activationError)
    || update.activationPhase === 'unconfirmed'
    || update.activationPhase === 'failed';
  return {
    phase: failed ? 'error' : update.activationPhase === 'activating' ? 'installing' : 'ready',
    availableUpdate: update,
    error: failed ? appUpdateErrorDetail('install') : null,
    errorOperation: failed ? 'install' : null,
  } as const;
};

export interface AppUpdateState {
  channel: UpdateChannel | null;
  phase: AppUpdatePhase;
  currentVersion: string | null;
  availableUpdate: AppUpdateMetadata | null;
  downloadedBytes: number;
  totalBytes: number | null;
  checkInProgress: boolean;
  error: string | null;
  errorOperation: 'check' | 'download' | 'install' | 'cleanup' | null;
  detailsOpen: boolean;
  initialize: () => Promise<void>;
  checkForUpdates: (options?: { explicit?: boolean }) => Promise<AppUpdateCheckOutcome>;
  installAndRestart: (approvedRuns: string[]) => Promise<AppInstallResult>;
  openDetails: () => void;
  closeDetails: () => void;
  reset: (beforeReset?: BeforeReset) => Promise<void>;
}

const INITIAL_STATE = {
  phase: 'idle' as const,
  currentVersion: null,
  availableUpdate: null,
  downloadedBytes: 0,
  totalBytes: null,
  checkInProgress: false,
  error: null,
  errorOperation: null,
  detailsOpen: false,
};

export const createAppUpdateStore = (
  client: AppUpdaterClient,
  upToDateDisplayMs = 4_000,
): UseBoundStore<StoreApi<AppUpdateState>> => {
  let initializePromise: Promise<void> | null = null;
  let checkPromise: Promise<AppUpdateCheckOutcome> | null = null;
  let installPromise: Promise<AppInstallResult> | null = null;
  let resetPromise: Promise<void> | null = null;
  let stateRevision = 0;
  let upToDateTimer: ReturnType<typeof setTimeout> | null = null;

  const clearUpToDateTimer = () => {
    if (upToDateTimer) clearTimeout(upToDateTimer);
    upToDateTimer = null;
  };

  return create<AppUpdateState>((set, get) => {
    const runReset = async (beforeReset?: BeforeReset) => {
      clearUpToDateTimer();
      stateRevision += 1;
      const previous = get();
      const { phase, detailsOpen, errorOperation } = previous;
      // Keep the dialog and any cleanup error visible until the retry succeeds.
      if (!beforeReset && phase === 'error'
        && (errorOperation === 'cleanup' || (detailsOpen && errorOperation === 'install'))) {
        set({ checkInProgress: true });
      } else {
        set(INITIAL_STATE);
      }
      if (initializePromise) await initializePromise;
      if (checkPromise) await checkPromise;
      if (installPromise) await installPromise;

      let channel: UpdateChannel | void;
      try {
        channel = await beforeReset?.();
      } catch (error) {
        // A failed save leaves the old channel and its staged package intact.
        if (errorOperation === 'cleanup') set(previous);
        else await readStatus();
        throw error;
      }
      if (channel) set({ channel });

      try {
        await client.reset();
      } catch (error) {
        set({
          phase: 'error',
          checkInProgress: false,
          errorOperation: 'cleanup',
          error: null,
        });
        throw error;
      }
      set(INITIAL_STATE);
    };

    const startReset = (beforeReset?: BeforeReset) => {
      let resolveReset!: () => void;
      let rejectReset!: (error: unknown) => void;
      const currentReset = new Promise<void>((resolve, reject) => {
        resolveReset = resolve;
        rejectReset = reject;
      });
      resetPromise = currentReset;
      void runReset(beforeReset).then(
        () => {
          if (resetPromise === currentReset) resetPromise = null;
          resolveReset();
        },
        (error) => {
          if (resetPromise === currentReset) resetPromise = null;
          rejectReset(error);
        },
      );
      return currentReset;
    };

    const queueReset = (
      previousReset: Promise<void>,
      beforeReset?: BeforeReset,
    ) => {
      let resolveReset!: () => void;
      let rejectReset!: (error: unknown) => void;
      const queuedReset = new Promise<void>((resolve, reject) => {
        resolveReset = resolve;
        rejectReset = reject;
      });
      resetPromise = queuedReset;
      void (async () => {
        try {
          await previousReset;
        } catch {
          // A queued transition still gets its own cleanup attempt.
        }
        try {
          await runReset(beforeReset);
          resolveReset();
        } catch (error) {
          rejectReset(error);
        } finally {
          if (resetPromise === queuedReset) resetPromise = null;
        }
      })();
      return queuedReset;
    };

    const readStatus = async () => {
      if (initializePromise) return initializePromise;
      const revision = stateRevision;
      initializePromise = (async () => {
        try {
          const result = await client.status();
          if (revision !== stateRevision) return;
          if (!result.update) {
            if (get().availableUpdate?.activationPhase === 'activating') {
              set({ ...INITIAL_STATE, currentVersion: result.currentVersion });
            } else {
              set({ currentVersion: result.currentVersion });
            }
            return;
          }
          const activation = activationState(result.update);
          set({
            ...activation,
            currentVersion: result.currentVersion,
            downloadedBytes: 0,
            totalBytes: activation.phase === 'error' ? null : 0,
          });
        } catch {
          if (revision !== stateRevision) return;
          set({
            phase: 'error',
            error: appUpdateErrorDetail('check'),
            errorOperation: 'check',
          });
        } finally {
          initializePromise = null;
        }
      })();
      return initializePromise;
    };

    return {
      ...INITIAL_STATE,
      channel: null,

      initialize: async () => {
        if (resetPromise || installPromise || checkPromise || get().errorOperation === 'cleanup') return;
        return readStatus();
      },

      checkForUpdates: async (options) => {
        if (resetPromise) return 'error';
        const explicit = options?.explicit !== false;
        if (get().errorOperation === 'cleanup') {
          if (!explicit) return 'error';
          try {
            await get().reset();
          } catch {
            return 'error';
          }
          if (resetPromise) return 'error';
        }
        const revision = stateRevision;
        if (initializePromise) await initializePromise;
        if (revision !== stateRevision) return 'error';
        if (checkPromise) return checkPromise;
        if (get().phase === 'installing') return 'installing';
        if (!explicit && get().errorOperation === 'install') return 'error';

        checkPromise = (async () => {
          clearUpToDateTimer();
          let downloadStarted = false;
          set({
            phase: explicit ? 'checking' : 'idle',
            checkInProgress: true,
            error: null,
            errorOperation: null,
            downloadedBytes: 0,
            totalBytes: null,
          });

          try {
            const result = await client.checkAndDownload((event) => {
              if (revision !== stateRevision) return;
              if (event.type === 'started') {
                downloadStarted = true;
                set({
                  phase: 'downloading',
                  downloadedBytes: 0,
                  totalBytes: event.contentLength,
                });
              } else if (event.type === 'progress') {
                downloadStarted = true;
                set((state) => ({
                  phase: 'downloading',
                  downloadedBytes: state.downloadedBytes + event.chunkLength,
                }));
              }
            });

            if (revision !== stateRevision) return 'error';

            if (!result.update) {
              set({
                phase: explicit ? 'upToDate' : 'idle',
                currentVersion: result.currentVersion,
                availableUpdate: null,
              });
              if (explicit) {
                upToDateTimer = setTimeout(() => {
                  if (get().phase === 'upToDate') set({ phase: 'idle' });
                  upToDateTimer = null;
                }, upToDateDisplayMs);
              }
              return 'upToDate';
            }

            const activation = activationState(result.update);
            set((state) => ({
              ...activation,
              currentVersion: result.currentVersion,
              downloadedBytes: state.totalBytes ?? state.downloadedBytes,
            }));
            return activation.phase;
          } catch {
            if (revision !== stateRevision) return 'error';
            const errorOperation = downloadStarted ? 'download' : 'check';
            set({
              phase: 'error',
              error: appUpdateErrorDetail(errorOperation),
              errorOperation,
              downloadedBytes: 0,
              totalBytes: null,
            });
            return 'error';
          } finally {
            if (revision === stateRevision) set({ checkInProgress: false });
            checkPromise = null;
          }
        })();

        return checkPromise;
      },

      installAndRestart: async (approvedRuns) => {
        if (resetPromise || get().errorOperation === 'cleanup') return { outcome: 'cancelled' };
        if (installPromise) return installPromise;
        const state = get();
        const canRetryInstall = state.phase === 'error'
          && state.errorOperation === 'install'
          && state.availableUpdate !== null;
        if (!state.availableUpdate || (state.phase !== 'ready' && !canRetryInstall)) return { outcome: 'cancelled' };

        const { version } = state.availableUpdate;
        // A status read started before installation must not re-enable this package.
        stateRevision += 1;
        const revision = stateRevision;
        installPromise = (async (): Promise<AppInstallResult> => {
          set({ phase: 'installing', checkInProgress: false, error: null, errorOperation: null });
          try {
            const started = await client.installAndRelaunch(version, approvedRuns);
            if (!started) {
              if (revision === stateRevision) set({ phase: 'ready' });
              return { outcome: 'cancelled' };
            }
            return { outcome: 'started' };
          } catch (error) {
            const shutdownStarted = shutdownStartedAfterFailure(error);
            if (typeof error === 'object' && error && 'code' in error && error.code === 'UPDATE_PREPARATION_FAILED') {
              if (revision === stateRevision) set({ phase: 'ready' });
              return { outcome: 'prepareFailed', shutdownStarted };
            }
            if (revision === stateRevision) set({
              phase: 'error',
              error: appUpdateErrorDetail('install'),
              errorOperation: 'install',
            });
            return { outcome: 'installFailed', shutdownStarted };
          } finally {
            installPromise = null;
          }
        })();

        return installPromise;
      },

      openDetails: () => set({ detailsOpen: true }),
      closeDetails: () => {
        if (get().phase !== 'installing') set({ detailsOpen: false });
      },
      reset: async (beforeReset) => {
        if (resetPromise) return queueReset(resetPromise, beforeReset);
        return startReset(beforeReset);
      },
    };
  });
};

export const useAppUpdateStore = createAppUpdateStore(appUpdaterClient);
