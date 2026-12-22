import { matchesOperateRun, operateMachine, setOperateGraphOpen } from '../services/operateWorkspace';
import { create } from 'zustand';
import { readDocument } from '../services/agsdl/document';
import { architectLibrary } from '../services/ipc/architectLibrary';
import { ARCHIVE_RUN_PROJECT } from '../services/ipc/architectLaunch';
import type { RunHumanRequest030 } from '../types/agsdlRunUi030';
import type { OperateInboxAction } from '../types/generated/ipc';
import { retainedRunValue030, type RunInspection030 } from '../services/agsdl/runtimeProjection030';
import { projectRunGraph030, runCaptureKey030, runStepLabels030 } from '../services/agsdl/runGraphProjection030';
import { projectStaticSemantics030 } from '../services/agsdl/staticSemantics030';
import { sameHumanScope030 } from '../services/agsdl/humanRequests030';
import type { SystemStartId } from '../services/agsdlExecution/contracts';
import {
  isFinishedOperateRun, operateRunStatus, snoozeState, workflowHumanInstances030,
  type HiddenOperateAgents, type OperateInboxFilter, type OperateRunInput, type OperateRunRow,
  type OperateRunTarget, type OperateThreadRow,
} from '../services/operateInboxModel';
import { controlExecution030, deleteExecution030, stopExecution030, updateOperateInbox } from '../services/tauriIpc';
import {
  openWorkflowRun030, refreshArchiveRunAccess, refreshProjectRunAccess030, subscribeWorkflowRunAccess030, workflowAgentTaskId,
  workflowRunAccessSnapshot030, workflowRunTargetSnapshot030, type WorkflowRunRegistration030,
} from '../services/workflowAgentTasks';
import { instanceOperatorState030, runOperatorAction030, threadOperatorAction030, type ObservedOperatorAction030 } from '../services/agsdl/operator030';
import type { RunOperatorAction030 } from '../services/ipc/agsdlExecution030';
import { useAppStore } from './useAppStore';
import { useTaskStore } from './useTaskStore';
import { useOperateTabsStore } from './useOperateTabsStore';
import { runTerminalTaskId } from '../services/runTerminal';

interface OperateInboxState {
  runs: readonly OperateRunInput[];
  filter: OperateInboxFilter;
  hiddenAgents?: HiddenOperateAgents;
  nowMs: number;
  loading: boolean;
  readFailed: boolean;
  /** The queue currently shows at least one task to open. */
  selectable: boolean;
  setFilter: (filter: OperateInboxFilter) => void;
  setHiddenAgents: (provider?: HiddenOperateAgents) => void;
}
export const useOperateInboxStore = create<OperateInboxState>(set => ({
  runs: [], filter: {}, nowMs: Date.now(), loading: false, readFailed: false, selectable: false,
  setFilter: filter => set({ filter }),
  setHiddenAgents: hiddenAgents => set({ hiddenAgents }),
}));

function executionLabels(inspection: RunInspection030, requests: readonly RunHumanRequest030[]) {
  const { scope, occurrences, revision } = inspection.state;
  if (occurrences.kind !== 'ready' || occurrences.revision !== revision) return;
  try {
    const source = inspection.capture.authoredSource;
    const semantics = projectStaticSemantics030(source, undefined, true);
    const stepLabels = runStepLabels030(source, semantics);
    const graph = projectRunGraph030(scope, semantics, occurrences.value);
    const visits = new Map(graph.map(visit => [visit.activationId, visit.staticOccurrenceId]));
    const titles = new Map<string, Set<string>>();
    for (const visit of graph) {
      const instance = visit.occurrence.activation.instanceId;
      const title = visit.staticOccurrenceId && stepLabels.get(visit.staticOccurrenceId);
      if (!instance || !title) continue;
      if (!titles.has(instance)) titles.set(instance, new Set());
      titles.get(instance)!.add(title);
    }
    const captureKey = runCaptureKey030(scope);
    const labels = new Map<string, string>();
    for (const request of requests) {
      const stepIds = new Set(request.occurrences.map(({ activation }) =>
        activation.kind === 'available' && runCaptureKey030(activation.scope) === captureKey
          ? visits.get(activation.activationId) : undefined));
      const stepId = stepIds.size === 1 ? [...stepIds][0] : undefined;
      const label = stepId && stepLabels.get(stepId);
      if (label) labels.set(request.id, label);
    }
    return { requests: labels, instance: (id: string) => {
      const names = titles.get(id);
      return names?.size === 1 ? [...names][0] : undefined;
    } };
  } catch {
    // The execution name is available even when its captured source cannot be read.
    return undefined;
  }
}

