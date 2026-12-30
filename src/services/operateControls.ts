import { CONTRACT, LIMITS, operationPolicy, type Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import type { MandatePort } from './operateMandates';
import { identifier, persistOperateJournal, type RevocationStorage } from './operateRevocationJournal';
import type { Binding, OperateServerRow } from './operateServerInbox';

const operations = ['run.stop', 'question.answer', 'approval.resolve'] as const;
type Operation = typeof operations[number];
export type ControlRow = Extract<OperateServerRow, { kind: 'run' | 'request' }>;
export type Answer = { kind: 'text'; text: string } | { kind: 'decline' | 'accept' | 'refuse' };
const states = ['uncertain', 'pending', 'unknown', 'applied', 'rejected', 'unsupported', 'stale', 'refused'] as const;
type Entry = {
  operation: Operation; operation_id: string; run_id: string; request_id?: string; thread_id?: string;
  session_id: string; device_id: string; parameters_sha256: string; state: typeof states[number];
};
export type ControlJournal = Map<string, Entry>;
export type ControlStatus = Pick<Entry, 'operation' | 'operation_id' | 'run_id' | 'request_id'> & {
  /** `missing`: the server answered that it holds no trace of this operation. */
  state: Entry['state'] | 'sending' | 'missing';
};
export type Controls = { available: Operation[]; statuses: ControlStatus[] };

export function freshControls(observed: number, now: number) {
  return observed <= now && now - observed < LIMITS.capabilitiesMs;
}

export function unresolved(state: ControlStatus['state']) {
  return state === 'uncertain' || state === 'pending' || state === 'unknown';
}

export function visiblePrompt(title: string | null) {
  return !!title?.trim() && Array.from(title).length < 200 && !/[\r\n]/.test(title);
}

export function validAnswerText(text: string) {
  return !!text.trim() && new TextEncoder().encode(text).length <= 16384;
}

// One slot per request, including requests shared by several threads.
const key = (entry: Entry) => JSON.stringify([entry.run_id, entry.request_id]);

export function persistentControls(storage: RevocationStorage, binding: Binding) {
  const journal: ControlJournal = new Map();
  const persistence = persistOperateJournal(storage, binding, 'controls',
    scope => JSON.stringify({ scope, entries: [...journal.values()] }), entries => {
      for (const row of entries) {
        const { operation, operation_id, run_id, thread_id, request_id, session_id, device_id, parameters_sha256, state } = row;
        const entry = { operation, operation_id, run_id, thread_id, request_id, session_id, device_id, parameters_sha256, state };
        if (!operations.includes(operation) || !states.includes(state) || journal.has(key(entry))
          || ![operation_id, run_id, session_id, device_id].every(identifier)
          || (operation === 'run.stop' ? thread_id !== undefined || request_id !== undefined
            : !identifier(thread_id) || !identifier(request_id))
          || typeof parameters_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(parameters_sha256)) {
          throw new Error('invalid_control_entry');
        }
        journal.set(key(entry), entry);
      }
    });
  return { journal, ...persistence };
}

export function operateControls(port: MandatePort, binding: Binding, journal: ControlJournal,
  changed: () => void, save?: () => Promise<void>) {
  const { account_id, instance_id, generation, session_id, device_id } = binding;
  const busy = new Set<Entry>();
  // Evidence for this connection only: the journal still says `uncertain`.
  const missing = new WeakSet<Entry>();
  const request = (operation: string, body: Wire): Wire => ({
    contract: CONTRACT, type: 'request', operation, request_id: crypto.randomUUID(),
    account_id, instance_id, rights_generation: generation, body,
  });
  function allowed(operation: Operation, permissions: readonly string[], read = false) {
    const { permission, capability } = operationPolicy({ operation });
    const receipt = operationPolicy({ operation: 'operation.read', body: { operation } });
    return port.usage === 'personal' && port.isCurrent(binding)
      && ['runs.read', permission].every(p => !!p && permissions.includes(p) && port.permissions.includes(p))
      && !!receipt.capability && port.capabilities.includes(receipt.capability)
      && (read || (!!capability && port.capabilities.includes(capability)));
  }
  function project(permissions: readonly string[]): Controls {
    const statuses: ControlStatus[] = [];
    for (const entry of journal.values()) {
      const { operation, operation_id, run_id, request_id, state } = entry;
      if (allowed(operation, permissions, true)) statuses.push({ operation, operation_id, run_id, request_id,
        state: busy.has(entry) ? 'sending' : missing.has(entry) ? 'missing' : state });
    }
    return { available: operations.filter(op => allowed(op, permissions)), statuses };
  }

  async function exchange(entry: Entry, message: Wire, live: () => boolean, permissions: readonly string[]) {
    const read = message.operation === 'operation.read';
    if (!live() || !allowed(entry.operation, permissions, read) || !port.contract.validateMessage(message).valid) {
      // The reservation raced a disconnect or a grant change. No command went out.
      if (!read && journal.get(key(entry)) === entry) {
        journal.delete(key(entry));
        await save?.();
      }
      return;
    }
    try {
      const response = await port.sealed(message);
      if (!live() || !allowed(entry.operation, permissions, read)
        || !port.contract.validateExchange(message, response).valid) return;
      if (response.type === 'error') {
        // Never received, or not yet. Another operation is safe either way: the
        // engine stops a run once and retains a single answer per request.
        if (read && response.code === 'not_found' && entry.state === 'uncertain') missing.add(entry);
        if (read || response.retryable || response.code === 'operation_conflict') return;
        entry.state = response.code === 'validation_failed' && entry.operation !== 'run.stop' ? 'unsupported'
          : response.code === 'stale_revision' ? 'stale' : 'refused';
      } else {
        const { receipt } = response.result;
        // operation.read correlates the operation ID, but cannot check the original actor or target.
        if (receipt.actor.session_id !== entry.session_id || receipt.actor.device_id !== entry.device_id
          || receipt.actor.account_id !== account_id || receipt.instance_id !== instance_id
          || receipt.parameters_sha256 !== entry.parameters_sha256 || receipt.operation !== entry.operation
          || receipt.operation_id !== entry.operation_id) return;
        const result = receipt.result;
        if (receipt.state === 'applied' && (result.run_id !== entry.run_id
          || result.thread_id !== entry.thread_id || result.request_id !== entry.request_id)) return;
        missing.delete(entry);
        // The engine refused the content or the stop, which had no effect. The
        // request stays open, unlike after `stale_revision`.
        entry.state = receipt.state === 'rejected' && receipt.failure === 'validation_failed'
          ? (entry.operation === 'run.stop' ? 'refused' : 'unsupported') : receipt.state;
      }
    } catch {
      // Neither transport errors nor the original body belong in the journal.
      return;
    }
    await save?.();
  }

  async function resolve(entry: Entry, permissions: readonly string[], live: () => boolean, message?: Wire) {
    if (busy.has(entry)) return false;
    busy.add(entry);
    try {
      changed();
      if (message) {
        await save?.();
        await exchange(entry, message, live, permissions);
        if (journal.get(key(entry)) !== entry) return false;
      }
      if (!message || entry.state === 'uncertain') {
        const { operation, operation_id } = entry;
        await exchange(entry, request('operation.read', { operation, operation_id }), live, permissions);
      }
      return live() && entry.state === 'applied';
    } catch {
      return false;
    } finally {
      busy.delete(entry);
      changed();
    }
  }

  async function submit(row: ControlRow, answer: Answer | undefined, permissions: readonly string[], live: () => boolean) {
    const operation = row.kind === 'run' ? 'run.stop' : row.reason === 'question' ? 'question.answer' : 'approval.resolve';
    if (!live() || !allowed(operation, permissions)) return false;
    const operation_id = crypto.randomUUID();
    const target = { run_id: row.runId, ...(row.kind === 'request' && { thread_id: row.threadId, request_id: row.requestId }) };
    const message = request(operation, { operation_id, ...target });
    if (row.kind === 'request') {
      if (!answer || ((answer.kind === 'accept' || answer.kind === 'text') && !visiblePrompt(row.title))
        || (answer.kind === 'text' && !validAnswerText(answer.text))) return false;
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      message.body.answer_salt = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
      message.body.answer = { ...answer };
    } else if (answer) return false;
    if (!port.contract.validateMessage(message).valid) return false;
    const entry: Entry = { operation, operation_id, ...target, session_id, device_id,
      parameters_sha256: port.contract.parametersDigest(message), state: 'uncertain' };
    const prior = journal.get(key(entry));
    if (prior && (busy.has(prior) || (unresolved(prior.state) && !missing.has(prior)) || prior.state === 'applied')) return false;
    journal.set(key(entry), entry);
    return resolve(entry, permissions, live, message);
  }

  async function resume(permissions: readonly string[], live: () => boolean, id?: string) {
    for (const entry of journal.values()) {
      if (!live()) return false;
      if ((!id || id === entry.operation_id) && unresolved(entry.state) && allowed(entry.operation, permissions, true)) {
        const applied = await resolve(entry, permissions, live);
        if (id) return applied;
      }
    }
    return false;
  }
  return { project, submit, resume };
}
