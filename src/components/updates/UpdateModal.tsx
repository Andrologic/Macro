import { useEffect, useRef, useState } from 'react';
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
  const closeActionRef = useRef<HTMLButtonElement>(null);

  const redownload = async () => {
    try {
      await reset();
    } catch {
      // The store keeps the cleanup error and retry action in this dialog.
      return;
    }
    const outcome = await checkForUpdates({ explicit: true });
    if (outcome === 'error') {
      notify.error(t('updates.downloadFailed', 'The update could not be downloaded'));
    }
  };

  const cleanupFailed = errorOperation === 'cleanup';
  const unconfirmed = errorOperation === 'install' && update.activationPhase === 'unconfirmed';
  const needsRedownload = phase === 'error' && (errorOperation === 'install' || cleanupFailed);
  const isInstalling = phase === 'installing' || pending === 'preparing';
  const installPending = pending !== null || isInstalling;

  const close = () => {
    if (isInstalling) return;
    attemptRef.current = null;
    setPending(null);
    setRestartWarning(null);
    closeDetails();
  };

  const requestInstall = async (approved?: RestartSafetySnapshot) => {
    if (attemptRef.current || phase !== 'ready') return;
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
      if (attemptRef.current === attempt) {
        attemptRef.current = null;
        setPending(null);
      }
    }
  };

  if (restartWarning) {
    const executions = restartWarning.activeExecutions ?? [];
    const activeItems = [...restartWarning.activeAgents, ...executions];
    return (
      <Dialog
        title={t('updates.activeWorkTitle', 'Agents are still running')}
        onClose={close}
        initialFocusRef={closeActionRef}
      >
        <article className="w-full max-w-lg overflow-hidden rounded-2xl border border-border bg-card text-card-foreground shadow-2xl">
          <header className="border-b border-border px-5 py-5">
            <h2 className="text-lg font-semibold text-foreground">
              {t('updates.activeWorkTitle', 'Agents are still running')}
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {t('updates.activeWorkDescription', '{{count}} active task may lose its current output if Macro closes now.', {
                count: restartWarning.activeWorkCount,
              })}
            </p>
            {executions.length > 0 && (
              <p className="mt-1 text-sm text-muted-foreground">{t('shutdown.executionInterrupted')}</p>
            )}
          </header>
          <ul className="max-h-64 space-y-2 overflow-y-auto px-5 py-4">
            {activeItems.map((activity) => (
              <li key={`${activity.kind}:${activity.id}`} className="rounded-lg border border-border bg-background/45 px-3 py-2 text-sm">
                {activity.title ?? activity.id}
              </li>
            ))}
          </ul>
          <footer className="flex justify-end gap-2 border-t border-border px-5 py-4">
            <Button ref={closeActionRef} type="button" size="sm" variant="primary" onClick={close}>
              {t('updates.wait', 'Wait')}
            </Button>
            <Button type="button" size="sm" variant="error" isLoading={installPending} disabled={phase !== 'ready'} onClick={() => void requestInstall(restartWarning)}>
              {t('updates.restartAnyway', 'Install anyway')}
            </Button>
          </footer>
        </article>
      </Dialog>
    );
  }

  return (
    <Dialog
      title={t('updates.dialogTitle', 'Macro update')}
      onClose={close}
      initialFocusRef={closeActionRef}
      backdropClassName="fixed inset-0 z-[12500] flex items-center justify-center bg-black/70 p-3 backdrop-blur-sm"
    >
      <article className="flex max-h-[min(86vh,720px)] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border bg-card text-card-foreground shadow-2xl ring-1 ring-white/5">
        <header className="border-b border-border px-5 py-5 sm:px-6">
          <div className="flex items-start justify-between gap-4">
            <div className="flex items-start gap-3">
              <div className="rounded-lg bg-primary/10 p-2 text-primary">
                <Icon name="download" size={18} />
              </div>
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-primary">
                  {unconfirmed ? t('updates.installUnconfirmed', 'Macro could not confirm the installation.')
                    : t('updates.available', 'Update available')}
                </p>
                <h2 className="mt-1 text-lg font-semibold text-foreground">
                  Macro v{update.version}
                </h2>
                {update.date ? (
                  <p className="mt-1 text-xs text-muted-foreground">
                    {new Date(update.date).toLocaleDateString()}
                  </p>
                ) : null}
              </div>
            </div>
            <button
              type="button"
              onClick={close}
              disabled={isInstalling}
              className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              aria-label={t('common.close', 'Close')}
            >
              <Icon name="x" size={16} />
            </button>
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5 sm:px-6">
          {cleanupFailed && (
            <p role="alert" className="mb-3 text-sm text-destructive">
              {t('updates.cleanupFailed', 'The previous update package could not be removed.')}
            </p>
          )}
          {update.notes.trim() ? (
            <MarkdownRenderer content={update.notes} />
          ) : (
            <p className="text-sm text-muted-foreground">
              {t('updates.noNotes', 'No release notes were provided for this update.')}
            </p>
          )}
        </div>

        <footer className="flex items-center justify-end gap-3 border-t border-border bg-background/30 px-5 py-4 sm:px-6">
          <div className="flex shrink-0 gap-2">
            <Button ref={closeActionRef} type="button" size="sm" variant="ghost" disabled={isInstalling} onClick={close}>
              {t('common.close', 'Close')}
            </Button>
            {needsRedownload ? (
              <Button type="button" size="sm" variant="primary" disabled={checkInProgress} onClick={() => void redownload()}>
                {cleanupFailed ? t('common.retry', 'Retry') : t('updates.downloadAgain', 'Download again')}
              </Button>
            ) : (
              <Button type="button" size="sm" variant="primary" isLoading={installPending} disabled={phase !== 'ready'} onClick={() => void requestInstall()}>
                {t('updates.installNow', 'Install now')}
              </Button>
            )}
          </div>
        </footer>
      </article>
    </Dialog>
  );
};

export default UpdateModal;
