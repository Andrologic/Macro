import { useSyncExternalStore } from 'react';
import type { RunHumanRequest030 } from '../types/agsdlRunUi030';
import type { OperateLocation, OperateRunTarget } from './operateInboxModel';
import { sameHumanScope030 } from './agsdl/humanRequests030';
import type { ServerTarget } from './operateServerSelection';
import type { AppMode } from '../types';

export const demoWorkflowJourney = import.meta.env.DEV && import.meta.env.VITE_MACRO_DEMO === '1';

/** Implement remains the persisted mode and Pilot discriminator. */
export const isOperateWorkspace = (mode: AppMode) => mode === 'Implement' && !demoWorkflowJourney;

// Keep room for the conversation and the two panel dividers.
export const operatePanelBreakpoint = (left: number, right: number) => Math.max(1024, left + right + 480);

export type WorkflowRunTarget030 = Pick<RunHumanRequest030, 'scope'> & {
  requestId?: string;
  conversationId?: string;
  machineId?: string;
  /** A shared agent may accept a first message before its instance exists. */
  agentName?: string;
  instanceId?: string;
  activationId?: string;
};

export const operateMachine = (location?: OperateLocation) => location?.kind === 'remote' ? location.machineId : undefined;

export function matchesOperateRun(target: WorkflowRunTarget030, run: OperateRunTarget) {
  return target.machineId === operateMachine(run.location) &&
    (target.conversationId === undefined || target.conversationId === run.conversationId) &&
    (!('snapshotId' in target.scope) || target.scope.snapshotId === run.scope.snapshotId) &&
    sameHumanScope030(target.scope, run.scope);
}

type LocalSelection = {
  kind: 'tasks' | 'agents';
  target: WorkflowRunTarget030 | null;
  graphOpen?: boolean;
  followedRun?: WorkflowRunTarget030;
};
type OperateSelection = LocalSelection | {
  kind: 'server';
  server: ServerTarget;
  previous: LocalSelection;
  target: null;
  graphOpen?: boolean;
  followedRun?: WorkflowRunTarget030;
};
let selection: OperateSelection = demoWorkflowJourney ? { kind: 'tasks', target: null } : { kind: 'agents', target: null };
const listeners = new Set<() => void>();
export const subscribeWorkflowRunTarget030 = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
export const operateSelectionSnapshot = () => selection;
export function useOperateSelection() {
  return useSyncExternalStore(subscribeWorkflowRunTarget030, operateSelectionSnapshot, operateSelectionSnapshot);
}
export const workflowRunTargetSnapshot030 = () => selection.kind === 'agents' ? selection.target : null;
export function openWorkflowRun030(target: WorkflowRunTarget030 | null): void {
  // Opening one of the live steps must not send its card back down the list.
  const overview = target && !target.instanceId && !target.agentName && !target.requestId;
  const followedRun = overview ? target : target ? selection.followedRun : undefined;
  selection = { kind: 'agents', target, followedRun, graphOpen: !!target && !!selection.graphOpen };
  listeners.forEach(listener => listener());
}
// The agent graph has its own visibility. Architect and task panels keep their preferences.
export function setOperateGraphOpen(graphOpen: boolean): void {
  if (selection.kind !== 'agents' || !selection.target || selection.graphOpen === graphOpen) return;
  selection = { ...selection, graphOpen };
  listeners.forEach(listener => listener());
}
export function openClassicTasks(): void {
  selection = { kind: 'tasks', target: null };
  listeners.forEach(listener => listener());
}

export function openServerItem(server: ServerTarget) {
  const previous = selection.kind === 'server' ? selection.previous : selection;
  selection = { kind: 'server', server, previous, target: null };
  listeners.forEach(listener => listener());
}
export function closeServerItem() {
  if (selection.kind !== 'server') return;
  selection = selection.previous;
  listeners.forEach(listener => listener());
}
