import type { ScheduledLaunch } from "./ipc/architectSchedule";
import type { RunHumanContent030, RunHumanRequest030, RunScope030, RunVerdict030 } from '../types/agsdlRunUi030';
import type { OperateRunFacts, OperateThreadFacts } from '../types/generated/ipc';
import { sameHumanScope030 } from './agsdl/humanRequests030';
import { runCaptureKey030 } from './agsdl/runGraphProjection030';
import type { ObservedOperatorAction030 } from './agsdl/operator030';
import type { RunInspection030 } from './agsdl/runtimeProjection030';

export type OperateReason = 'question' | 'approval' | 'error' | 'interrupted'
  | 'finished' | 'activity' | 'snoozeElapsed' | 'snoozed';
export type OperateRunStatus = 'active' | 'paused' | 'stopping' | 'succeeded' | 'terminated' | 'failed' | 'interrupted';
export type OperateLocation = { kind: 'local' } | { kind: 'remote'; machineId: string; label: string };

export interface OperateRunTarget {
  location?: OperateLocation;
  scope: RunScope030;
  conversationId?: string;
}
export interface OperateRunInput extends OperateRunTarget {
  location: OperateLocation;
  systemLabel: string;
  projectLabel?: string;
  projectId?: string;
  runName?: string;
  status: OperateRunStatus;
  facts?: OperateRunFacts;
  operatorAction?: ObservedOperatorAction030;
  physicalPending?: string;
  stale: boolean;
  threads: readonly {
    instanceId: string;
    agentId: string;
    agentLabel: string;
    taskLabel?: string;
    idle?: 'available' | 'done';
    requests: readonly RunHumanRequest030[];
    reason?: 'error' | 'interrupted';
    operatorAction?: ObservedOperatorAction030;
  }[];
  unlinkedRequests: readonly RunHumanRequest030[];
  requestTaskLabels?: ReadonlyMap<string, string>;
}

/** What a listed request says about itself; `title` stays null until the engine attested a readable one. */
export interface OperateRequestSummary {
  kind: RunHumanContent030['kind'];
  title: string | null;
}

export interface OperateRunRow extends OperateRunTarget {
  kind: 'run';
  key: string;
  location: OperateLocation;
  systemId: string;
  systemLabel: string;
  projectLabel?: string;
  runLabel: string;
  status: OperateRunStatus;
  stale: boolean;
  unopened: boolean;
  /** Open human requests of a running run, whichever thread or filter lists them. */
  waitingRequests: number;
  canTerminate: boolean;
  canDelete: boolean;
  operatorAction?: ObservedOperatorAction030;
  startedAtMs: number | null;
  finishedAtMs: number | null;
  threads: readonly OperateThreadRow[];
}
export interface OperateThreadRow extends OperateRunTarget {
  kind: 'thread';
  key: string;
  runKey: string;
  instanceId: string;
  agentId: string;
  agentLabel: string;
  taskLabel?: string;
  idle?: 'available' | 'done';
  systemLabel: string;
  projectLabel?: string;
  runLabel: string;
  location: OperateLocation;
  reason?: OperateReason;
  requestId?: string;
  request?: OperateRequestSummary;
  hidden: boolean;
  stale: boolean;
  canSnooze: boolean;
  operatorAction?: ObservedOperatorAction030;
  elapsedMs: number | null;
  activityAtMs: number | null;
  responseDeadlineMs: number | null;
  facts?: OperateThreadFacts;
}
export type OperateAttentionRow = OperateThreadRow | {
  kind: 'scheduleAttention';
  key: string;
  schedule: ScheduledLaunch;
  reason: 'scheduleIssue';
} | {
  kind: 'runAttention';
  key: string;
  run: OperateRunRow;
  reason: 'finished' | 'approval' | 'question';
  requestId?: string;
  request?: OperateRequestSummary;
  taskLabel?: string;
  responseDeadlineMs: number | null;
  elapsedMs: number | null;
};
export interface OperateInboxFilter {
  systemId?: string;
  runKey?: string;
  query?: string;
  showHidden?: boolean;
}
export interface OperateInboxSections {
  attention: readonly OperateAttentionRow[];
  active: readonly OperateRunRow[];
  snoozed: readonly OperateThreadRow[];
  finished: readonly OperateRunRow[];
  scheduled: readonly ScheduledLaunch[];
  executions: readonly { key: string; label: string; system: string; machine?: string; startedAtMs: number | null }[];
  systems: readonly { id: string; label: string }[];
}

