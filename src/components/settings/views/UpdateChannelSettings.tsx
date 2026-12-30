import { noticeActionClass, SettingsNotice } from '../SettingsNotice';
/* Hallmark · component: update channel settings · genre: modern-minimal · theme: Macro
 * states: default · hover · focus · active · disabled · loading · error · success
 * contrast: existing Macro theme tokens · pre-emit critique: P5 H5 E5 S5 R5 V5
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { isAutomaticUpdaterEnabled } from '../../../services/appUpdater';
import {
  loadUpdateChannel,
  saveUpdateChannel,
  type UpdateChannel,
} from '../../../services/updateChannels';
import { useAppUpdateStore } from '../../../stores/useAppUpdateStore';
import { Button } from '../../ui/Button';
import { ConfirmPromptModal } from '../../ui/ConfirmPromptModal';
import { Icon } from '../../ui/Icon';
import { cn } from '../../../utils/cn';

const getProgress = (downloadedBytes: number, totalBytes: number | null): number | null =>
  totalBytes && totalBytes > 0
    ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
    : null;

const getErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const UpdateChannelSettings: React.FC = () => {
  const { t } = useTranslation();
  const [initialChannel, setInitialChannel] = useState<UpdateChannel>('stable');
  const [selectedChannel, setSelectedChannel] = useState<UpdateChannel | null>(null);
  const [saving, setSaving] = useState(false);
  const [channelSaveError, setChannelSaveError] = useState<string | null>(null);
  const [channelRefreshError, setChannelRefreshError] = useState<string | null>(null);
  const [pendingStableConfirmation, setPendingStableConfirmation] = useState(false);
  const mountedRef = useRef(true);
  const [
    confirmedChannel,
    phase,
    update,
    downloadedBytes,
    totalBytes,
    checkInProgress,
    error,
    errorOperation,
    initialize,
    checkForUpdates,
    openDetails,
    reset,
  ] = useAppUpdateStore(useShallow((state) => [
    state.channel,
    state.phase,
    state.availableUpdate,
    state.downloadedBytes,
    state.totalBytes,
    state.checkInProgress,
    state.error,
    state.errorOperation,
    state.initialize,
    state.checkForUpdates,
    state.openDetails,
    state.reset,
  ]));
  const channel = selectedChannel ?? confirmedChannel ?? initialChannel;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const checkForChannel = useCallback(async () => {
    if (!isAutomaticUpdaterEnabled()) return;

    const outcome = await checkForUpdates({ explicit: true });
    if (outcome === 'error') {
      throw new Error(
        useAppUpdateStore.getState().error
          ?? t('updates.checkFailed', 'Unable to check for updates'),
      );
    }
  }, [checkForUpdates, t]);

  const refreshForChannel = useCallback(async () => {
    await reset();
    await checkForChannel();
  }, [checkForChannel, reset]);

  useEffect(() => {
    if (confirmedChannel !== null) return;
    let cancelled = false;
    void loadUpdateChannel().then((value) => {
      if (!cancelled) setInitialChannel(value);
    });
    return () => { cancelled = true; };
  }, [confirmedChannel]);

  useEffect(() => {
    void initialize();
  }, [initialize]);

  const changeChannel = async (nextChannel: UpdateChannel) => {
    if (nextChannel === channel || saving) return;
    setSelectedChannel(nextChannel);
    setChannelSaveError(null);
    setChannelRefreshError(null);
    setSaving(true);
    let channelSaved = false;
    try {
      await reset(async () => {
        await saveUpdateChannel(nextChannel);
        channelSaved = true;
        return nextChannel;
      });
      await checkForChannel();
      if (mountedRef.current) setChannelRefreshError(null);
    } catch (changeError) {
      if (!mountedRef.current) return;
      if (channelSaved) {
        setChannelRefreshError(getErrorMessage(changeError));
        return;
      }
      setChannelRefreshError(null);
      setChannelSaveError(getErrorMessage(changeError));
    } finally {
      if (mountedRef.current) {
        setSelectedChannel(null);
        setSaving(false);
      }
    }
  };

  const retryChannelRefresh = useCallback(async () => {
    if (!mountedRef.current || saving || !channelRefreshError) return;
    setSaving(true);
    try {
      await refreshForChannel();
      if (mountedRef.current) setChannelRefreshError(null);
    } catch (refreshError) {
      if (mountedRef.current) setChannelRefreshError(getErrorMessage(refreshError));
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }, [channelRefreshError, refreshForChannel, saving]);

  const requestChannelChange = (nextChannel: UpdateChannel) => {
    if (nextChannel === 'stable' && channel === 'preview') {
      setPendingStableConfirmation(true);
      return;
    }
    void changeChannel(nextChannel);
  };

  const check = async () => {
    setChannelRefreshError(null);
    await checkForUpdates({ explicit: true });
  };

  const redownload = async () => {
    try {
      await reset();
    } catch {
      // The shared updater state exposes the cleanup error for another attempt.
      return;
    }
    await check();
  };

  const progress = getProgress(downloadedBytes, totalBytes);
  const checking = phase === 'checking';
  const downloading = phase === 'downloading';
  const installing = phase === 'installing';
  const busy = checkInProgress || checking || downloading || saving || installing;
  const cleanupFailed = errorOperation === 'cleanup';
  const unconfirmed = errorOperation === 'install' && update?.activationPhase === 'unconfirmed';
  const errorDetail = cleanupFailed
    ? t('updates.cleanupFailed', 'The previous update package could not be removed.')
    : error;
  const hasUpdateError = phase === 'error' && !channelRefreshError;
  const showInstallation = installing || (hasUpdateError && unconfirmed);
  const hasStatus = checking || downloading || phase === 'ready' || phase === 'upToDate' || hasUpdateError;
  const channelOptions: Array<{
    value: UpdateChannel;
    label: string;
    description: string;
  }> = [
    {
      value: 'stable',
      label: t('settings.updateChannel.stable', 'Stable'),
      description: t(
        'settings.updateChannel.stableDescription',
        'Receive production releases only.',
      ),
    },
    {
      value: 'preview',
      label: t('settings.updateChannel.preview', 'Preview'),
      description: t(
        'settings.updateChannel.previewDescription',
        'Receive validated nightly and release candidate builds.',
      ),
    },
  ];

  return (
    <div className="space-y-2">
      <fieldset className="min-w-0">
        <legend className="float-left mr-3 py-2 text-sm font-medium text-foreground">
          {t('settings.updateChannel.label', 'Update channel')}
        </legend>
        <div className="settings-segments w-fit" role="radiogroup">
          {channelOptions.map((option) => {
              const selected = channel === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-label={`${option.label}. ${option.description}`}
                  tabIndex={selected ? 0 : -1}
                  disabled={busy}
                  onClick={() => requestChannelChange(option.value)}
                  onKeyDown={(event) => {
                    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
                      return;
                    }
                    event.preventDefault();
                    const currentIndex = channelOptions.findIndex(({ value }) => value === option.value);
                    const moveBackward = event.key === 'ArrowLeft' || event.key === 'ArrowUp' || event.key === 'Home';
                    const nextIndex = event.key === 'Home'
                      ? 0
                      : event.key === 'End'
                        ? channelOptions.length - 1
                        : (currentIndex + (moveBackward ? -1 : 1) + channelOptions.length) % channelOptions.length;
                    const nextOption = channelOptions[nextIndex];
                    const radioButtons = event.currentTarget.parentElement
                      ?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
                    radioButtons?.[nextIndex]?.focus();
                    if (nextOption) requestChannelChange(nextOption.value);
                  }}
                >
                  <span>{option.label}</span>
                  {saving && selected
                    ? <Icon name="loader" size={12} className="shrink-0 motion-safe:animate-spin" />
                    : null}
                </button>
              );
          })}
        </div>
      </fieldset>

      {channelSaveError && (
        <div role="alert" className="flex items-start gap-2 rounded-lg border border-destructive/25 bg-destructive/10 px-3 py-2">
          <Icon name="alert-circle" size={14} className="mt-0.5 shrink-0 text-destructive" />
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">
              {t('settings.configuration.saveFailed', 'Could not save configuration')}
            </p>
            <p className="break-words text-xs text-muted-foreground">{channelSaveError}</p>
          </div>
        </div>
      )}

      {channelRefreshError ? (
        <SettingsNotice role="alert" inline>
          <div className="min-w-0 flex-1 basis-64 space-y-0.5">
            <p className="font-medium">
              {t(
                'settings.updateChannel.refreshFailed',
                'Update channel saved, but update information could not be refreshed.',
              )}
            </p>
            <p className="break-words text-xs">{channelRefreshError}</p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className={noticeActionClass}
            disabled={saving}
            isLoading={saving}
            leftIcon={<Icon name="refresh-cw" size={13} />}
            onClick={() => void retryChannelRefresh()}
          >
            {t('common.retry', 'Retry')}
          </Button>
        </SettingsNotice>
      ) : null}

      <div className={cn(
        'flex flex-wrap items-center justify-between gap-2',
        !showInstallation ? 'border-t border-border/60 pt-2'
          : installing ? 'rounded-lg border border-primary/20 bg-primary/5 p-3'
          : 'rounded-lg border border-border bg-muted/30 p-3',
      )}>
        {showInstallation ? (
          <div role={installing ? 'status' : 'alert'} className="flex min-w-0 flex-1 basis-64 items-start gap-3">
            <span className={cn('shrink-0 rounded-md p-2', installing ? 'bg-primary/10 text-primary' : 'bg-destructive/10 text-destructive')}>
              <Icon name={installing ? 'refresh-cw' : 'alert-circle'} size={16} className={installing ? 'motion-safe:animate-spin' : undefined} />
            </span>
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <p className="text-sm font-medium text-foreground">
                  {installing ? t('updates.installing', 'Installing update')
                    : t('updates.installUnconfirmed', 'Macro could not confirm the installation.')}
                </p>
                {update && <span className="rounded border border-border bg-card/60 px-1.5 py-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">v{update.version}</span>}
              </div>
              <p className="text-xs leading-5 text-muted-foreground">
                {installing ? t('updates.restartRequired', 'Macro will reopen after the update is installed.')
                  : t('updates.retryHint', 'Download this version again to retry the installation.')}
              </p>
            </div>
          </div>
        ) : hasStatus ? (
          <div className="min-w-0 space-y-0.5">
            {checking ? (
              <p className="text-sm font-medium text-foreground">
                {t('updates.checking', 'Checking for updates')}
              </p>
            ) : downloading ? (
              <p className="text-sm font-medium text-foreground">
                {progress === null
                  ? t('updates.downloading', 'Downloading update')
                  : t('updates.downloadingProgress', 'Downloading update: {{progress}}%', { progress })}
              </p>
            ) : phase === 'ready' && update ? (
              <>
                <p className="break-words text-sm font-medium text-foreground">
                  {t('updates.readyVersion', 'Macro v{{version}} is ready', { version: update.version })}
                </p>
              </>
            ) : phase === 'upToDate' ? (
              <p className="text-sm font-medium text-foreground">
                {t('updates.upToDate', 'Macro is up to date')}
              </p>
            ) : hasUpdateError ? (
              <div role="alert" className="flex items-start gap-2 text-destructive">
                <Icon name="alert-circle" size={14} className="mt-0.5 shrink-0" />
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground">
                    {errorOperation === 'check'
                      ? t('updates.checkFailed', 'Unable to check for updates')
                      : t('updates.updateFailed', 'The update could not be completed')}
                  </p>
                  {errorDetail ? <p className="max-w-xl break-words text-xs text-muted-foreground">{errorDetail}</p> : null}
                </div>
              </div>
            ) : null}
            {downloading && progress !== null ? (
              <div className="mt-2 h-1.5 w-full max-w-md overflow-hidden rounded-full bg-muted" role="progressbar"
                aria-label={t('updates.downloading', 'Downloading update')} aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
                <div
                  className="h-full rounded-full bg-primary transition-[width] duration-200 ease-out motion-reduce:transition-none"
                  style={{ width: `${progress}%` }}
                />
              </div>
            ) : null}
          </div>
        ) : <span className="text-sm font-medium">{t('settings.updates', 'Updates')}</span>}
        {!installing && (
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {(phase === 'ready' || (hasUpdateError && (update || cleanupFailed))) ? (
              <Button
                type="button"
                size="sm"
                variant={phase === 'ready' ? 'primary' : 'ghost'}
                className={cn(
                  'h-9 whitespace-nowrap px-4 active:translate-y-px',
                  phase === 'error' && 'border border-border/70 bg-card hover:bg-accent',
                )}
                leftIcon={<Icon name={phase === 'ready' ? 'download' : 'rotate-ccw'} size={13} />}
                disabled={busy}
                onClick={phase === 'ready' ? openDetails : () => void redownload()}
              >
                {phase === 'ready'
                  ? t('updates.installNow', 'Install now')
                  : cleanupFailed
                    ? t('common.retry', 'Retry')
                    : t('updates.downloadAgain', 'Download again')}
              </Button>
            ) : null}
            {!showInstallation && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                aria-label={t('updates.check', 'Check for updates')}
                disabled={busy || phase === 'ready' || cleanupFailed}
                isLoading={checking || (checkInProgress && !downloading)}
                leftIcon={<Icon name="refresh-cw" size={13} />}
                onClick={() => void check()}
              >
                {hasStatus ? t('updates.check', 'Check for updates') : t('common.search', 'Search')}
              </Button>
            )}
          </div>
        )}
      </div>

      <ConfirmPromptModal
        isOpen={pendingStableConfirmation}
        title={t('settings.updateChannel.stableConfirmationTitle', 'Switch to Stable?')}
        description={t(
          'settings.updateChannel.stableConfirmationDescription',
          'If the latest Stable version is older than this Preview, Macro will prepare that signed version.',
        )}
        confirmLabel={t('settings.updateChannel.switchToStable', 'Switch to Stable')}
        cancelLabel={t('common.cancel', 'Cancel')}
        isSubmitting={saving}
        onCancel={() => setPendingStableConfirmation(false)}
        onConfirm={() => {
          setPendingStableConfirmation(false);
          void changeChannel('stable');
        }}
      />
    </div>
  );
};
