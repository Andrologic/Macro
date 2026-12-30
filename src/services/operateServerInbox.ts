import { operationPolicy } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { freshControls, unresolved, type Controls, type ControlStatus } from './operateControls';
import type { LaunchStatus } from './operateLaunches';
import type { LifecycleOperation, LifecycleStatus } from './operateLifecycle';
import type { DailyTiming, MissingSchedule, ScheduleRepeat } from './operateSchedules';
import type { OperateInboxFilter, OperateRunStatus } from './operateInboxModel';
import { isFinishedOperateRun, searchKey } from './operateInboxModel';

// Internal summaries for an injected reader. No Pilot task, wire operation or local run target.
export interface Binding {
  origin: string;
  account_id: string;
  instance_id: string;
  space_id: string;
  session_id: string;
  device_id: string;
  generation: number;
}

export interface Departure {
  firstDueAtMs: number;
  dueAtMs: number;
  reason: 'schedule_missed' | 'deployment_busy' | 'space_busy' | 'deployment_suspended'
    | 'mandate_expired' | 'mandate_revoked' | 'connection_reauth' | 'source_unavailable'
    | 'connection_missing' | 'model_unavailable' | 'mcp_unavailable' | 'interrupted' | 'failed' | 'refused';
  blockingRunId?: string;
}

export function lifecycleSettled(item: Deployment) {
  return !item.lifecyclePending && (!item.lifecycle || item.lifecycle.state === 'stale' || item.lifecycle.state === 'refused');
}

export interface Deployment {
  lifecyclePending?: boolean;
  departureHistory?: readonly Departure[];
  deployment_id: string;
  revision: number;
  version: number;
  state: 'active' | 'suspended';
  label: string;
  launchContext?: { models: readonly string[]; capabilities: readonly string[] };
  plan_sha256: string;
  mandate_id: string;
  mandateRead: {
    observed_at: string;
    departures: 'allowed' | 'expired' | 'revoked';
    mandate: Pick<Binding, 'account_id' | 'instance_id' | 'space_id'> & {
      mandate_id: string;
      revision: number;
      deployment_id: string;
      deployment_revision: number;
      plan_sha256: string;
      state: 'active' | 'revoked';
      validated_at: string;
      expires_at: string;
    };
  };
  localRevocation?: 'pending' | 'applied';
  revocationRetryId?: string;
  revocation?: 'pending' | 'applied';
  launch?: LaunchStatus;
  lifecycle?: LifecycleStatus;
  schedulePending?: boolean;
  missingSchedule?: MissingSchedule;
  scheduleGuarded?: boolean;
  schedule?: { nextAtMs: number; timeZone: string; scheduleId?: string; repeat?: ScheduleRepeat };
  lastResult?: OperateRunStatus;
  activeRunId?: string;
}

interface RunContext {
  startedAtMs?: number;
  version?: number;
  deploymentId?: string;
}

interface Run extends RunContext {
  id: string;
  label: string;
  status: OperateRunStatus;
  reportSummary?: string;
  requests: readonly { id: string; threadId: string; kind: 'question' | 'approval'; title: string | null }[];
}

export interface OperateServerInbox {
  // Active bindings are replaced together on account change, independently of retained reads.
  current: readonly Binding[];
  reads: readonly OperateServerRead[];
}

export interface OperateServerRead {
  online: boolean;
  /** A known inventory is being replaced. Mutations stay disabled. */
  refreshing?: boolean;
  controls?: Controls;
  relayCanRevoke?: boolean;
  relayCanReadRevocation?: boolean;
  instanceCanLaunch?: boolean;
  canReadLaunchReceipt?: boolean;
  canReadDetail?: boolean;
  instanceCanSchedule?: boolean;
  lifecycleAvailable?: readonly LifecycleOperation[];
  snapshot: {
    origin: string;
    space_id: string;
    serverLabel: string;
    observedAtMs: number;
    rights: Omit<Binding, 'origin' | 'space_id'> & {
      state: 'granted' | 'revoked';
      permissions: readonly string[];
    };
    deployments: readonly Deployment[];
    runs: readonly Run[];
    runsTruncated?: boolean;
  };
}