export type HiddenOperateAgents = (scope: RunScope030) => ReadonlySet<string>;
const emptyHiddenAgents = new Set<string>();
const noHiddenAgents: HiddenOperateAgents = () => emptyHiddenAgents;

export function operateRunStatus(
  verdict: RunVerdict030, physicalPending: string, stopping: boolean, stoppedByUser: boolean, paused = false,
): OperateRunStatus {
  if (verdict === 'interrupted') return 'interrupted';
  if (verdict === null || physicalPending !== '0') return stopping || stoppedByUser ? 'stopping' : paused ? 'paused' : 'active';
  if (verdict === 'cancelled' && stoppedByUser) return 'terminated';
  return verdict === 'succeeded' ? 'succeeded' : 'failed';
}
export const isFinishedOperateRun = (status: OperateRunStatus) => status !== 'active' && status !== 'paused' && status !== 'stopping';

export function snoozeState(facts: OperateThreadFacts | undefined, now: number): 'snoozed' | 'activity' | 'snoozeElapsed' | undefined {
  if (!facts || facts.snoozeUntilMs === null) return undefined;
  if (facts.activity !== facts.snoozedAtActivity) return 'activity';
  return facts.snoozeUntilMs <= now ? 'snoozeElapsed' : 'snoozed';
}

/** Shared by the workflow task catalogue, notification observer, and inbox. */
export function workflowHumanInstances030(inspection: RunInspection030, request: RunHumanRequest030): ReadonlySet<string> {
  const { scope, occurrences, revision } = inspection.state;
  if (!sameHumanScope030(request.scope, scope) || occurrences.kind !== 'ready' || occurrences.revision !== revision) return new Set();
  const key = runCaptureKey030(scope);
  const links = new Set(request.occurrences.flatMap(({ activation }) =>
    activation.kind === 'available' && runCaptureKey030(activation.scope) === key ? [activation.activationId] : []));
  return new Set(occurrences.value.flatMap(item =>
    item.activation.instanceId && links.has(item.activation.id) && runCaptureKey030(item.scope) === key
      ? [item.activation.instanceId] : []));
}

export function isOperateRequestSnoozed(inspection: RunInspection030 | undefined, request: RunHumanRequest030, now = Date.now()): boolean {
  if (!inspection?.inbox) return false;
  const instances = workflowHumanInstances030(inspection, request);
  return instances.size > 0 && [...instances].every(id =>
    snoozeState(inspection.inbox?.threads.find(thread => thread.instanceId === id), now) === 'snoozed');
}

export function operateRunKey({ location, scope }: Pick<OperateRunInput, 'location' | 'scope'>) {
  return JSON.stringify([location.kind === 'remote' ? location.machineId : null, runCaptureKey030(scope)]);
}

const requestReason = (request: RunHumanRequest030) =>
  request.content.kind === 'question' ? 'question' : 'approval';
const MAX_REQUEST_TITLE = 200;
const oneLine = (text: string) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line ? line.slice(0, MAX_REQUEST_TITLE) : null;
};
/**
 * Only text the engine attested for a person to read: the title of an approval or
 * choice, the prompt of a question. A plan or an unclassified request has none.
 */
export function operateRequestSummary(request: RunHumanRequest030): OperateRequestSummary {
  const { content } = request;
  const title = content.kind === 'flowChoice' || content.kind === 'actionApproval' ? oneLine(content.title)
    : content.kind === 'question' ? oneLine(content.question) : null;
  return { kind: content.kind, title };
}
const elapsed = (at: number | null, now: number) => at === null ? null : Math.max(0, now - at);
const newestFirst = (a: number | null, b: number | null) => (b ?? -1) - (a ?? -1);
const soonestFirst = (a: number | null, b: number | null) => a === b ? 0 : a === null ? 1 : b === null ? -1 : a - b;

/**
 * Gesture the item asks for, most pressing first: a person is asked (0), something
 * went wrong (1), then results and reminders to read (2).
 */
export type OperateAttentionTier = 0 | 1 | 2;
export function operateAttentionTier(row: OperateAttentionRow): OperateAttentionTier {
  if (row.kind === 'scheduleAttention') return 1;
  if (row.kind === 'runAttention') {
    return row.reason !== 'finished' ? 0 : row.run.status === 'failed' || row.run.status === 'interrupted' ? 1 : 2;
  }
  return row.reason === 'question' || row.reason === 'approval' ? 0
    : row.reason === 'error' || row.reason === 'interrupted' ? 1 : 2;
}
export const searchKey = (value: string) => value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();

