import { ServerDispatch } from './macroPilot/serverTransport';
import { CONTRACT, operationPolicy, type Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { lifecycleReservations } from './launchJournalReservations';
import type { MandatePort } from './operateMandates';
import { identifier, persistOperateJournal, type RevocationStorage } from './operateRevocationJournal';
import { scheduleKey } from './operateSchedules';
import type { Binding, Deployment } from './operateServerInbox';

const operations = ['deployment.suspend', 'deployment.resume', 'schedule.clear'] as const;
export type LifecycleOperation = typeof operations[number];
const unresolved = ['uncertain', 'pending', 'unknown'] as const;
// Only commands whose effect is still unknown are kept. The inventory gives the confirmed state.
type Entry = {
  operation: LifecycleOperation; operation_id: string; deployment_id: string; expected_revision: number;
  expected_schedule_id?: string;
  state: typeof unresolved[number];
};
export type LifecycleJournal = Map<string, Entry>;
export type LifecycleStatus = {
  operation: LifecycleOperation;
  state: Entry['state'] | 'sending' | 'missing' | 'stale' | 'refused';
};

function envelope({ account_id, instance_id, generation }: Binding, operation: string, body: Wire): Wire {
  return { contract: CONTRACT, type: 'request', operation, request_id: crypto.randomUUID(),
    account_id, instance_id, rights_generation: generation, body };
}

function command(binding: Binding, { operation, operation_id, deployment_id, expected_revision, expected_schedule_id }: Entry) {
  return envelope(binding, operation, { operation_id, deployment_id, expected_revision,
    ...(expected_schedule_id !== undefined && { expected_schedule_id }) });
}

export function persistentLifecycle(storage: RevocationStorage, binding: Binding, port: MandatePort) {
  const journal: LifecycleJournal = new Map();
  const persistence = persistOperateJournal(storage, binding, 'lifecycle',
    scope => JSON.stringify({ scope, entries: [...journal.values()] }), entries => {
      for (const { operation, operation_id, deployment_id, expected_revision, expected_schedule_id, state } of entries) {
        const entry = { operation, operation_id, deployment_id, expected_revision, expected_schedule_id, state };
        const key = scheduleKey(binding, deployment_id);
        if (!operations.includes(operation) || !unresolved.includes(state) || journal.has(key) || !identifier(operation_id)
          || !port.contract.validateMessage(command(binding, entry)).valid) throw new Error('invalid_lifecycle_entry');
        journal.set(key, entry);
      }
    });
  return {
    journal,
    save: persistence.save,
    async restore() {
      await lifecycleReservations.wait(binding);
      await persistence.restore();
    },
  };
}

export function operateLifecycle(port: MandatePort, binding: Binding, current: () => boolean,
  journal: LifecycleJournal, changed: () => void, now: () => number, save?: () => Promise<void>) {
  const { account_id, instance_id, space_id } = binding;
  const key = (item: Deployment) => scheduleKey(binding, item.deployment_id);
  const busy = new Set<Entry>();
  // The server had no receipt when this connection asked. The command may still arrive.
  const missing = new WeakSet<Entry>();
  const refusals = new Map<string, LifecycleStatus>();
  function allowed(message: Wire) {
    const { permission, capability } = operationPolicy(message);
    return current() && port.usage === 'personal' && port.isCurrent(binding) && !!permission
      && port.permissions.includes(permission) && !!capability && port.capabilities.includes(capability);
  }
  const readable = (operation: LifecycleOperation) => allowed({ operation: 'operation.read', body: { operation } });
  const available = () => operations.filter(operation => allowed({ operation }) && readable(operation));

  function status(item: Deployment): LifecycleStatus | undefined {
    const entry = journal.get(key(item));
    const found: LifecycleStatus | undefined = entry ? { operation: entry.operation,
      state: busy.has(entry) ? 'sending' : missing.has(entry) ? 'missing' : entry.state } : refusals.get(key(item));
    return found && readable(found.operation) ? found : undefined;
  }

  function eligible(item: Deployment, message: Wire) {
    const { mandate, observed_at } = item.mandateRead;
    return allowed(message) && !item.localRevocation && !item.revocation && mandate.mandate_id === item.mandate_id
      && (message.operation !== 'deployment.resume' || item.mandateRead.departures === 'allowed')
      && port.contract.inspectLifecycle(message, {
        deployment: { account_id, instance_id, space_id, deployment_id: item.deployment_id,
          deployment_revision: item.revision, plan_sha256: item.plan_sha256, state: item.state },
        mandate, scheduled: !!item.schedule, scheduleId: item.schedule?.scheduleId, now: now(), lastObservedAt: Date.parse(observed_at),
      }).valid;
  }

  async function forget(id: string, entry: Entry) {
    if (journal.get(id) !== entry) return;
    journal.delete(id);
    await save?.();
  }

  async function exchange(id: string, entry: Entry, message: Wire, live: () => boolean, dispatch?: ServerDispatch) {
    const read = message.operation === 'operation.read';
    let response: Wire;
    try {
      response = await (dispatch ? dispatch.delegate(() => port.sealed(message, dispatch)) : port.sealed(message));
    } catch {
      return; // The outcome stays unknown.
    }
    if (!live() || !allowed(message) || !port.contract.validateExchange(message, response).valid) return;
    if (response.type === 'error') {
      if (read) {
        if (response.code === 'not_found') missing.add(entry);
      } else if (dispatch && !response.retryable && response.code !== 'operation_conflict') {
        // Only a first attempt can be cleared by a refusal without a receipt.
        // A refused resend says nothing about a delayed original delivery.
        refusals.set(id, { operation: entry.operation, state: response.code === 'stale_revision' ? 'stale' : 'refused' });
        await forget(id, entry);
      }
      return;
    }
    const { receipt } = response.result;
    const original = command(binding, entry);
    // operation.read only names the operation. Bind its receipt to this deployment and revision. A command
    // sent again from another session keeps its identifier, so either session may be its author.
    if (!port.contract.validateExchange(original, { ...response, operation: original.operation,
      request_id: original.request_id, result: { receipt, replayed: true } }).valid) return;
    if (receipt.state === 'applied') {
      await forget(id, entry);
      return true;
    }
    if (receipt.state === 'rejected') {
      refusals.set(id, { operation: entry.operation, state: 'refused' });
      await forget(id, entry);
      return;
    }
    entry.state = receipt.state;
    await save?.();
  }

  /** True once the server confirmed the effect. */
  async function resolve(id: string, entry: Entry, live: () => boolean, submit?: () => boolean): Promise<boolean> {
    if (busy.has(entry)) return false;
    busy.add(entry);
    const fresh = submit && !missing.has(entry);
    missing.delete(entry);
    changed();
    try {
      if (submit) {
        const message = command(binding, entry);
        const eligible = () => journal.get(id) === entry && live() && submit() && port.contract.validateMessage(message).valid;
        const finish = fresh ? lifecycleReservations.begin(binding, entry) : undefined;
        const dispatch = finish && new ServerDispatch(finish, eligible);
        try {
          await save?.();
          if (!eligible()) {
            if (fresh) await forget(id, entry);
            return false;
          }
          if (await exchange(id, entry, message, live, dispatch)) return true;
          // Only a first attempt can prove that no earlier delivery is pending.
          if (dispatch?.unsent) {
            await forget(id, entry);
            return false;
          }
        } finally {
          finish?.();
        }
      }
      if (!live() || journal.get(id) !== entry || !readable(entry.operation)) return false;
      const { operation, operation_id } = entry;
      return !!await exchange(id, entry, envelope(binding, 'operation.read', { operation, operation_id }), live);
    } catch {
      return false;
    } finally {
      busy.delete(entry);
      if (current()) changed();
    }
  }

  async function change(item: Deployment, operation: LifecycleOperation, live: () => boolean, canSend: () => boolean) {
    const id = key(item);
    const entry: Entry = { operation, operation_id: crypto.randomUUID(), deployment_id: item.deployment_id,
      expected_revision: item.revision, state: 'uncertain',
      ...(operation === 'schedule.clear' && item.scheduleGuarded && item.schedule?.scheduleId
        && { expected_schedule_id: item.schedule.scheduleId }) };
    const submit = () => available().includes(operation) && canSend() && eligible(item, command(binding, entry));
    if (journal.has(id) || !live() || !submit()) return false;
    refusals.delete(id);
    journal.set(id, entry);
    return resolve(id, entry, live, submit);
  }

  /** Read the receipt, or send the same operation again: the server applies it at most once. */
  async function resume(item: Deployment, live: () => boolean, resend = false) {
    const entry = journal.get(key(item));
    if (!entry || !live() || !readable(entry.operation) || (resend && !missing.has(entry))) return false;
    return resolve(key(item), entry, live, resend ? () => available().includes(entry.operation) : undefined);
  }

  /** Read every pending receipt. Never sends a command. */
  async function reconcile(live: () => boolean) {
    for (const [id, entry] of [...journal]) {
      if (!live()) return;
      if (id === scheduleKey(binding, entry.deployment_id) && readable(entry.operation)) await resolve(id, entry, live);
    }
  }
  return { available, status, change, resume, reconcile, pending: (item: Deployment) => journal.has(key(item)) };
}
