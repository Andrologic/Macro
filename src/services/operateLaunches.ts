import { CONTRACT, operationPolicy, type Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import type { MandatePort } from './operateMandates';
import { scheduleKey } from './operateSchedules';
import type { Binding, Deployment } from './operateServerInbox';
import { launchReservations } from './launchJournalReservations';
import { ServerDispatch } from './macroPilot/serverTransport';

type Attempt = { request: Wire; response: Wire | null };
type Entry = { actor: Binding; attempts: Attempt[] };
export type LaunchJournal = Map<string, Entry>;
export type LaunchStatus = {
  operationId: string;
  state: 'sending' | 'uncertain' | 'pending' | 'unknown' | 'applied' | 'rejected' | 'busy' | 'refused';
  runId?: string;
  unresolved: boolean;
};

export function validLaunchAnswer(port: MandatePort, entry: Entry, { request, response }: Attempt) {
  if (!response || !port.contract.validateExchange(request, response).valid) return false;
  if (response.type === 'error') return true;
  const original = entry.attempts[0].request;
  const { receipt } = response.result;
  // A read alone does not bind the result to the original deployment and revision.
  return port.contract.inspectRetry(receipt, original, entry.actor).valid
    && port.contract.validateExchange(original, { ...response, operation: original.operation,
      request_id: original.request_id, result: { receipt, replayed: true } }).valid;
}

export function operateLaunches(port: MandatePort, binding: Binding, current: () => boolean,
  journal: LaunchJournal, changed: () => void, now: () => number, save?: () => Promise<void>) {
  const { account_id, instance_id, space_id, generation } = binding;
  const key = (item: Deployment) => scheduleKey(binding, item.deployment_id);
  const busy = new Set<Entry>();
  const request = (operation: string, body: Wire): Wire => ({
    contract: CONTRACT, type: 'request', operation, request_id: crypto.randomUUID(),
    account_id, instance_id, rights_generation: generation, body,
  });
  function allowed(message: Wire) {
    const { permission, capability } = operationPolicy(message);
    return current() && port.usage === 'personal' && port.permissions.includes('deployments.read')
      && !!permission && port.permissions.includes(permission) && !!capability && port.capabilities.includes(capability);
  }
  const readable = () => allowed({ operation: 'operation.read', body: { operation: 'run.launch' } });
  const available = () => readable() && allowed({ operation: 'run.launch' });

  function status(item: Deployment): LaunchStatus | undefined {
    const entry = journal.get(key(item));
    if (!entry) return;
    const { attempts } = entry;
    const operationId = attempts[0].request.body.operation_id;
    if (busy.has(entry)) return { operationId, state: 'sending', unresolved: true };
    const unresolved = !port.contract.inspectRelaunch(attempts).valid;
    const receipt = attempts.slice().reverse().find(a => a.response?.result?.receipt)?.response?.result.receipt;
    if (receipt) return { operationId, state: receipt.state, runId: receipt.result?.run_id, unresolved };
    const error = attempts[0].response;
    if (unresolved) return { operationId, state: 'uncertain', unresolved };
    return { operationId, state: error?.code === 'deployment_busy' ? 'busy' : 'refused',
      runId: error?.active_run_id, unresolved };
  }

  async function exchange(entry: Entry, attempt: Attempt, live: () => boolean, dispatch?: ServerDispatch) {
    try {
      const send = () => port.sealed(attempt.request, dispatch);
      const response = await (dispatch ? dispatch.delegate(send) : send());
      if (!live() || !allowed(attempt.request) || !validLaunchAnswer(port, entry, { ...attempt, response })) return;
      attempt.response = response;
    } catch {
      // A missing or invalid answer leaves this attempt unresolved.
      return;
    }
    if (save) await save();
  }

  async function resolve(item: Deployment, entry: Entry, live: () => boolean, submit?: () => boolean) {
    if (busy.has(entry)) return false;
    busy.add(entry);
    const original = entry.attempts[0];
    try {
      if (submit) {
        const finish = launchReservations.begin(binding, entry);
        const dispatch = new ServerDispatch(finish, () => journal.get(key(item)) === entry && live() && submit());
        try {
          changed();
          if (save) await save();
          if (dispatch.eligible()) await exchange(entry, original, live, dispatch);
          if (dispatch.unsent) {
            if (journal.get(key(item)) === entry) {
              journal.delete(key(item));
              if (save) await save();
            }
            return false;
          }
        } finally {
          finish();
        }
      }
      const lost = !original.response?.result && !port.contract.inspectRelaunch(entry.attempts).valid;
      if (live() && readable() && (!submit || lost)) {
        const lookup = request('operation.read', { operation: 'run.launch', operation_id: original.request.body.operation_id });
        if (!port.contract.validateMessage(lookup).valid) return false;
        const attempt = { request: lookup, response: null };
        entry.attempts.push(attempt);
        if (save) await save();
        if (live() && readable()) await exchange(entry, attempt, live);
      }
    } catch {
      return false;
    } finally {
      busy.delete(entry);
      if (current()) changed();
    }
    return live() && status(item)?.state === 'applied';
  }

  async function launch(item: Deployment, live: () => boolean, canSend: () => boolean) {
    if (!available() || !live() || !canSend() || status(item)?.unresolved) return false;
    const message = request('run.launch', {
      operation_id: crypto.randomUUID(), deployment_id: item.deployment_id, expected_revision: item.revision,
    });
    const eligible = () => available() && canSend() && !item.localRevocation && !item.revocation
      && item.mandateRead.departures === 'allowed' && item.mandateRead.mandate.mandate_id === item.mandate_id
      && port.contract.inspectLaunch(message, {
        deployment: { account_id, instance_id, space_id, deployment_id: item.deployment_id,
          deployment_revision: item.revision, plan_sha256: item.plan_sha256, state: item.state },
        mandate: item.mandateRead.mandate, occupied: !!item.activeRunId,
        now: now(), lastObservedAt: Date.parse(item.mandateRead.observed_at),
      }).valid;
    if (!eligible()) return false;
    const entry: Entry = { actor: binding, attempts: [{ request: message, response: null }] };
    journal.set(key(item), entry);
    return resolve(item, entry, live, eligible);
  }

  async function resume(item: Deployment, live: () => boolean) {
    const entry = journal.get(key(item));
    if (!entry || !readable() || !status(item)?.unresolved) return false;
    return resolve(item, entry, live);
  }
  return { launch, resume, status, available, readable };
}
