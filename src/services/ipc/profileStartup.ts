import { invoke } from '../tauriRuntimeBridge';
import { isTauriAvailable } from './runtime';

export class ProfileStartupError extends Error {
  constructor(readonly recovery: { diagnostics: string }) {
    super(recovery.diagnostics);
  }
}

export const checkProfileStartup = async (): Promise<void> => {
  if (!isTauriAvailable()) return;
  const recovery = await invoke<{ diagnostics: string } | null>('profile_startup_recovery');
  if (recovery) throw new ProfileStartupError(recovery);
};

export const retryProfileStartup = (): Promise<void> => invoke('profile_recovery_retry');