function authoredTitle(inspection: RunInspection030 | null | undefined): string | undefined {
  try {
    const { title } = readDocument(inspection!.capture.authoredSource);
    return typeof title === 'string' && title.trim() ? title.trim() : undefined;
  } catch { return undefined; }
}

function readRunInputs(
  registration: WorkflowRunRegistration030,
  tasksById: ReadonlyMap<string, { title: string; plan_title: string | null }>,
  projects: ReadonlyMap<string, string>,
): OperateRunInput[] {
  const snapshot = registration.access.getSnapshot();
  const entries = new Map(retainedRunValue030(snapshot.history)?.map(entry => [entry.scope.systemStartId, entry]));
  const ids = new Set([...snapshot.historyOrder, ...entries.keys(), ...Object.keys(snapshot.runs)]);
  return [...ids].flatMap(id => {
    const read = snapshot.runs[id];
    const inspection = read && retainedRunValue030(read);
    const history = entries.get(id);
    const state = inspection?.state;
    // The monitor can refresh one run independently of the history.
    const latest = inspection && (!history || (inspection.observation?.order ?? 0) >= (history.observation?.order ?? 0))
      ? { ...inspection.state, inbox: inspection.inbox, observation: inspection.observation } : history;
    if (!latest) return [];
    const { scope, verdict, physicalPending, stopping, paused, inbox: facts } = latest;
    if (state && runCaptureKey030(scope) !== runCaptureKey030(state.scope)) return [];
    const requestsByInstance = new Map<string, RunHumanRequest030[]>();
    const unlinkedRequests: RunHumanRequest030[] = [];
    const knownInstances = new Set(state?.instances.map(instance => instance.id));
    const openRequests = (retainedRunValue030(latest.humans) ?? [])
      .filter(request => request.state.kind === 'open' && sameHumanScope030(request.scope, scope));
    for (const request of openRequests) {
      const ids = inspection ? [...workflowHumanInstances030(inspection, request)].filter(id => knownInstances.has(id)) : [];
      if (!ids.length) unlinkedRequests.push(request);
      for (const id of ids) {
        if (!requestsByInstance.has(id)) requestsByInstance.set(id, []);
        requestsByInstance.get(id)!.push(request);
      }
    }
    const systemLabel = registration.systemLabel ?? (state?.instances[0]
      ? tasksById.get(workflowAgentTaskId(id, state.instances[0].id))?.plan_title : undefined) ?? authoredTitle(inspection) ?? scope.source.owner.planId;
    const archiveRun = registration.archiveRuns?.get(id);
    const projectId = archiveRun?.projectId ?? scope.source.owner.projectId;
    const projectLabel = projects.get(projectId);
    const failures = new Set(facts?.failedInstanceIds);
    const labels = inspection && executionLabels(inspection, openRequests);
    return [{
      scope, conversationId: registration.scope.conversationId,
      location: registration.location ?? { kind: 'local' },
      systemLabel, projectLabel, projectId, runName: archiveRun?.runName ?? undefined,
      status: operateRunStatus(verdict, physicalPending, stopping ?? false, facts?.stoppedByUser ?? false, paused),
      physicalPending, operatorAction: inspection && runOperatorAction030(inspection) || undefined,
      facts, stale: snapshot.history.kind === 'stale' || read?.kind === 'stale' || !!snapshot.runFailures[id],
      unlinkedRequests,
      requestTaskLabels: labels?.requests,
      threads: (state?.instances ?? []).map(instance => ({
        instanceId: instance.id, agentId: instance.agent, requests: requestsByInstance.get(instance.id) ?? [],
        agentLabel: [archiveRun?.agentNames?.[instance.agent] || instance.agent, instance.selectorName].filter(Boolean).join(' · '),
        idle: !instance.currentActivationId && !instance.queueActivationIds.length
          ? instance.selectorKind === 'shared' && !instance.discarded && !paused ? 'available' as const : 'done' as const
          : undefined,
        taskLabel: labels?.instance(instance.id) || tasksById.get(workflowAgentTaskId(id, instance.id))?.title.trim() || undefined,
        reason: inspection && instanceOperatorState030(inspection, instance)
          ? 'interrupted' : failures.has(instance.id) ? 'error' : undefined,
        operatorAction: inspection ? threadOperatorAction030(inspection, instance) : undefined,
      })),
    }];
  });
}