function responseDeadline(requests: readonly RunHumanRequest030[]): number | null {
  const times = requests.flatMap(request => {
    if (!['flowChoice', 'actionApproval'].includes(request.content.kind) || request.clock.kind !== 'available') return [];
    const { openedAtMs, timeoutMs } = request.clock.value;
    if (timeoutMs === null) return [];
    // Both values use the native epoch. Read and publication delays cannot extend the deadline.
    const deadline = Number(BigInt(openedAtMs) + BigInt(timeoutMs));
    return Number.isSafeInteger(deadline) ? [deadline] : [];
  });
  return times.length ? Math.min(...times) : null;
}

/** Show an approval before a question, with the nearest known approval deadline first. */
export function surfacedRequest(requests: readonly RunHumanRequest030[]): RunHumanRequest030 | undefined {
  const approvals = requests.filter(item => item.content.kind !== 'question');
  const pool = approvals.length ? approvals : requests;
  return pool.reduce<RunHumanRequest030 | undefined>((best, item) =>
    !best || soonestFirst(responseDeadline([item]), responseDeadline([best])) < 0 ? item : best, undefined);
}

export function operateSnoozeDeadlineWarning(thread: OperateThreadRow, untilMs: number): number | null {
  const deadline = thread.responseDeadlineMs;
  return deadline !== null && deadline <= untilMs ? deadline : null;
}

