import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { notify } from '../ui/toastService';
import { updateFailureLabel, type Translate } from './updateFailureLabel';
import { Button } from '../ui/Button';
import { Icon, type IconName } from '../ui/Icon';
import { cn } from '../../utils/cn';
import { isAutomaticUpdaterEnabled } from '../../services/appUpdater';
import { useAppUpdateStore, type AppUpdatePhase, type AppUpdateState } from '../../stores/useAppUpdateStore';

interface UpdateButtonPresentation {
  icon: IconName;
  label: string;
  spinning: boolean;
  emphasis: 'neutral' | 'ready' | 'error';
}

const percentage = (downloaded: number, total: number | null): number | null =>
  total && total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : null;

export const getUpdateButtonPresentation = (
  phase: AppUpdatePhase,
  version: string | null,
  progress: number | null,
  translate: Translate,
  errorOperation: AppUpdateState['errorOperation'] = null,
): UpdateButtonPresentation => {
  switch (phase) {
    case 'checking':
      return {
        icon: 'refresh-cw',
        label: translate('updates.checking', 'Checking for updates'),
        spinning: true,
        emphasis: 'neutral',
      };
    case 'downloading':
      return {
        icon: 'download',
        label: progress === null
          ? translate('updates.downloading', 'Downloading update')
          : translate('updates.downloadingProgress', 'Downloading update: {{progress}}%', { progress }),
        spinning: false,
        emphasis: 'neutral',
      };
    case 'ready':
      return {
        icon: 'check-circle',
        label: translate('updates.readyVersion', 'Macro v{{version}} is ready', {
          version: version ?? '',
        }),
        spinning: false,
        emphasis: 'ready',
      };
    case 'installing':
      return {
        icon: 'refresh-cw',
        label: translate('updates.installing', 'Installing update'),
        spinning: true,
        emphasis: 'ready',
      };
    case 'error':
      return {
        icon: 'triangle-alert',
        label: updateFailureLabel(errorOperation, translate),
        spinning: false,
        emphasis: 'error',
      };
    case 'upToDate':
      return {
        icon: 'check',
        label: translate('updates.upToDate', 'Macro is up to date'),
        spinning: false,
        emphasis: 'neutral',
      };
    default:
      return {
        icon: 'download',
        label: translate('updates.check', 'Check for updates'),
        spinning: false,
        emphasis: 'neutral',
      };
  }
};

export const UpdateStatusButton: React.FC = () => {
  const { t } = useTranslation();
  const [phase, update, downloadedBytes, totalBytes, errorOperation, checkForUpdates, openDetails] =
    useAppUpdateStore(
      useShallow((state) => [
        state.phase,
        state.availableUpdate,
        state.downloadedBytes,
        state.totalBytes,
        state.errorOperation,
        state.checkForUpdates,
        state.openDetails,
      ]),
    );

  if (!isAutomaticUpdaterEnabled()) return null;
  if (phase === 'idle' || phase === 'upToDate') return null;

  const progress = percentage(downloadedBytes, totalBytes);
  const translate: Translate = (key, fallback, options) => t(key, { defaultValue: fallback, ...options });
  const presentation = getUpdateButtonPresentation(
    phase,
    update?.version ?? null,
    progress,
    translate,
    errorOperation,
  );
  const isBusy = phase === 'installing';
  const showDetails = phase === 'ready'
    || phase === 'downloading'
    || (phase === 'error' && errorOperation === 'install' && update !== null);
  const failureAction = showDetails ? t('updates.details', 'Details') : t('common.retry', 'Retry');
  const label = phase !== 'error' ? presentation.label
    : errorOperation === 'install' && update?.activationPhase === 'unconfirmed'
      ? t('updates.installUnconfirmed', 'Macro could not confirm the installation.')
      : `${presentation.label} — ${failureAction}`;

  const handleClick = async () => {
    if (showDetails) {
      openDetails();
      return;
    }

    const outcome = await checkForUpdates({ explicit: true });
    if (outcome === 'error') {
      notify.error(updateFailureLabel(useAppUpdateStore.getState().errorOperation, translate));
    }
  };

  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      className={cn(
        'h-7 min-w-7 gap-1 px-1.5 text-[11px] transition-colors duration-150',
        presentation.emphasis === 'ready' && 'bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary',
        presentation.emphasis === 'error' && 'text-amber-400 hover:text-amber-300',
      )}
      aria-label={label}
      title={label}
      disabled={isBusy}
      onClick={() => void handleClick()}
      data-tauri-drag-region="false"
      data-tour-id="header-app-update"
    >
      {phase === 'downloading' ? (
        <span
          className="relative grid h-4 w-4 shrink-0 place-items-center rounded-full transition-transform duration-150"
          style={progress === null ? undefined : {
            background: `conic-gradient(currentColor ${progress * 3.6}deg, color-mix(in srgb, currentColor 18%, transparent) 0deg)`,
          }}
          aria-hidden="true"
        >
          <span className="absolute inset-[2px] rounded-full bg-background" />
          <Icon name="download" size={9} className="relative" />
        </span>
      ) : (
        <Icon
          name={presentation.icon}
          size={14}
          className={cn(
            'shrink-0 transition-opacity duration-150',
            presentation.spinning && 'motion-safe:animate-spin',
          )}
        />
      )}
      {phase === 'ready' ? <span className="hidden max-w-36 truncate xl:inline">v{update?.version}</span> : null}
    </Button>
  );
};

export default UpdateStatusButton;