// The workspace stays live when either side panel is collapsed.
let inboxObservers = 0;
let releaseInbox: (() => void) | undefined;
export function subscribeOperateInbox(): () => void {
  if (++inboxObservers === 1) releaseInbox = observeOperateInbox();
  return () => {
    if (--inboxObservers === 0) { releaseInbox?.(); releaseInbox = undefined; }
  };
}

function observeOperateInbox(): () => void {
  let subscriptions: (() => void)[] = [];
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  const tick = () => {
    clearTimeout(wakeTimer);
    const nowMs = Date.now();
    let next = nowMs + 60_000;
    for (const run of useOperateInboxStore.getState().runs) {
      if (isFinishedOperateRun(run.status)) continue;
      for (const thread of run.facts?.threads ?? []) {
        if (thread.snoozeUntilMs !== null && snoozeState(thread, nowMs) === 'snoozed') {
          next = Math.min(next, thread.snoozeUntilMs);
        }
      }
    }
    useOperateInboxStore.setState({ nowMs });
    wakeTimer = setTimeout(tick, next - nowMs);
  };
  const hiddenByExecution = new Map<string, ReadonlySet<string>>();
  const pendingHidden = new Set<string>();
  let active = true;
  const publish = () => {
    const { standaloneProjects, projectGroups } = useAppStore.getState();
    const tasks = useTaskStore.getState();
    const tasksById = new Map(tasks.tasks.filter(task => task.workflow_execution).map(task => [task.id, task]));
    const projects = new Map([...projectGroups.flatMap(group => group.projects), ...standaloneProjects].map(project => [project.id, project.name]));
    const registrations = workflowRunAccessSnapshot030().filter(item => projects.has(item.scope.owner.projectId) ||
      item.scope.owner.projectId === ARCHIVE_RUN_PROJECT || item.location?.kind === 'remote');
    const runs = registrations.flatMap(item => readRunInputs(item, tasksById, projects));
    const currentIds = new Set(runs.map(run => run.scope.systemStartId));
    for (const id of hiddenByExecution.keys()) {
      if (!currentIds.has(id)) hiddenByExecution.delete(id);
    }
    for (const run of runs) {
      if (run.location.kind !== 'local') continue;
      const id = run.scope.systemStartId;
      if (hiddenByExecution.has(id) || pendingHidden.has(id)) continue;
      pendingHidden.add(id);
      void architectLibrary.executionHiddenAgents(id).then(ids => {
        if (!active) return;
        hiddenByExecution.set(id, new Set(ids));
        useOperateInboxStore.getState().setHiddenAgents(scope => hiddenByExecution.get(scope.systemStartId) ?? new Set());
      }).catch(() => {}).finally(() => pendingHidden.delete(id));
    }
    useOperateInboxStore.setState({
      runs,
      loading: tasks.isLoading || registrations.some(item => item.access.getSnapshot().history.kind === 'loading'),
      readFailed: !!tasks.lastError || registrations.some(item => {
        const snapshot = item.access.getSnapshot();
        return !!item.catalogError || snapshot.history.kind === 'error' || snapshot.history.kind === 'stale' || Object.keys(snapshot.runFailures).length > 0;
      }),
    });
    tick();
  };
  const follow = () => {
    subscriptions.forEach(stop => stop());
    subscriptions = workflowRunAccessSnapshot030().map(({ access }) => access.subscribe(publish));
    publish();
  };
  const stopRegistry = subscribeWorkflowRunAccess030(follow);
  const stopTasks = useTaskStore.subscribe((next, previous) => {
    if (next.tasks !== previous.tasks || next.isLoading !== previous.isLoading || next.lastError !== previous.lastError) publish();
  });
  const stopProjects = useAppStore.subscribe((next, previous) => {
    if (next.standaloneProjects !== previous.standaloneProjects || next.projectGroups !== previous.projectGroups) publish();
  });
  follow();
  let projectRefresh: Promise<void> | undefined;
  const refreshRuns = () => {
    void refreshArchiveRunAccess({ poll: true }).catch(() => {});
    projectRefresh ??= refreshProjectRunAccess030().catch(() => {}).finally(() => { projectRefresh = undefined; });
  };
  refreshRuns();
  const archivePoll = setInterval(refreshRuns, 5_000);
  return () => {
    clearInterval(archivePoll);
    active = false;
    useOperateInboxStore.getState().setHiddenAgents();
    stopRegistry(); stopTasks(); stopProjects();
    subscriptions.forEach(stop => stop());
    clearTimeout(wakeTimer);
  };
}

