import { isTauriEnvironment } from '../utils/isTauriEnvironment';
import i18n from '../i18n';
import {
  appUpdateCheckAndStage,
  appUpdateDiscard,
  appUpdateInstallNow,
  appUpdateStatus,
  type NativeAppUpdateSnapshotDto,
  type NativeStagedUpdateDto,
} from './tauriIpc';

const ACTIVATION_UNCONFIRMED = 'UPDATE_ACTIVATION_UNCONFIRMED';

export interface AppUpdateMetadata {
  currentVersion: string;
  version: string;
  date: string | null;
  notes: string;
  activationAttempts: number;
  activationPhase?: NativeStagedUpdateDto['phase'] | 'unconfirmed';
  activationError: string | null;
}

export interface AppUpdateCheckResult {
  currentVersion: string;
  update: AppUpdateMetadata | null;
}

export type AppUpdateDownloadEvent =
  | { type: 'started'; contentLength: number | null }
  | { type: 'progress'; chunkLength: number }
  | { type: 'finished' };

export interface AppUpdaterClient {
  status: () => Promise<AppUpdateCheckResult>;
  checkAndDownload: (
    onEvent: (event: AppUpdateDownloadEvent) => void,
  ) => Promise<AppUpdateCheckResult>;
  installAndRelaunch: (expectedVersion: string, approvedRuns: string[]) => Promise<boolean>;
  reset: () => Promise<void>;
}

type NativeDownloadEvent =
  | { type: 'started'; contentLength?: number }
  | { type: 'progress'; chunkLength: number }
  | { type: 'finished' };

export interface NativeUpdaterBindings {
  status: () => Promise<NativeAppUpdateSnapshotDto>;
  checkAndStage: () => Promise<NativeAppUpdateSnapshotDto>;
  installNow: AppUpdaterClient['installAndRelaunch'];
  discard: () => Promise<void>;
  listenForProgress: (
    listener: (event: NativeDownloadEvent) => void,
  ) => Promise<() => void>;
}

export type LoadNativeUpdaterBindings = () => Promise<NativeUpdaterBindings>;

export const isAutomaticUpdaterEnabled = (): boolean =>
  import.meta.env.PROD && isTauriEnvironment();

const loadNativeUpdaterBindings: LoadNativeUpdaterBindings = async () => {
  const { listen } = await import('@tauri-apps/api/event');
  return {
    status: appUpdateStatus,
    checkAndStage: appUpdateCheckAndStage,
    installNow: appUpdateInstallNow,
    discard: appUpdateDiscard,
    listenForProgress: (listener) =>
      listen<NativeDownloadEvent>('app-update://download-progress', (event) => {
        listener(event.payload);
      }),
  };
};

const mapSnapshot = ({ currentVersion, update }: NativeAppUpdateSnapshotDto): AppUpdateCheckResult => {
  if (!update || update.version === currentVersion) return { currentVersion, update: null };
  const activationError = update.error || (update.phase === 'failed' ? 'UPDATE_ACTIVATION_FAILED' : null);
  return {
    currentVersion,
    update: {
      currentVersion: update.currentVersion,
      version: update.version,
      date: update.date,
      notes: update.notes,
      activationAttempts: update.activationAttempts,
      activationPhase: activationError === ACTIVATION_UNCONFIRMED ? 'unconfirmed' : update.phase,
      activationError,
    },
  };
};

export class TauriAppUpdaterClient implements AppUpdaterClient {
  constructor(
    private readonly loadBindings: LoadNativeUpdaterBindings = loadNativeUpdaterBindings,
  ) {}

  async status(): Promise<AppUpdateCheckResult> {
    const bindings = await this.loadBindings();
    return mapSnapshot(await bindings.status());
  }

  async checkAndDownload(
    onEvent: (event: AppUpdateDownloadEvent) => void,
  ): Promise<AppUpdateCheckResult> {
    const bindings = await this.loadBindings();
    const unlisten = await bindings.listenForProgress((event) => {
      if (event.type === 'started') {
        onEvent({ type: 'started', contentLength: event.contentLength ?? null });
      } else if (event.type === 'progress') {
        onEvent({ type: 'progress', chunkLength: event.chunkLength });
      } else {
        onEvent({ type: 'finished' });
      }
    });
    try {
      const snapshot = await bindings.checkAndStage();
      return mapSnapshot(snapshot);
    } finally {
      unlisten();
    }
  }

  async installAndRelaunch(expectedVersion: string, approvedRuns: string[]): Promise<boolean> {
    const bindings = await this.loadBindings();
    return bindings.installNow(expectedVersion, approvedRuns);
  }

  async reset(): Promise<void> {
    const bindings = await this.loadBindings();
    await bindings.discard();
  }
}

export const appUpdaterClient: AppUpdaterClient = new TauriAppUpdaterClient();

export type AppUpdateErrorOperation = 'check' | 'download' | 'install';

export const appUpdateErrorDetail = (operation: AppUpdateErrorOperation): string | null => {
  if (operation === 'download') {
    return i18n.t('updates.downloadFailed', 'The update could not be downloaded');
  }
  if (operation === 'install') {
    return i18n.t('updates.installFailed', 'The update could not be installed');
  }
  // The UI already translates the check failure heading in the current language.
  return null;
};
