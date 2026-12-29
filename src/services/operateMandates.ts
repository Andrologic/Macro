import { CONTRACT, operationPolicy, type MacroServerContract, type Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import type { Binding, Deployment } from './operateServerInbox';
import type { ServerDispatch } from './macroPilot/serverTransport';

// The authenticated adapter owns sealing, live grants and capability freshness.
export interface MandatePort {
  usage?: 'personal' | 'invited';
  contract: MacroServerContract;
  isCurrent(binding: Binding): boolean;
  permissions: readonly string[];
  capabilities: readonly string[];
  sealed(request: Wire, dispatch?: ServerDispatch): Promise<Wire>;
  relay(request: Wire): Promise<Wire>;
}

export class DeploymentChanged extends Error {}

type Entry = {
  request: Wire;
  actor: Binding;
  state: 'unverified' | 'pending' | 'applied';
};
export type RevocationJournal = Map<string, Entry>;
export function journalKey({ origin, account_id, instance_id, space_id }: Binding,
  item: Pick<Deployment, 'deployment_id' | 'mandate_id'>) {
  return JSON.stringify([origin, account_id, instance_id, space_id, item.deployment_id, item.mandate_id]);
}

export function localRevocation(journal: RevocationJournal, binding: Binding, item: Deployment): Deployment['localRevocation'] {
  const entry = journal.get(journalKey(binding, item));
  if (entry) return entry.state === 'applied' ? 'applied' : 'pending';
}

export function operateMandates(port: MandatePort, binding: Binding, current: () => boolean,
  journal: RevocationJournal, changed: () => void, save?: () => Promise<void>) {
  const { account_id, instance_id, generation, origin, space_id } = binding;
  const key = (item: Deployment) => journalKey(binding, item);
  const busy = new Set<Entry>();
  const missing = new WeakSet<Entry>();
  const request = (operation: string, body: Wire) => ({
    contract: CONTRACT, type: 'request', operation, request_id: crypto.randomUUID(),
    account_id, instance_id, rights_generation: generation, body,
  });
  function allowed(message: Wire) {
    const { permission, capability } = operationPolicy(message);
    return current() && !!permission && port.permissions.includes(permission)
      && !!capability && port.capabilities.includes(capability);
  }
  async function send(message: Wire) {
    if (!allowed(message) || !port.contract.validateMessage(message).valid) throw new Error('unavailable');
    const response = operationPolicy(message).plane === 'instance'
      ? await port.sealed(message) : await port.relay(message);
    if (!allowed(message) || !port.contract.validateExchange(message, response).valid) throw new Error('invalid_response');
    return response;
  }

  async function read(item: Omit<Deployment, 'mandateRead'>): Promise<Deployment> {
    const response = await send(request('mandate.read', { deployment_id: item.deployment_id }));
    if (response.type !== 'response') throw new Error('unavailable');
    const { mandate } = response.result;
    if (mandate.space_id !== space_id) throw new Error('mandate_scope');
    if (mandate.mandate_id !== item.mandate_id
      || mandate.deployment_revision !== item.revision || mandate.plan_sha256 !== item.plan_sha256) {
      throw new DeploymentChanged('mandate_scope');
    }
    return { ...item, mandateRead: response.result };
  }

  function canReadReceipt() {
    return allowed({ operation: 'operation.read', body: { operation: 'mandate.revoke' } });
  }

  function canRevoke() {
    return allowed({ operation: 'mandate.revoke' }) && canReadReceipt();
  }

  function retryId(item: Deployment): string | undefined {
    const entry = journal.get(key(item));
    // The journal key scopes the account and target. Connect checks the current
    // grant separately from the session and device that own the operation.
    if (entry && missing.has(entry) && !busy.has(entry) && !item.revocation && canRevoke()
      && entry.actor.session_id === binding.session_id && entry.actor.device_id === binding.device_id
      && generation >= entry.actor.generation
      && entry.request.body.mandate_revision === item.mandateRead.mandate.revision) return entry.request.request_id;
  }

  async function resolve(id: string, entry: Entry, action: 'revoke' | 'resend' | 'receipt'): Promise<boolean> {
    if (busy.has(entry) || entry.state === 'applied') return false;
    busy.add(entry);
    const submit = action !== 'receipt';
    const original = entry.request;
    try {
      if (missing.delete(entry)) changed();
      // Fence both the initial send and an explicit retry before contacting Connect.
      if (submit) {
        if (save) await save();
        if (!canRevoke() || journal.get(id) !== entry) return false;
      }
      const response = await send(submit ? original : request('operation.read', {
        operation: original.operation, operation_id: original.body.operation_id,
      }));
      if (!current() || journal.get(id) !== entry) return false;
      if (response.type === 'error') {
        if (!submit && response.code === 'not_found' && entry.state === 'unverified') missing.add(entry);
        if (action === 'revoke' && !response.retryable && response.code !== 'operation_conflict') {
          journal.delete(id);
          if (save) await save();
        }
        return false;
      }
      const { receipt } = response.result;
      // A lookup only correlates the operation ID. Also verify the original actor,
      // digest and applied target, even after reconnecting with a different grant.
      const replay = { contract: CONTRACT, type: 'response', account_id, instance_id,
        operation: original.operation, request_id: original.request_id, result: { receipt, replayed: true } };
      if (!port.contract.validateExchange(original, replay).valid
        || !port.contract.inspectRetry(receipt, original, entry.actor).valid) return false;
      if (receipt.state === 'rejected') journal.delete(id);
      else entry.state = receipt.state === 'applied' ? 'applied' : 'pending';
      if (save) await save();
      return current() && (receipt.state === 'pending' || receipt.state === 'applied');
    } catch {
      return false;
    } finally {
      busy.delete(entry);
      if (current()) changed();
    }
  }

  async function revoke(item: Deployment) {
    const id = key(item);
    if (!canRevoke() || journal.has(id)) return false;
    const message = request('mandate.revoke', {
      operation_id: crypto.randomUUID(), deployment_id: item.deployment_id,
      mandate_id: item.mandate_id, mandate_revision: item.mandateRead.mandate.revision,
    });
    if (!port.contract.validateMessage(message).valid) return false;
    const entry: Entry = { request: message, actor: binding, state: 'unverified' };
    journal.set(id, entry);
    changed();
    return submit(id, entry, 'revoke');
  }

  async function submit(id: string, entry: Entry, action: 'revoke' | 'resend') {
    const accepted = await resolve(id, entry, action);
    if (!accepted && current() && journal.get(id) === entry && entry.state === 'unverified') {
      return resolve(id, entry, 'receipt');
    }
    return accepted;
  }

  async function resume(item: Deployment, resend = false) {
    const entry = journal.get(key(item));
    if (!entry || entry.state === 'applied' || busy.has(entry)) return false;
    if (!resend) return resolve(key(item), entry, 'receipt');
    if (!retryId(item)) return false;
    entry.actor = binding;
    entry.request = request('mandate.revoke', entry.request.body);
    return submit(key(item), entry, 'resend');
  }
  // A receipt remains readable through Connect even when the instance is down.
  async function reconcile(fresh: () => boolean) {
    for (const [id, entry] of journal) {
      if (!fresh()) return;
      const actor = entry.actor;
      if (actor.origin === origin && actor.account_id === account_id && actor.instance_id === instance_id
        && actor.space_id === space_id && entry.state !== 'applied') {
        await resolve(id, entry, 'receipt');
      }
    }
  }
  return { read, canReadReceipt, canRevoke, retryId, revoke, resume, reconcile };
}
