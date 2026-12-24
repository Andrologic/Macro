import { CONTRACT, type MacroServerContract, type Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { journalKey, type RevocationJournal } from './operateMandates';
import type { Binding } from './operateServerInbox';
import * as ipc from './tauriIpc';

export type RevocationStorage = Pick<typeof ipc, 'dbGetAppSetting' | 'dbCompareAndSwapAppSetting'>;

export function desktopRevocationStorage() {
  return ipc.isTauriAvailable() ? ipc : undefined;
}

export function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(value);
}

// Persist only the identifiers needed to reconstruct the original request and
// verify its receipt. A missing receipt is evidence for this connection only.
function encode(scope: string, journal: RevocationJournal) {
  const entries = Array.from(journal.values(), ({ actor, request, state }) => {
    const { session_id, device_id, generation } = actor;
    const { operation_id, deployment_id, mandate_id, mandate_revision } = request.body;
    return { session_id, device_id, generation, request_id: request.request_id,
      operation_id, deployment_id, mandate_id, mandate_revision,
      state: state === 'missing' ? 'unverified' : state };
  });
  return JSON.stringify({ scope, entries });
}

export function persistentRevocations(storage: RevocationStorage, binding: Binding, contract?: MacroServerContract) {
  const journal: RevocationJournal = new Map();
  const { origin, account_id, instance_id, space_id } = binding;
  const persistence = persistOperateJournal(storage, binding, 'revocations', scope => encode(scope, journal), entries => {
    for (const row of entries) {
      const { session_id, device_id, generation, request_id, operation_id, deployment_id,
        mandate_id, mandate_revision, state } = row;
      const body = { operation_id, deployment_id, mandate_id, mandate_revision };
      const request = { contract: CONTRACT, type: 'request', operation: 'mandate.revoke', request_id,
        account_id, instance_id, rights_generation: generation, body };
      const id = journalKey(binding, body);
      if (![session_id, device_id, request_id, operation_id, deployment_id, mandate_id].every(identifier)
        || !Number.isSafeInteger(generation) || generation < 1
        || !Number.isSafeInteger(mandate_revision) || mandate_revision < 1
        || !['unverified', 'pending', 'applied'].includes(state) || journal.has(id)
        || (contract && !contract.validateMessage(request).valid)) throw new Error('invalid_revocation_entry');
      journal.set(id, { request, actor: { origin, account_id, instance_id, space_id, session_id, device_id, generation }, state });
    }
  });
  return { journal, ...persistence };
}

export function persistOperateJournal(storage: RevocationStorage, binding: Binding, name: 'revocations' | 'schedules' | 'launches' | 'controls' | 'lifecycle',
  serialize: (scope: string) => string, restore: (entries: Wire[]) => void) {
  const { origin, account_id, instance_id, space_id } = binding;
  const scope = JSON.stringify([origin, account_id, instance_id, space_id]);
  const key = 'macroServer:operate:' + name + ':v1:' + scope;
  return persistScopedJournal(storage, key, scope, serialize, restore, () => {
    if (new URL(origin).origin !== origin || ![account_id, instance_id, space_id, binding.session_id,
      binding.device_id].every(identifier)) throw new Error('invalid_operate_scope');
  });
}

export function persistScopedJournal(storage: RevocationStorage, key: string, scope: string,
  serialize: (scope: string) => string, restore: (entries: Wire[]) => void, validateScope: () => void) {
  let previous: string | null = null;
  let loading: Promise<void> | undefined;
  let writing = Promise.resolve();

  async function load() {
    validateScope();
    previous = (await storage.dbGetAppSetting(key))?.value_json ?? null;
    if (previous === null) return;
    const data = JSON.parse(previous);
    if (data.scope !== scope || !Array.isArray(data.entries)) throw new Error('invalid_operate_journal');
    restore(data.entries);
  }

  function save() {
    const valueJson = serialize(scope);
    writing = writing.then(async () => {
      if (valueJson === previous) return;
      const result = await storage.dbCompareAndSwapAppSetting({ key, expectedValueJson: previous, valueJson });
      if (!result.applied) throw new Error('operate_journal_conflict');
      previous = valueJson;
    });
    return writing;
  }

  return { restore: () => loading ??= load(), save };
}