type MandateStatus = 'allowed' | 'expired' | 'revoked' | 'pending' | 'unknown';
function mandateStatus(item: Deployment, binding: Binding, now: number): MandateStatus {
  const { mandate: m, departures, observed_at } = item.mandateRead;
  if (m.account_id !== binding.account_id || m.instance_id !== binding.instance_id || m.space_id !== binding.space_id
    || m.mandate_id !== item.mandate_id || m.deployment_id !== item.deployment_id
    || m.deployment_revision !== item.revision || m.plan_sha256 !== item.plan_sha256) return 'unknown';
  if (m.state === 'revoked' || item.localRevocation === 'applied' || item.revocation === 'applied' || departures === 'revoked') return 'revoked';
  if (item.localRevocation === 'pending' || item.revocation === 'pending') return 'pending';
  const validated = Date.parse(m.validated_at);
  const observed = Date.parse(observed_at);
  const deadline = Math.min(Date.parse(m.expires_at), validated + 24 * 60 * 60 * 1000);
  if (departures === 'expired') return 'expired';
  if (!Number.isFinite(deadline) || !Number.isFinite(observed) || observed < validated) return 'unknown';
  if (!(Math.max(now, observed) < deadline)) return 'expired';
  return departures;
}

interface Summary {
  key: string;
  binding: Binding;
  serverLabel: string;
  observedAtMs: number;
  offline: boolean;
  refreshing?: boolean;
  label: string;
}
export type OperateServerRow = Summary & (
  | { kind: 'deployment'; deploymentId: string; mandateId: string; mandateRevision: number; revision: number; version: number; state: Deployment['state']; mandate: MandateStatus;
      departureHistory?: Deployment['departureHistory']; launchContext?: Deployment['launchContext'];
      schedule?: Deployment['schedule']; departure?: 'next' | 'held' | 'unconfirmed'; lastResult?: OperateRunStatus;
      activeRun?: { id: string; label: string };
      launch?: LaunchStatus; canReadLaunchReceipt: boolean;
      preparingLaunch?: boolean; preparingSchedule?: boolean;
      canLaunch: boolean; canSchedule: boolean; canSetSchedule?: boolean; canReadScheduleReceipt: boolean; canRevoke: boolean;
      scheduleRecovery?: DailyTiming & { requestId: string; action: 'resend' | 'replace' };
      canReadRevocationReceipt: boolean; revocationRetryId?: string;
      lifecycle?: LifecycleStatus; lifecycleActions: readonly LifecycleOperation[];
      canReadLifecycleReceipt: boolean; canResendLifecycle: boolean }
  | { kind: 'receipt'; control: ControlStatus; canReadControl: boolean }
  | RunContext & { kind: 'run'; control?: ControlStatus; canReadControl: boolean; runId: string; status: OperateRunStatus; reportSummary?: string; canStop: boolean; canReadDetail: boolean }
  | RunContext & { kind: 'request'; control?: ControlStatus; canReadControl: boolean; runId: string; requestId: string; reason: 'question' | 'approval'; threadId: string; title: string | null;
      canRespond: boolean; canApprove: boolean; canReadDetail: boolean }
);

export function matchesServerSnapshot(binding: Binding, { origin, space_id, rights }: Pick<OperateServerRead['snapshot'], 'origin' | 'space_id' | 'rights'>) {
  return binding.origin === origin && binding.account_id === rights.account_id
    && binding.instance_id === rights.instance_id && binding.space_id === space_id
    && binding.session_id === rights.session_id && binding.device_id === rights.device_id
    && binding.generation === rights.generation;
}

export function latestServerReads(inbox: OperateServerInbox) {
  // A read replaces the entire scoped snapshot. Filter only after replacement
  // so a removed item cannot reappear in search results or after revocation.
  const latest = new Map<Binding, OperateServerRead>();
  for (const read of inbox.reads) {
    const { observedAtMs } = read.snapshot;
    const current = inbox.current.find(binding => matchesServerSnapshot(binding, read.snapshot));
    if (!current || !Number.isFinite(observedAtMs)) continue;
    const prior = latest.get(current);
    if (!prior || observedAtMs > prior.snapshot.observedAtMs
      || (observedAtMs === prior.snapshot.observedAtMs && prior.snapshot.rights.state !== 'revoked')) {
      latest.set(current, read);
    }
  }
  return latest;
}

export type ServerTitle = (binding: Binding, deploymentId: string) => string | undefined;