function accessFor(target: OperateRunTarget) {
  const key = runCaptureKey030(target.scope);
  return workflowRunAccessSnapshot030().find(registration => {
    if (operateMachine(registration.location) !== operateMachine(target.location) || registration.scope.conversationId !== target.conversationId) return false;
    const snapshot = registration.access.getSnapshot();
    const { systemStartId } = target.scope;
    const read = snapshot.runs[systemStartId];
    const run = read && retainedRunValue030(read);
    return (run && runCaptureKey030(run.state.scope) === key) ||
      retainedRunValue030(snapshot.history)?.some(entry => runCaptureKey030(entry.scope) === key);
  })?.access;
}

async function update(target: OperateRunTarget, action: OperateInboxAction) {
  await updateOperateInbox(target.scope, action);
  // The write succeeded even if an unrelated intent read fails.
  await accessFor(target)?.refreshRun(target.scope.systemStartId).catch(() => {});
}

export function markOperateRunOpened(target: OperateRunTarget) {
  return update(target, { kind: 'markOpened' });
}

export function snoozeOperateThread(thread: OperateThreadRow, untilMs: number) {
  if (!thread.canSnooze) return Promise.reject(new Error('Thread unavailable'));
  return update(thread, { kind: 'snooze', instanceId: thread.instanceId, activity: thread.facts?.activity ?? 0,
    untilMs, forRequest: !!thread.requestId });
}

export function openOperateRun(target: OperateRunTarget, requestId?: string) {
  openWorkflowRun030({ scope: target.scope, machineId: operateMachine(target.location), conversationId: target.conversationId, requestId });
}

export function showOperateGraph(target: OperateRunTarget) {
  const selected = workflowRunTargetSnapshot030();
  if (!selected || !matchesOperateRun(selected, target))
    openOperateRun(target);
  setOperateGraphOpen(true);
}

export async function inspectOperateThread(thread: OperateThreadRow) {
  const { scope, conversationId, instanceId, requestId, facts } = thread;
  openWorkflowRun030({ scope, machineId: operateMachine(thread.location), conversationId, instanceId, requestId });
  if (facts?.snoozeUntilMs != null && facts.snoozedAtActivity != null && snoozeState(facts, Date.now()) !== 'snoozed') {
    await update(thread, { kind: 'dismissWake', instanceId,
      untilMs: facts.snoozeUntilMs, snoozedAtActivity: facts.snoozedAtActivity });
  }
}

