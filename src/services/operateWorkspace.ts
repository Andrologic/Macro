import { useSyncExternalStore } from 'react';
import type { RunHumanRequest030 } from '../types/agsdlRunUi030';
import type { AppMode } from '../types';

export const demoWorkflowJourney = import.meta.env.DEV && import.meta.env.VITE_MACRO_DEMO === '1';

/** Implement remains the persisted mode and Pilot discriminator. */
export const isOperateWorkspace = (mode: AppMode) => mode === 'Implement' && !demoWorkflowJourney;

// Keep room for the conversation and the two panel dividers.
export const operatePanelBreakpoint = (left: number, right: number) => Math.max(1024, left + right + 480);

export type WorkflowRunTarget030 = Pick<RunHumanRequest030, 'scope'> & {
  requestId?: string;
  conversationId?: string;
  instanceId?: string;
  activationId?: string;
};

type OperateSelection = { kind: 'tasks' } | { kind: 'agents'; target: WorkflowRunTarget030 | null };
let selection: OperateSelection = demoWorkflowJourney ? { kind: 'tasks' } : { kind: 'agents', target: null };
const listeners = new Set<() => void>();
export const subscribeWorkflowRunTarget030 = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const snapshot = () => selection;
export function useOperateSelection() {
  return useSyncExternalStore(subscribeWorkflowRunTarget030, snapshot, snapshot);
}
export const workflowRunTargetSnapshot030 = () => selection.kind === 'agents' ? selection.target : null;
export function openWorkflowRun030(target: WorkflowRunTarget030 | null): void {
  selection = { kind: 'agents', target };
  listeners.forEach(listener => listener());
}
export function openClassicTasks(): void {
  selection = { kind: 'tasks' };
  listeners.forEach(listener => listener());
}
