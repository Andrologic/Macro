import type { AppUpdateState } from '../../stores/useAppUpdateStore';

export type Translate = (key: string, fallback: string, options?: Record<string, unknown>) => string;

export const updateFailureLabel = (
  operation: AppUpdateState['errorOperation'],
  translate: Translate,
): string => {
  switch (operation) {
    case 'check':
      return translate('updates.checkFailed', 'Unable to check for updates');
    case 'download':
      return translate('updates.downloadFailed', 'The update could not be downloaded');
    case 'install':
      return translate('updates.installFailed', 'The update could not be installed');
    case 'cleanup':
      return translate('updates.cleanupFailed', 'The previous update package could not be removed.');
    default:
      return translate('updates.updateFailed', 'The update could not be completed');
  }
};
