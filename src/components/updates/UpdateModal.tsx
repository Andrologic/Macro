import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { useAppUpdateStore } from '../../stores/useAppUpdateStore';
import { useChatStore } from '../../stores/useChatStore';
import type { AppUpdateMetadata } from '../../services/appUpdater';
import {
  approvedExecutionIds,
  hasUnapprovedRestartSafetyActivity,
  readRestartSafetySnapshot,
  type RestartSafetySnapshot,
} from '../../services/restartSafety';
import { beginAppShutdownGate } from '../../services/appShutdownGate';
import { PREF_KEYS, savePreference } from '../../services/preferences';
import { runWithPotentialShutdown } from '../../services/windowShutdown';
import { macroPilotRuntime } from '../../composition/macroPilotDesktop';
import { MarkdownRenderer } from '../chat/MarkdownRenderer';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { Icon } from '../ui/Icon';
import { notify } from '../ui/toastService';
import { updateFailureLabel } from './updateFailureLabel';
import { UpdateImpactList } from './UpdateImpactList';

// Roots share the staged package, but each dialog owns its own consent and cancellation.
const preparingUpdates = new WeakMap<AppUpdateMetadata, symbol>();

export const UpdateModal: React.FC = () => {
  const update = useAppUpdateStore((state) => state.detailsOpen ? state.availableUpdate : null);
  return update ? <UpdateDetails key={update.version} update={update} /> : null;
};

