import { CONTRACT, operationPolicy, type Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import type { MandatePort } from './operateMandates';
import type { Binding, Deployment } from './operateServerInbox';

export type SchedulePort = Omit<MandatePort, 'relay'>;
export type DailyTiming = { firstAtMs: number; timeZone: string };
export type ConfirmedSchedule = { scheduleId: string; nextAtMs: number; timeZone: string };
type Entry = {
  actor: Binding;
  request: Wire;
  state: 'unverified' | 'pending' | 'applied';
  receipt?: Wire;
};
export type ScheduleJournal = Map<string, Entry>;

// Use the workstation's calendar, including short and long days. Skip a
// nonexistent wall time instead of silently shifting the requested hour.
export function localDailyTiming(hour: number, minute: number, now = Date.now()): DailyTiming | undefined {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) return;
  const today = new Date(now);
  for (let day = 0; day <= 2; day++) {
    const first = new Date(today.getFullYear(), today.getMonth(), today.getDate() + day, hour, minute);
    if (first.getTime() > now && first.getHours() === hour && first.getMinutes() === minute) {
      return { firstAtMs: first.getTime(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
    }
  }
}

export function scheduleKey({ origin, account_id, instance_id, space_id }: Binding, deploymentId: string) {
  return JSON.stringify([origin, account_id, instance_id, space_id, deploymentId]);
}

export function validScheduleReceipt(port: SchedulePort, entry: Entry, receipt: Wire) {
  const { request, actor } = entry;
  const replay = { contract: CONTRACT, type: 'response', account_id: actor.account_id, instance_id: actor.instance_id,
    operation: request.operation, request_id: request.request_id, result: { receipt, replayed: true } };
  return port.contract.validateExchange(request, replay).valid && port.contract.inspectRetry(receipt, request, actor).valid;
}

function confirmed(entry: Entry): ConfirmedSchedule | undefined {
  if (entry.state !== 'applied') return;
  const { schedule_id, first_at_ms } = entry.receipt!.result;
  return { scheduleId: schedule_id, nextAtMs: first_at_ms, timeZone: entry.request.body.timing.time_zone };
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
    if (!available() || !canSubmit(item) || item.schedule || item.localRevocation || item.revocation
      || item.mandateRead.departures !== 'allowed' || item.mandateRead.mandate.mandate_id !== item.mandate_id) return false;
    return port.contract.inspectSchedule(message, {
      deployment: { account_id, instance_id, space_id, deployment_id: item.deployment_id,
        deployment_revision: item.revision, plan_sha256: item.plan_sha256, state: item.state },
      mandate: item.mandateRead.mandate, now: now(), lastObservedAt: Date.parse(item.mandateRead.observed_at),
    }).valid;
  }
  function status(item: Deployment) {
    const entry = journal.get(key(item));
    return entry && (confirmed(entry) ?? 'pending');
  }

  async function resolve(item: Deployment, entry: Entry, submit: boolean): Promise<ConfirmedSchedule | undefined> {
    if (busy.has(entry) || entry.state === 'applied') return;
    busy.add(entry);
    const original = entry.request;
    const id = key(item);
    const live = () => current() && journal.get(id) === entry;
    try {
      missing.delete(entry);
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
        if (submit && !response.retryable) {
          journal.delete(id);
          if (save) await save();
        }
        return;
      }
      const { receipt } = response.result;
      if (!validScheduleReceipt(port, entry, receipt)) return;
      if (receipt.state === 'rejected') journal.delete(id);
      else {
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

  async function createDaily(item: Deployment, { firstAtMs, timeZone }: DailyTiming) {
    if (journal.has(key(item)) || !timeZone) return;
    try {
      new Intl.DateTimeFormat(undefined, { timeZone });
    } catch {
      return;
    }
    const message = request('schedule.create', {
      operation_id: crypto.randomUUID(), deployment_id: item.deployment_id, expected_revision: item.revision,
      timing: { first_at_ms: firstAtMs, time_zone: timeZone, repeat: { kind: 'daily' } },
    });
    if (!eligible(item, message)) return;
    const entry: Entry = { actor: binding, request: message, state: 'unverified' };
    journal.set(key(item), entry);
    changed();
    return submit(item, entry);
  }

  async function submit(item: Deployment, entry: Entry) {
    const result = await resolve(item, entry, true);
    if (current() && canSubmit(item) && journal.get(key(item)) === entry && entry.state === 'unverified') {
      return resolve(item, entry, false);
    }
    return result;
  }

  async function resume(item: Deployment, resend = false) {
    const entry = journal.get(key(item));
    if (!entry || busy.has(entry) || entry.state === 'applied') return;
    if (resend) {
      if (!missing.has(entry) || entry.actor.session_id !== binding.session_id
        || entry.actor.device_id !== binding.device_id || entry.actor.generation !== generation
        || !eligible(item, entry.request)) return;
      entry.request = request('schedule.create', entry.request.body);
      return submit(item, entry);
    }
    return resolve(item, entry, false);
  }

  /** A later inventory without this schedule proves that it was cleared, here or on another device. */
  async function forgetCleared(item: Deployment, observedAtMs: number) {
    const entry = journal.get(key(item));
    if (!entry || busy.has(entry) || entry.state !== 'applied' || item.schedule
      || !(observedAtMs > Date.parse(entry.receipt?.recorded_at))) return;
    journal.delete(key(item));
    if (save) await save();
  }
  return { createDaily, resume, status, available, forgetCleared };
}