export function selectOperateServerRows(
  inbox: OperateServerInbox, filter: OperateInboxFilter, now: number, title?: ServerTitle,
): OperateServerRow[] {
  // Local plan and execution filters cannot address an instance resource.
  if (filter.systemId || filter.runKey) return [];
  const rows = new Map<string, OperateServerRow>();
  const query = searchKey(filter.query?.trim() ?? '');
  for (const [current, { online, refreshing, controls, relayCanRevoke, relayCanReadRevocation, instanceCanSchedule, lifecycleAvailable, instanceCanLaunch, canReadLaunchReceipt, canReadDetail = false, snapshot }] of latestServerReads(inbox)) {
    const { origin, rights, observedAtMs, serverLabel } = snapshot;
    if (rights.state !== 'granted') continue;
    const key = (...parts: string[]) => JSON.stringify([origin, rights.account_id, rights.instance_id, current.space_id, ...parts]);
    const base = { binding: current, serverLabel, observedAtMs, offline: !online, ...(refreshing && { refreshing }) };
    const has = (permission: string) => rights.permissions.includes(permission);
    const add = (row: OperateServerRow) => {
      const detail = row.kind === 'request' ? row.title : row.kind === 'run' ? row.reportSummary : '';
      const local = row.kind !== 'receipt' && row.deploymentId && title?.(current, row.deploymentId);
      if (!query || searchKey([serverLabel, local, row.label, detail].join(' ')).includes(query)) {
        rows.set(row.key, local ? { ...row, label: local } : row);
      }
    };
    const permitted = (operation: string) => {
      const { permission } = operationPolicy({ operation });
      return !!permission && has(permission);
    };
    if (has('deployments.read')) for (const item of snapshot.deployments) {
      const mandate = mandateStatus(item, current, Math.max(now, observedAtMs));
      const ready = mandate === 'allowed' && item.state === 'active';
      const launch = has('runs.launch') && canReadLaunchReceipt ? item.launch : undefined;
      const launchable = ready && !!instanceCanLaunch && !item.activeRunId && !item.launch?.unresolved && has('runs.launch');
      const manages = !!instanceCanSchedule && has('schedules.manage');
      const schedulable = ready && manages && !item.schedule;
      // A replacement may still show the old schedule while its receipt is pending.
      const canReadScheduleReceipt = online && ready && manages && !!item.schedulePending;
      const missing = canReadScheduleReceipt && schedulable && item.missingSchedule;
      const canReadRevocationReceipt = mandate === 'pending' && item.localRevocation === 'pending'
        && !!relayCanReadRevocation && has('mandates.revoke');
      const lifecycle = item.lifecycle && permitted(item.lifecycle.operation) ? item.lifecycle : undefined;
      const settled = lifecycleSettled(item);
      // The inventory reports the next unprocessed time, even while a schedule
      // is suspended. A stale snapshot or an unresolved change cannot promise a run.
      const held = item.state === 'suspended' || mandate === 'expired' || mandate === 'revoked';
      const upcoming = ready && (online || refreshing) && settled && !item.schedulePending
        && item.schedule && item.schedule.nextAtMs > Math.max(now, observedAtMs);
      // Suspending or clearing only removes departures, so an expired mandate does not prevent them.
      const possible = {
        'deployment.suspend': item.state === 'active' && (mandate === 'allowed' || mandate === 'expired'),
        'deployment.resume': item.state === 'suspended' && mandate === 'allowed',
        'schedule.clear': !!item.schedule && !item.schedulePending && (mandate === 'allowed' || mandate === 'expired'),
      };
      add({ ...base, kind: 'deployment', key: key('deployment', item.deployment_id), label: item.label,
        deploymentId: item.deployment_id, mandateId: item.mandate_id, mandateRevision: item.mandateRead.mandate.revision,
        revision: item.revision,
        launchContext: has('runs.launch') || has('schedules.manage') ? item.launchContext : undefined,
        version: item.version, state: item.state, mandate,
        schedule: item.schedule, departure: item.schedule && (held ? 'held' : upcoming ? 'next' : 'unconfirmed'),
        activeRun: has('runs.read') && item.activeRunId
          ? { id: item.activeRunId, label: snapshot.runs.find(run => run.id === item.activeRunId)?.label || item.activeRunId }
          : undefined,
        departureHistory: has('runs.read') ? item.departureHistory : undefined,
        lastResult: has('runs.read') ? item.lastResult : undefined,
        launch: launch && { ...launch, runId: has('runs.read') ? launch.runId : undefined },
        canReadLaunchReceipt: online && !!launch?.unresolved && launch.state !== 'sending',
        ...(refreshing && settled && launchable && { preparingLaunch: true }),
        ...(refreshing && settled && schedulable && !item.schedulePending && { preparingSchedule: true }),
        canLaunch: online && settled && launchable,
        canSchedule: online && settled && schedulable && !item.schedulePending,
        canSetSchedule: online && settled && ready && manages && !item.schedulePending && !!item.scheduleGuarded
          && (!item.schedule || !!item.schedule.scheduleId),
        canReadScheduleReceipt,
        scheduleRecovery: settled && missing ? {
          requestId: missing.requestId, firstAtMs: missing.firstAtMs, timeZone: missing.timeZone,
          action: missing.sameGrantAndRevision && missing.firstAtMs > Math.max(now, observedAtMs) ? 'resend' : 'replace',
        } : undefined,
        lifecycle,
        lifecycleActions: online && settled
          ? (lifecycleAvailable ?? []).filter(operation => permitted(operation) && possible[operation]) : [],
        canReadLifecycleReceipt: online && !!lifecycle && ['uncertain', 'pending', 'unknown'].includes(lifecycle.state),
        canResendLifecycle: online && lifecycle?.state === 'missing' && !!lifecycleAvailable?.includes(lifecycle.operation),
        canReadRevocationReceipt,
        revocationRetryId: canReadRevocationReceipt && relayCanRevoke && !item.revocation ? item.revocationRetryId : undefined,
        canRevoke: (relayCanRevoke ?? online) && (mandate === 'allowed' || mandate === 'expired') && has('mandates.revoke') });
    }
    if (!has('runs.read')) continue;
    const fresh = online && freshControls(observedAtMs, now);
    const statuses = new Map(controls?.statuses.filter(item => permitted(item.operation)).map(item =>
      [key(item.operation, item.run_id, item.request_id ?? ''), item]));
    const remaining = new Set(statuses.values());
    function controlFor(operation: ControlStatus['operation'], runId: string, requestId = '') {
      const control = statuses.get(key(operation, runId, requestId));
      if (control) remaining.delete(control);
      const canReadControl = fresh && !!control && unresolved(control.state);
      const available = fresh && !!controls?.available.includes(operation) && permitted(operation)
        && (!control || ['unsupported', 'refused', 'missing'].includes(control.state));
      return { status: { control, canReadControl }, available };
    }
    for (const run of snapshot.runs) {
      const context = {
        ...(run.startedAtMs !== undefined && { startedAtMs: run.startedAtMs, version: run.version }),
        ...(has('deployments.read') && run.deploymentId && { deploymentId: run.deploymentId }),
      };
      const terminal = isFinishedOperateRun(run.status);
      const live = !terminal && run.status !== 'stopping';
      const stop = controlFor('run.stop', run.id);
      add({ ...base, ...context, kind: 'run', key: key('run', run.id), runId: run.id, label: run.label, status: run.status,
        reportSummary: run.reportSummary, ...stop.status, canStop: live && stop.available, canReadDetail });
      if (terminal) continue;
      for (const request of run.requests) {
        const response = controlFor(request.kind === 'question' ? 'question.answer' : 'approval.resolve', run.id, request.id);
        const available = live && response.available && stop.status.control?.state !== 'applied';
        add({ ...base, ...context, kind: 'request', key: key('request', run.id, request.threadId, request.id), ...response.status,
          runId: run.id, requestId: request.id, label: run.label, reason: request.kind, title: request.title, threadId: request.threadId,
          canRespond: available && request.kind === 'question', canApprove: available && request.kind === 'approval', canReadDetail });
      }
    }
    // A resolved request can disappear from inventory before its receipt arrives.
    for (const control of remaining) {
      if (!unresolved(control.state) && control.state !== 'sending'
        && (!['applied', 'rejected', 'stale', 'missing'].includes(control.state)
          || !snapshot.runs.some(run => run.id === control.run_id))) continue;
      add({ ...base, kind: 'receipt', key: key('receipt', control.operation_id), control,
        label: [control.run_id, control.request_id].filter(Boolean).join(' · '),
        canReadControl: fresh && unresolved(control.state) });
    }
  }
  return [...rows.values()];
}