export function selectOperateInbox(
  runs: readonly OperateRunInput[], filter: OperateInboxFilter, now: number,
  hiddenAgents: HiddenOperateAgents = noHiddenAgents,
  formatStart: (time: number) => string = time => new Date(time).toLocaleString(),
  schedules: readonly ScheduledLaunch[] = [],
): OperateInboxSections {
  const attention: { row: OperateAttentionRow; at: number | null; deadline: number | null }[] = [];
  const active: OperateRunRow[] = [], snoozed: OperateThreadRow[] = [], finished: OperateRunRow[] = [];
  const executions: OperateInboxSections['executions'][number][] = [];
  const systems = new Map<string, string>();
  const query = searchKey(filter.query?.trim() ?? '');

  for (const input of runs) {
    const { scope, location, status, systemLabel, projectLabel, facts, stale, conversationId } = input;
    const systemId = scope.source.owner.planId;
    systems.set(systemId, systemLabel);
    if (filter.systemId && filter.systemId !== systemId) continue;
    const key = operateRunKey(input);
    const startedAtMs = facts?.startedAtMs ?? null, finishedAtMs = facts?.finishedAtMs ?? null;
    const runLabel = input.runName?.trim() || (startedAtMs === null ? scope.systemStartId : formatStart(startedAtMs));
    executions.push({ key, label: runLabel, system: systemLabel, startedAtMs,
      machine: location.kind === 'remote' ? location.label : undefined });
    if (filter.runKey && filter.runKey !== key) continue;
    const runMatches = !query || searchKey([projectLabel, systemLabel, runLabel].filter(Boolean).join(' ')).includes(query);
    const terminal = isFinishedOperateRun(status);
    const canAct = !terminal && !stale && facts !== undefined && location.kind === 'local';
    const hidden = hiddenAgents(scope);
    const threadFacts = new Map(facts?.threads.map(item => [item.instanceId, item]));
    const threads: OperateThreadRow[] = [];
    const waiting = terminal ? new Set<string>() : new Set([...input.threads.flatMap(item => item.requests), ...input.unlinkedRequests].map(item => item.id));
    const row: OperateRunRow = { kind: 'run', key, scope, conversationId, location, systemId, systemLabel, projectLabel, runLabel,
      status, stale, unopened: terminal && !facts?.opened, waitingRequests: waiting.size, canTerminate: canAct,
      canDelete: terminal && !stale && location.kind === 'local' && input.physicalPending === '0',
      operatorAction: canAct ? input.operatorAction : undefined, startedAtMs, finishedAtMs, threads };

    for (const thread of input.threads) {
      const request = terminal ? undefined : surfacedRequest(thread.requests);
      const summary = request && operateRequestSummary(request);
      const stepLabel = request && input.requestTaskLabels?.get(request.id);
      const taskLabel = thread.taskLabel && thread.taskLabel !== thread.agentId ? thread.taskLabel : stepLabel;
      if (!runMatches && !searchKey([taskLabel, thread.agentLabel, summary?.title].filter(Boolean).join(' ')).includes(query)) continue;
      const meta = threadFacts.get(thread.instanceId);
      const snooze = terminal ? undefined : snoozeState(meta, now);
      const wake = meta?.snoozedForRequest ? undefined : snooze;
      const failure = status === 'terminated' ? undefined : thread.reason;
      const reason = snooze === 'snoozed' ? snooze : request ? requestReason(request) : failure ?? wake;
      const at = reason === 'snoozeElapsed' ? meta?.snoozeUntilMs ?? null
        : meta?.activityAtMs ?? startedAtMs;
      const item: OperateThreadRow = { kind: 'thread', key: JSON.stringify([key, thread.instanceId]), runKey: key,
        scope, conversationId, location, systemLabel, projectLabel, runLabel, instanceId: thread.instanceId,
        agentId: thread.agentId, agentLabel: thread.agentLabel, taskLabel, idle: thread.idle, hidden: hidden.has(thread.agentId), stale,
        reason, requestId: request?.id, request: summary, canSnooze: canAct, operatorAction: canAct ? thread.operatorAction : undefined, elapsedMs: elapsed(at, now), activityAtMs: at,
        facts: meta, responseDeadlineMs: responseDeadline(thread.requests) };
      const visible = !item.hidden || filter.showHidden;
      if (visible && snooze !== 'snoozed') threads.push(item);
      if (snooze === 'snoozed') {
        if (visible || request || thread.reason) snoozed.push(item);
      } else if (reason && !(terminal && facts?.opened)) attention.push({ row: item, at, deadline: item.responseDeadlineMs });
    }
    threads.sort((a, b) => newestFirst(a.activityAtMs, b.activityAtMs));
    const unlinked = terminal ? [] : input.unlinkedRequests
      .map(request => ({ request, summary: operateRequestSummary(request), taskLabel: input.requestTaskLabels?.get(request.id) }))
      .filter(({ summary, taskLabel }) => runMatches || searchKey([taskLabel, summary.title].filter(Boolean).join(' ')).includes(query));
    if (!runMatches && !threads.length && !unlinked.length) continue;
    (terminal ? finished : active).push(row);
    if (row.unopened) attention.push({ row: { kind: 'runAttention', key, run: row, reason: 'finished',
      responseDeadlineMs: null, elapsedMs: elapsed(finishedAtMs, now) }, at: finishedAtMs, deadline: null });
    const request = surfacedRequest(unlinked.map(item => item.request));
    const runRequest = unlinked.find(item => item.request === request);
    if (runRequest) {
      const { request, summary, taskLabel } = runRequest;
      const deadline = responseDeadline(unlinked.map(item => item.request));
      attention.push({ row: { kind: 'runAttention', key, run: row,
        reason: requestReason(request), requestId: request.id, request: summary, taskLabel,
        responseDeadlineMs: deadline, elapsedMs: elapsed(startedAtMs, now) },
      at: startedAtMs, deadline });
    }
  }
  const scheduled = schedules.filter(schedule => {
    const systemId = schedule.version.blueprintId;
    systems.set(systemId, schedule.systemLabel);
    return !filter.runKey && (!filter.systemId || systemId === filter.systemId) && (!query || searchKey(schedule.systemLabel).includes(query));
  });
  for (const schedule of scheduled) {
    if (schedule.issueCode) attention.push({ row: { kind: 'scheduleAttention', key: schedule.id, schedule,
      reason: 'scheduleIssue' }, at: schedule.issueAtMs, deadline: null });
  }
  // Stable: items of one tier keep their time order; requests with a known deadline go first.
  const byGesture = (a: (typeof attention)[number], b: (typeof attention)[number]) => {
    const tier = operateAttentionTier(a.row) - operateAttentionTier(b.row);
    return tier || (operateAttentionTier(a.row) === 0 ? soonestFirst(a.deadline, b.deadline) : 0) || newestFirst(a.at, b.at);
  };
  return { attention: attention.sort(byGesture).map(item => item.row),
    active: active.sort((a, b) => newestFirst(a.startedAtMs, b.startedAtMs)),
    snoozed: snoozed.sort((a, b) => newestFirst(a.activityAtMs, b.activityAtMs)),
    finished: finished.sort((a, b) => newestFirst(a.finishedAtMs, b.finishedAtMs)),
    executions: executions.sort((a, b) => newestFirst(a.startedAtMs, b.startedAtMs)),
    scheduled, systems: [...systems].map(([id, label]) => ({ id, label })).sort((a, b) => a.label.localeCompare(b.label)) };
}
