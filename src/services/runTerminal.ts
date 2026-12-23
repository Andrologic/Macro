import { operateMachine, workflowRunTargetSnapshot030, type WorkflowRunTarget030 } from './operateWorkspace';
import type { WorkflowRunRegistration030 } from './workflowRunAccess';

/** Matches the reserved owner written by `terminal_create_run_tab`. */
const RUN_TERMINAL_PROJECT = 'agsdl-run';
export const RUN_FOLDER_UNAVAILABLE = 'RUN_FOLDER_UNAVAILABLE';

export interface RunTerminalTarget {
  systemStartId: string;
  label: string;
}

export const runTerminalTaskId = (systemStartId: string): string => `${RUN_TERMINAL_PROJECT}:${systemStartId}`;

export const isSelectedRun = (systemStartId: string): boolean =>
  workflowRunTargetSnapshot030()?.scope.systemStartId === systemStartId;

/** Only a run launched on this machine has a working folder a local shell can open. */
export function resolveRunTerminalTarget(
  target: WorkflowRunTarget030,
  registrations: readonly WorkflowRunRegistration030[],
): RunTerminalTarget | null {
  if (target.machineId !== undefined) return null;
  const { systemStartId } = target.scope;
  for (const { location, archiveRuns, systemLabel } of registrations) {
    const run = operateMachine(location) === undefined ? archiveRuns?.get(systemStartId) : undefined;
    if (run) return { systemStartId, label: run.runName || systemLabel || run.systemLabel };
  }
  return null;
}
