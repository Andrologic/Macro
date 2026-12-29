import { CONTRACT, operationPolicy, type Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import type { MandatePort } from './operateMandates';
import type { Binding, Deployment } from './operateServerInbox';
import { sameServerBinding } from './operateServerSelection';

export type SchedulePort = Omit<MandatePort, 'relay'>;
export type DailyTiming = { firstAtMs: number; timeZone: string };
export type TaskRepeat = { kind: 'daily' | 'once' } | { kind: 'weekly'; weekdays: number[] };
export type ScheduleRepeat = TaskRepeat | { kind: 'hourly'; hours: number } | { kind: 'monthly' };
export type TaskTiming = DailyTiming & { repeat: TaskRepeat };
export type MissingSchedule = DailyTiming & { requestId: string; sameGrantAndRevision: boolean };
export type ConfirmedSchedule = { scheduleId: string; nextAtMs: number; timeZone: string; repeat?: TaskRepeat };
export type ScheduleAttempt = { actor: Binding; request: Wire };
type Entry = ScheduleAttempt & {
  previous?: ScheduleAttempt[];
  state: 'unverified' | 'pending' | 'unknown' | 'applied';
  receipt?: Wire;
};
export type ScheduleJournal = Map<string, Entry>;

// Use the workstation's calendar, including short and long days. Skip a
// nonexistent wall time instead of silently shifting the requested hour.
export function localDailyTiming(hour: number, minute: number, now = Date.now(), weekdays?: number[]): DailyTiming | undefined {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) return;
  const today = new Date(now);
  // Up to two weeks if the only chosen weekday falls in the spring gap.
  for (let day = 0; day <= (weekdays ? 14 : 2); day++) {
    const first = new Date(today.getFullYear(), today.getMonth(), today.getDate() + day, hour, minute);
    if (weekdays && !weekdays.includes((first.getDay() + 6) % 7)) continue;
    if (first.getTime() > now && first.getHours() === hour && first.getMinutes() === minute) {
      return { firstAtMs: first.getTime(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
    }
  }
}

export function scheduleKey({ origin, account_id, instance_id, space_id }: Binding, deploymentId: string) {
  return JSON.stringify([origin, account_id, instance_id, space_id, deploymentId]);
}

export function validScheduleReceipt(port: SchedulePort, entry: ScheduleAttempt, receipt: Wire) {
  const { request, actor } = entry;
  const replay = { contract: CONTRACT, type: 'response', account_id: actor.account_id, instance_id: actor.instance_id,
    operation: request.operation, request_id: request.request_id, result: { receipt, replayed: true } };
  return port.contract.validateExchange(request, replay).valid && port.contract.inspectRetry(receipt, request, actor).valid;
}

function confirmed(entry: Entry): ConfirmedSchedule | undefined {
  if (entry.state !== 'applied') return;
  const { schedule_id, first_at_ms } = entry.receipt!.result;
  const { timing, expected_schedule_id } = entry.request.body;
  return { scheduleId: schedule_id, nextAtMs: first_at_ms, timeZone: timing.time_zone,
    ...(expected_schedule_id !== undefined && { repeat: timing.repeat }) };
}

export function operateSchedules(port: SchedulePort, binding: Binding, current: () => boolean,
  journal: ScheduleJournal, changed: () => void, now = Date.now, save?: () => Promise<void>,
  canSubmit: (item: Deployment) => boolean = () => true) {
  const { account_id, instance_id, space_id, generation } = binding;
  const key = (item: Deployment) => scheduleKey(binding, item.deployment_id);
  const busy = new Set<Entry>();
  // A not_found on a previous connection cannot authorize a new submission.
  const missing = new WeakSet<Entry>();
  const request = (operation: string, body: Wire) => ({
    contract: CONTRACT, type: 'request', operation, request_id: crypto.randomUUID(),
    account_id, instance_id, rights_generation: generation, body,
  });
  function allowed(message: Wire) {
    const { permission, capability } = operationPolicy(message);
    return current() && port.isCurrent(binding) && port.usage === 'personal'
      && !!permission && port.permissions.includes(permission) && !!capability && port.capabilities.includes(capability);
  }
  const lookup = { operation: 'operation.read', body: { operation: 'schedule.create' } };
  const available = () => allowed({ operation: 'schedule.create' }) && allowed(lookup);
  function eligible(item: Deployment, message: Wire) {
    const guarded = 'expected_schedule_id' in message.body;
    if (guarded ? !item.scheduleGuarded || (item.schedule && !item.schedule.scheduleId) : item.schedule) return false;
    if (!available() || !canSubmit(item) || item.localRevocation || item.revocation
      || item.mandateRead.departures !== 'allowed' || item.mandateRead.mandate.mandate_id !== item.mandate_id) return false;
    return port.contract.inspectSchedule(message, {
      deployment: { account_id, instance_id, space_id, deployment_id: item.deployment_id,
        deployment_revision: item.revision, plan_sha256: item.plan_sha256, state: item.state },
      scheduleId: item.schedule?.scheduleId ?? null,
      mandate: item.mandateRead.mandate, now: now(), lastObservedAt: Date.parse(item.mandateRead.observed_at),
    }).valid;
  }
  function status(item: Deployment) {
    const entry = journal.get(key(item));
    return entry && (confirmed(entry) ?? 'pending');
  }
  function missingSchedule(item: Deployment): MissingSchedule | undefined {
    const entry = journal.get(key(item));
    if (!entry || !missing.has(entry) || busy.has(entry)) return;
    const { request_id, body } = entry.request;
    // The existing recovery form displays a daily creation only. Never
    // relabel a replacement or one-shot as a daily request.
    if ('expected_schedule_id' in body) return;
    return { requestId: request_id, firstAtMs: body.timing.first_at_ms, timeZone: body.timing.time_zone,
      sameGrantAndRevision: sameServerBinding(entry.actor, binding) && body.expected_revision === item.revision };
  }

  async function resolve(item: Deployment, entry: Entry, action: 'create' | 'retry' | 'receipt'): Promise<ConfirmedSchedule | undefined> {
    if (busy.has(entry) || entry.state === 'applied') return;
    busy.add(entry);
    const submit = action !== 'receipt';
    const original = entry.request;
    const id = key(item);
    const live = () => current() && journal.get(id) === entry;
    try {
      if (missing.delete(entry)) changed();
      if (submit && save) await save();
      const message = submit ? original : request('operation.read', {
        operation: original.operation, operation_id: original.body.operation_id,
      });
      if (!live() || !allowed(message) || (submit && !eligible(item, message))
        || !port.contract.validateMessage(message).valid) return;
      const response = await port.sealed(message);
      if (!live() || !allowed(message) || !port.contract.validateExchange(message, response).valid) return;
      if (response.type === 'error') {
        if (!submit && response.code === 'not_found' && entry.state === 'unverified') missing.add(entry);
        // A refusal of a retry says nothing about an earlier, delayed submission.
        if (action === 'create' && !response.retryable && response.code !== 'operation_conflict') {
          journal.delete(id);
          if (save) await save();
        }
        return;
      }
      const { receipt } = response.result;
      // Only a lookup can resolve an earlier attempt that won the race.
      const match = validScheduleReceipt(port, entry, receipt) ? entry
        : !submit && entry.previous?.find(attempt => validScheduleReceipt(port, attempt, receipt));
      if (!match) return;
      if (receipt.state === 'rejected') journal.delete(id);
      else {
        entry.actor = match.actor;
        entry.request = match.request;
        delete entry.previous;
        entry.state = receipt.state;
        entry.receipt = receipt;
      }
      if (save) await save();
      if (live()) return confirmed(entry);
    } catch {
      return;
    } finally {
      busy.delete(entry);
      if (current()) changed();
    }
  }

  async function create(item: Deployment, timing: DailyTiming | TaskTiming, replaceRequestId?: string) {
    const { firstAtMs, timeZone } = timing;
    const guarded = 'repeat' in timing;
    const existing = journal.get(key(item));
    // A confirmed schedule is the baseline for a new guarded operation.
    // An unresolved operation keeps its identity until its receipt arrives.
    const prior = guarded && existing?.state === 'applied' ? undefined : existing;
    if (!timeZone || prior?.request.request_id !== replaceRequestId) return;
    if (prior) {
      const absent = missingSchedule(item);
      if (!absent || (absent.sameGrantAndRevision && absent.firstAtMs > now())) return;
    }
    try {
      new Intl.DateTimeFormat(undefined, { timeZone });
    } catch {
      return;
    }
    const message = request('schedule.create', {
      // not_found is a point-in-time answer. Keep the unique key even with new
      // consent: a delayed original and a replacement must never both take effect.
      operation_id: prior?.request.body.operation_id ?? crypto.randomUUID(),
      deployment_id: item.deployment_id, expected_revision: item.revision,
      ...(guarded && { expected_schedule_id: item.schedule?.scheduleId ?? null }),
      timing: { first_at_ms: firstAtMs, time_zone: timeZone, repeat: guarded ? timing.repeat : { kind: 'daily' } },
    });
    if (!eligible(item, message)) return;
    const entry: Entry = { actor: binding, request: message, state: 'unverified' };
    if (prior) entry.previous = [...(prior.previous ?? []), { actor: prior.actor, request: prior.request }];
    journal.set(key(item), entry);
    changed();
    return submit(item, entry, prior ? 'retry' : 'create');
  }

  async function submit(item: Deployment, entry: Entry, action: 'create' | 'retry') {
    const result = await resolve(item, entry, action);
    if (current() && canSubmit(item) && journal.get(key(item)) === entry && entry.state === 'unverified') {
      return resolve(item, entry, 'receipt');
    }
    return result;
  }

  async function resume(item: Deployment, resend = false) {
    const entry = journal.get(key(item));
    if (!entry || busy.has(entry) || entry.state === 'applied') return;
    if (resend) {
      if (!missingSchedule(item)?.sameGrantAndRevision || !eligible(item, entry.request)) return;
      entry.request = request('schedule.create', entry.request.body);
      return submit(item, entry, 'retry');
    }
    return resolve(item, entry, 'receipt');
  }

  /** A later inventory without this schedule proves that it was cleared, here or on another device. */
  async function forgetCleared(item: Deployment, observedAtMs: number) {
    const entry = journal.get(key(item));
    if (!entry || busy.has(entry) || entry.state !== 'applied' || item.schedule
      || !(observedAtMs > Date.parse(entry.receipt?.recorded_at))) return;
    journal.delete(key(item));
    if (save) await save();
  }
  return {
    createDaily: (item: Deployment, timing: DailyTiming, id?: string) => create(item, timing, id),
    setSchedule: (item: Deployment, timing: TaskTiming) => create(item, timing),
    resume, status, missingSchedule, available, forgetCleared,
  };
}