const UpdateDetails = ({ update }: { update: AppUpdateMetadata }) => {
  const { t } = useTranslation();
  const [
    phase,
    errorOperation,
    checkInProgress,
    closeDetails,
    installAndRestart,
    reset,
    checkForUpdates,
  ] = useAppUpdateStore(
    useShallow((state) => [
      state.phase,
      state.errorOperation,
      state.checkInProgress,
      state.closeDetails,
      state.installAndRestart,
      state.reset,
      state.checkForUpdates,
    ]),
  );
  const [restartWarning, setRestartWarning] = useState<RestartSafetySnapshot | null>(null);
  const [pending, setPending] = useState<'checking' | 'preparing' | null>(null);
  const attemptRef = useRef<symbol | null>(null);
  useEffect(() => () => { attemptRef.current = null; }, []);

  const redownload = async () => {
    try {
      await reset();
    } catch {
      // The store keeps the cleanup error and retry action in this dialog.
      return;
    }
    const outcome = await checkForUpdates({ explicit: true });
    if (outcome === 'error') {
      notify.error(updateFailureLabel(useAppUpdateStore.getState().errorOperation, (key, fallback) => t(key, fallback)));
    }
  };

  const cleanupFailed = errorOperation === 'cleanup';
  const unconfirmed = errorOperation === 'install' && update.activationPhase === 'unconfirmed';
  const needsRedownload = phase === 'error' && (errorOperation === 'install' || cleanupFailed);
  const isInstalling = phase === 'installing' || pending === 'preparing';
  const installPending = pending !== null || isInstalling;

  const warning = phase === 'ready' && !isInstalling ? restartWarning : null;
  const impactId = useId();
  // Keep Dialog registered across phase changes while its focus target swaps.
  const initialFocusRef = useRef<HTMLElement | null>(null);
  const setFocusTarget = useCallback((element: HTMLElement | null) => {
    initialFocusRef.current = element;
  }, []);
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // A changed set of activities requires a new decision, including for keyboard users.
    if (warning && bodyRef.current) bodyRef.current.scrollTop = 0;
    initialFocusRef.current?.focus();
  }, [warning, isInstalling]);

  const close = () => {
    if (isInstalling) return;
    attemptRef.current = null;
    setPending(null);
    setRestartWarning(null);
    closeDetails();
  };

  const requestInstall = async (approved?: RestartSafetySnapshot) => {
    if (attemptRef.current || phase !== 'ready' || preparingUpdates.has(update)) return;
    const attempt = Symbol();
    attemptRef.current = attempt;
    setPending('checking');
    const cancelled = () => {
      const current = useAppUpdateStore.getState();
      return attemptRef.current !== attempt || !current.detailsOpen
        || current.phase !== 'ready' || current.availableUpdate !== update;
    };
    let retirementStarted = false;
    let installRequested = false;
    try {
      const safety = approved ?? await readRestartSafetySnapshot(useChatStore.getState);
      if (cancelled()) return;
      if (!approved && safety.hasActiveWork) {
        setRestartWarning(safety);
        return;
      }

      // Another root may have claimed preparation during the initial safety read.
      if (preparingUpdates.has(update)) return;
      preparingUpdates.set(update, attempt);
      await runWithPotentialShutdown(async () => {
        if (cancelled()) return false;
        const current = await readRestartSafetySnapshot(useChatStore.getState);
        if (cancelled()) return false;
        if (hasUnapprovedRestartSafetyActivity(safety, current)) {
          setRestartWarning(current);
          return false;
        }

        setPending('preparing');
        setRestartWarning(null);
        if (update.notes.trim()) {
          try {
            await savePreference(PREF_KEYS.RELEASE_NOTES_PENDING_UPDATE, {
              version: update.version,
              content: update.notes,
            });
          } catch {
            // Release notes are useful after relaunch, but never block a verified update.
          }
        }
        if (cancelled()) return false;
        // Native asks for any downgrade confirmation before retiring approved runs.
        // Treat a lost response as irreversible until the engine proves otherwise.
        installRequested = true;
        retirementStarted = true;
        const result = await installAndRestart(approvedExecutionIds(current));
        if (result.outcome === 'started') return true;
        retirementStarted = 'shutdownStarted' in result && result.shutdownStarted;
        if (result.outcome === 'prepareFailed') {
          notify.error(retirementStarted ? t('shutdown.retirementPending')
            : t('updates.prepareFailed', 'Macro could not prepare the restart'));
        } else if (result.outcome === 'installFailed') {
          notify.error(t('updates.installFailed', 'The update could not be installed'),
            retirementStarted ? { description: t('shutdown.retirementPending') } : undefined);
        }
        return false;
      }, beginAppShutdownGate(), macroPilotRuntime, () => retirementStarted);
    } catch {
      if (installRequested) notify.error(t('updates.installFailed', 'The update could not be installed'), {
        description: t('shutdown.retirementPending'),
      });
      else if (!cancelled()) notify.error(t('updates.prepareFailed', 'Macro could not prepare the restart'));
    } finally {
      if (preparingUpdates.get(update) === attempt) preparingUpdates.delete(update);
      if (attemptRef.current === attempt) {
        attemptRef.current = null;
        setPending(null);
      }
    }
  };

  const heading = phase === 'installing' ? t('updates.installing', 'Installing update')
    : isInstalling ? t('updates.preparingRestart', 'Preparing to restart')
    : needsRedownload ? t('updates.dialogTitle', 'Macro update')
    : t('updates.available', 'Update available');
  const impact = warning && t('updates.restartImpact', 'Restarting may interrupt {{count}} activities', {
    count: warning.activeWorkCount,
  });

  return (
    <Dialog
      title={`${heading} · Macro v${update.version}`}
      ariaDescribedBy={warning ? impactId : undefined}
      onClose={close}
      closeOnEscape={!isInstalling}
      initialFocusRef={initialFocusRef}
      backdropClassName="fixed inset-0 z-[12500] flex items-center justify-center bg-black/70 p-3 backdrop-blur-sm"
    >
      <article className="flex max-h-[min(86vh,720px)] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border bg-card text-card-foreground shadow-2xl ring-1 ring-white/5">
        <header className="flex shrink-0 items-start justify-between gap-4 border-b border-border px-5 py-5 sm:px-6">
          <div className="flex min-w-0 items-start gap-3">
            <div className="shrink-0 rounded-lg bg-primary/10 p-2.5 text-primary">
              <Icon name={isInstalling ? 'refresh-cw' : 'download'} size={19} className={isInstalling ? 'motion-safe:animate-spin' : undefined} />
            </div>
            <div className="min-w-0 [overflow-wrap:anywhere]">
              <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-primary">{heading}</p>
              <h2 className="mt-1 text-lg font-semibold text-foreground">Macro v{update.version}</h2>
              {update.date && !isInstalling && (
                <p className="mt-1 text-xs text-muted-foreground">{new Date(update.date).toLocaleDateString()}</p>
              )}
            </div>
          </div>
          {!isInstalling && (
            <button
              type="button"
              onClick={close}
              className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              aria-label={t('common.close', 'Close')}
            >
              <Icon name="x" size={16} />
            </button>
          )}
        </header>

        <div ref={bodyRef} className="min-h-0 overflow-y-auto px-5 py-5 sm:px-6" tabIndex={warning ? 0 : undefined}>
          {warning ? (
            <>
              <p id={impactId} role="status" className="mb-3 flex items-start gap-2 text-sm font-semibold text-foreground">
                <Icon name="triangle-alert" size={16} className="mt-0.5 shrink-0 text-amber-700 dark:text-amber-400" />
                {impact}
              </p>
              <UpdateImpactList snapshot={warning} />
            </>
          ) : isInstalling ? (
            <div ref={setFocusTarget} role="status" tabIndex={-1} className="text-sm text-muted-foreground outline-none">
              <span className="sr-only">{heading} · Macro v{update.version}. </span>
              {t('updates.restartRequired', 'Macro will reopen after the update is installed.')}
            </div>
          ) : needsRedownload ? (
            <div role="alert" className="flex items-start gap-3 text-sm">
              <Icon name="alert-circle" size={17} className="mt-0.5 shrink-0 text-amber-700 dark:text-amber-400" />
              <div>
                <p className="font-medium text-foreground">
                  {cleanupFailed ? t('updates.cleanupFailed', 'The previous update package could not be removed.')
                    : unconfirmed ? t('updates.installUnconfirmed', 'Macro could not confirm the installation.')
                    : t('updates.installFailed', 'The update could not be installed')}
                </p>
                {!cleanupFailed && (
                  <p className="mt-1 text-muted-foreground">
                    {t('updates.retryHint', 'Download this version again to retry the installation.')}
                  </p>
                )}
              </div>
            </div>
          ) : (
            <>
              {update.notes.trim() && <div className="mb-4"><MarkdownRenderer content={update.notes} /></div>}
              <p className="text-sm text-muted-foreground">
                {t('updates.restartHint', 'Macro will restart to install this version.')}
              </p>
            </>
          )}
        </div>

        {!isInstalling && (
          <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border bg-background/30 px-5 py-4 sm:px-6">
            {warning && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                isLoading={installPending}
                leftIcon={<Icon name="refresh-cw" size={14} />}
                onClick={() => void requestInstall(warning)}
              >
                {t('updates.restartAnyway', 'Stop work and install')}
              </Button>
            )}
            <Button
              ref={setFocusTarget}
              type="button"
              size="sm"
              variant={warning ? 'primary' : 'ghost'}
              aria-describedby={warning ? impactId : undefined}
              onClick={close}
            >
              {needsRedownload ? t('common.close', 'Close') : t('updates.later', 'Later')}
            </Button>
            {needsRedownload ? (
              <Button type="button" size="sm" disabled={checkInProgress} onClick={() => void redownload()}>
                {cleanupFailed ? t('common.retry', 'Retry') : t('updates.downloadAgain', 'Download again')}
              </Button>
            ) : !warning && (
              <Button
                type="button"
                size="sm"
                isLoading={installPending}
                disabled={phase !== 'ready'}
                leftIcon={<Icon name="refresh-cw" size={14} />}
                onClick={() => void requestInstall()}
              >
                {t('updates.installNow', 'Install now')}
              </Button>
            )}
          </footer>
        )}
      </article>
    </Dialog>
  );
};

export default UpdateModal;
