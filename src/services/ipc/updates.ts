/** updates IPC wrappers and frontend adapters. */

import { invoke } from "../tauriRuntimeBridge";
import type { NativeAppUpdateSnapshotDto } from "./updates.types";

export async function appUpdateStatus(): Promise<NativeAppUpdateSnapshotDto> {
  return invoke<NativeAppUpdateSnapshotDto>('app_update_status');
}

export async function appUpdateCheckAndStage(): Promise<NativeAppUpdateSnapshotDto> {
  return invoke<NativeAppUpdateSnapshotDto>('app_update_check_and_stage');
}

export async function appUpdateExitAfterCleanShutdown(): Promise<void> {
  return invoke<void>('app_update_exit_after_clean_shutdown');
}

export async function appExitCleanly(): Promise<void> {
  return invoke<void>('app_exit_cleanly');
}

/** Process-owned executions, independent of the selected project or panel. */
export async function appShutdownActiveRuns(): Promise<string[]> {
  return invoke<string[]>('app_shutdown_active_runs');
}

/** The ids limit consent; native ownership determines what is retired. */
export async function appShutdownPrepare(approvedRuns: string[]): Promise<void> {
  return invoke<void>('app_shutdown_prepare', { approvedRuns });
}

export async function appUpdateDiscard(): Promise<void> {
  return invoke<void>('app_update_discard');
}

export async function appUpdateInstallNow(expectedVersion: string, approvedRuns: string[]): Promise<boolean> {
  return invoke<boolean>('app_update_install_now', { expectedVersion, approvedRuns });
}

export async function appInstallerCloseRequestPending(): Promise<boolean> {
  return invoke<boolean>('app_installer_close_request_pending');
}

export async function appInstallerCloseRespond(accepted: boolean): Promise<void> {
  return invoke<void>('app_installer_close_respond', { accepted });
}