const terminating = new Map<string, Promise<void>>();
/** Call after the user confirms. The next engine projection decides when Stop is complete. */
export function terminateOperateRun(run: OperateRunTarget & Pick<OperateRunRow, 'key' | 'canTerminate'>): Promise<void> {
  if (!run.canTerminate) return Promise.reject(new Error('Run unavailable'));
  const existing = terminating.get(run.key);
  if (existing) return existing;
  const { systemStartId, snapshotId } = run.scope;
  const operation = (async () => {
    try {
      const receipt = await stopExecution030({ systemStartId: systemStartId as SystemStartId, requestId: `operate-stop:${snapshotId}` });
      if (receipt.kind === 'none' || receipt.kind === 'uncertain') throw new Error('Stop confirmation unavailable');
    } finally {
      await accessFor(run)?.refreshRun(systemStartId).catch(() => {});
      terminating.delete(run.key);
    }
  })();
  terminating.set(run.key, operation);
  return operation;
}

const controls = new Map<string, Promise<void>>();
const pendingRequests = new Map<string, string>();
const controlKey = (scope: OperateRunTarget['scope'], action: RunOperatorAction030) =>
  'macro.operate.control:' + JSON.stringify([runCaptureKey030(scope), action.kind, 'activationId' in action ? action.activationId : null]);

export function controlOperateRun(target: OperateRunTarget, observed: ObservedOperatorAction030): Promise<void> {
  const { revision, ...action } = observed;
  const key = controlKey(target.scope, action);
  const observation = JSON.stringify([key, revision]);
  const existing = controls.get(observation);
  if (existing) return existing;
  let pending = pendingRequests.get(key);
  try { pending = localStorage.getItem(key) ?? pending; } catch { /* storage can be unavailable */ }
  const prefix = revision + ':';
  const requestId = pending?.startsWith(prefix) ? pending.slice(prefix.length) : crypto.randomUUID();
  const value = prefix + requestId;
  pendingRequests.set(key, value);
  try { localStorage.setItem(key, value); } catch { /* keep the in-memory copy */ }
  const forget = () => {
    if (pendingRequests.get(key) === value) pendingRequests.delete(key);
    try {
      if (localStorage.getItem(key) === value) localStorage.removeItem(key);
    } catch { /* storage can be unavailable */ }
  };
  const operation = controlExecution030({ scope: target.scope, requestId, action }).then(forget, error => {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
    if (['OPERATOR_TRANSITION', 'CONFLICT', 'CORRELATION', 'HOST_CAPABILITY', 'INPUT_CONSTRAINT'].includes(String(code))) forget();
    throw error;
  }).finally(async () => {
    controls.delete(observation);
    await accessFor(target)?.refreshRun(target.scope.systemStartId).catch(() => {});
  });
  controls.set(observation, operation);
  return operation;
}

/** Run data is removed by the command even if cleanup needs to be retried. */
export async function deleteOperateRun(run: OperateRunRow): Promise<void> {
  if (!run.canDelete) throw new Error('Run unavailable');
  const access = accessFor(run);
  let removed = false;
  try {
    await deleteExecution030(run.scope);
    removed = true;
  } catch (error) {
    removed = typeof error === 'object' && error !== null && 'code' in error && error.code === 'DELETE_CLEANUP_PENDING';
    throw error;
  } finally {
    if (removed) {
      const tabs = useOperateTabsStore.getState();
      const prefix = workflowAgentTaskId(run.scope.systemStartId, '');
      for (const id of tabs.byTask.keys()) if (id.startsWith(prefix)) tabs.clearTask(id);
      tabs.clearTask(runTerminalTaskId(run.scope.systemStartId));
      const selected = workflowRunTargetSnapshot030();
      if (selected && matchesOperateRun(selected, run)) openWorkflowRun030(null);
      useOperateInboxStore.setState(state => ({
        filter: state.filter.runKey === run.key ? { ...state.filter, runKey: undefined } : state.filter,
        runs: state.runs.filter(item => item.location.kind !== 'local' || runCaptureKey030(item.scope) !== runCaptureKey030(run.scope)),
      }));
      await access?.refreshHistory().catch(() => {});
      await refreshArchiveRunAccess().catch(() => {});
    }
  }
}
