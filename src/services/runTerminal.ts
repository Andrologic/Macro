import { operateMachine, workflowRunTargetSnapshot030, type WorkflowRunTarget030 } from './operateWorkspace';
import type { TerminalTaskScope } from './manualTerminalTargets';
import type { WorkflowRunRegistration030 } from './workflowAgentTasks';

/** Matches the reserved owner written by `terminal_create_run_tab`. */
const RUN_TERMINAL_PROJECT = 'agsdl-run';
export const RUN_FOLDER_UNAVAILABLE = 'RUN_FOLDER_UNAVAILABLE';

export interface RunTerminalTarget {
  systemStartId: string;
  label: string;
}

export const runTerminalTaskId = (systemStartId: string): string => `${RUN_TERMINAL_PROJECT}:${systemStartId}`;

export const runTerminalScope = (systemStartId: string): TerminalTaskScope => ({
  taskId: runTerminalTaskId(systemStartId),
  groupId: null,
  projectId: RUN_TERMINAL_PROJECT,
  preferredProjectId: RUN_TERMINAL_PROJECT,
  scopedProjectIds: [RUN_TERMINAL_PROJECT],
  projects: [],
});

export const selectedRunTerminalScope = (): TerminalTaskScope | null => {
  const target = workflowRunTargetSnapshot030();
  return target ? runTerminalScope(target.scope.systemStartId) : null;
};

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
