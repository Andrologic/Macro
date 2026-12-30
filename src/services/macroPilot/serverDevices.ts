import { CONTRACT, operationPolicy, type Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { identifier, persistScopedJournal, type RevocationStorage } from '../operateRevocationJournal';
import { writeServerCode, type DeviceCode } from './serverAccessCodes';
import type { ConfirmedAssociation } from './serverRecord';
import type { LiveServer } from './serverSession';

export type DeviceAccess = 'read' | 'use' | 'full';
type Holder = { account_id: string; session_id: string; device_id: string };
interface Change { request: Wire; actor: Holder; missing?: boolean }
interface Entry {
  session_id: string; device_id: string; label: string; public_key: string;
  /** Last state proven by a receipt. Generation 0 was never confirmed. */
  generation: number; permissions: string[];
  change?: Change;
}

export interface DeviceRow {
  key: string;
  label: string;
  access: DeviceAccess | null;
  /** `unknown`: check the receipt. `missing`: the server has no trace, resend. */
  state: 'granted' | 'revoked' | 'unknown' | 'missing';
  revoking: boolean;
}
/** `changed`: another device has already set different rights for this one. */
export type DeviceOutcome = 'applied' | 'unknown' | 'changed' | 'rights' | 'refused' | 'unavailable';

const READ = ['server.read', 'deployments.read', 'runs.read'];
const MANAGE = ['connections.manage', 'providers.manage', 'devices.manage', 'invitations.manage'];

/** An actor can only pass on rights it holds. */
export function accessPermissions(access: DeviceAccess, held: readonly string[]) {
  return held.filter(right => access === 'full' || (access === 'read' ? READ.includes(right) : !MANAGE.includes(right)));
}

function accessOf(permissions: readonly string[]): DeviceAccess | null {
  if (!permissions.length) return null;
  if (permissions.some(right => MANAGE.includes(right))) return 'full';
  return permissions.every(right => READ.includes(right)) ? 'read' : 'use';
}

/** Rights given from this computer. F3 cannot list the devices of an instance,
 * so the local journal is the only source of the expected generation. */
export function createServerDevices(server: () => { live: LiveServer; association: ConfirmedAssociation } | null, storage: RevocationStorage,
  now = Date.now) {
  type Journal = { scope: string; entries: Map<string, Entry>; restore(): Promise<void>; save(): Promise<void> };
  let journal: Journal | null = null;
  let state: { rows: readonly DeviceRow[]; ready: boolean; busy: boolean } = { rows: [], ready: false, busy: false };
  const listeners = new Set<() => void>();
  const keyOf = (item: { session_id: string; device_id: string }) => JSON.stringify([item.session_id, item.device_id]);

  function publish(patch: Partial<typeof state> = {}) {
    state = { ...state, ...patch, rows: [...journal?.entries.values() ?? []].map(entry => ({
      key: keyOf(entry), label: entry.label, access: accessOf(entry.change?.request.body.permissions ?? entry.permissions),
      state: entry.change ? entry.change.missing ? 'missing' : 'unknown' : entry.permissions.length ? 'granted' : 'revoked',
      revoking: entry.change?.request.body.permissions.length === 0,
    })) };
    for (const listener of listeners) listener();
  }

  function usable() {
    const current = server();
    if (!current?.live.isCurrent()) return null;
    const { live } = current;
    const { capability, permission } = operationPolicy({ operation: 'rights.set' });
    const { result } = live.capabilities;
    return now() < Date.parse(result.expires_at) && result.capabilities.includes(capability)
      && result.capabilities.includes('macro-server-receipts-1') && live.permissions.includes(permission!) ? current : null;
  }

  function open(live: LiveServer): Journal {
    const scope = JSON.stringify([live.scope.relayOrigin, live.scope.account_id, live.binding.instance_id, live.binding.space_id]);
    if (journal?.scope === scope) return journal;
    const entries = new Map<string, Entry>();
    const persistence = persistScopedJournal(storage, 'macroServer:devices:v1:' + scope, scope,
      name => JSON.stringify({ scope: name, entries: [...entries.values()].map(entry => ({ ...entry,
        // Only this connection can prove that a request never arrived.
        ...(entry.change && { change: { request: entry.change.request, actor: entry.change.actor } }) })) }),
      stored => {
        for (const entry of stored as Entry[]) {
          const { change } = entry;
          if (![entry.session_id, entry.device_id].every(identifier) || typeof entry.label !== 'string'
            || !Number.isSafeInteger(entry.generation) || entry.generation < 0 || !Array.isArray(entry.permissions) || entries.has(keyOf(entry))
            || (change && (!live.contract.validateMessage(change.request).valid || change.request.operation !== 'rights.set'
              || change.request.instance_id !== live.binding.instance_id || change.request.body.device_id !== entry.device_id))) throw new Error('invalid_device_journal');
          entries.set(keyOf(entry), entry);
        }
      }, () => { if (![live.scope.account_id, live.binding.instance_id, live.binding.space_id].every(identifier)) throw new Error('invalid_device_scope'); });
    return journal = { scope, entries, ...persistence };
  }

  /** One command at a time: each one depends on the previous generation. */
  async function exclusive(work: (live: LiveServer, kept: Journal) => Promise<DeviceOutcome>): Promise<DeviceOutcome> {
    const current = usable();
    if (!current || state.busy) return 'unavailable';
    const kept = open(current.live);
    publish({ busy: true });
    try {
      await kept.restore();
      return current.live.isCurrent() ? await work(current.live, kept) : 'unavailable';
    } catch {
      // Unreadable or changed by another window: read it again next time.
      if (journal === kept) journal = null;
      return 'unknown';
    } finally {
      publish({ busy: false, ready: !!journal });
    }
  }

  async function send(live: LiveServer, kept: Journal, entry: Entry, change: Change, submit: boolean, resent = false): Promise<DeviceOutcome> {
    const { request, actor } = change;
    const { account_id, instance_id } = request;
    const message = submit ? request : { contract: CONTRACT, type: 'request', operation: 'operation.read', request_id: crypto.randomUUID(),
      account_id, instance_id, rights_generation: live.generation,
      body: { operation: request.operation, operation_id: request.body.operation_id } };
    // The intent is durable before the first send, and a resend repeats it.
    entry.change = { request, actor };
    if (submit) await kept.save();
    let response: Wire;
    try { response = await live.sealed(message); } catch { return 'unknown'; }
    if (!live.contract.validateExchange(message, response).valid) return 'unknown';
    if (response.type === 'error') {
      if (!submit) {
        if (response.code === 'not_found') entry.change.missing = true;
        return 'unknown';
      }
      // After a lost send, only a check made after the receipt lookup is final.
      if (response.retryable || (resent && !['stale_revision', 'validation_failed'].includes(response.code))) return 'unknown';
      await settle(kept, entry);
      return response.code === 'stale_revision' ? 'changed' : ['forbidden', 'stale_rights'].includes(response.code) ? 'rights' : 'refused';
    }
    const { receipt } = response.result;
    const replay = { contract: CONTRACT, type: 'response', request_id: request.request_id, account_id, instance_id,
      operation: request.operation, result: { receipt, replayed: true } };
    if (!live.contract.validateExchange(request, replay).valid || !live.contract.inspectRetry(receipt, request, actor).valid) return 'unknown';
    if (receipt.state === 'rejected') { await settle(kept, entry); return 'refused'; }
    if (receipt.state !== 'applied') return 'unknown';
    entry.generation = receipt.result.generation;
    entry.permissions = receipt.result.permissions;
    await settle(kept, entry);
    return 'applied';
  }

  async function settle(kept: Journal, entry: Entry) {
    entry.change = undefined;
    if (!entry.generation) kept.entries.delete(keyOf(entry));
    await kept.save();
  }

  function change(live: LiveServer, kept: Journal, entry: Entry, permissions: string[]) {
    const { account_id, session_id, device_id } = live.scope;
    const request = { contract: CONTRACT, type: 'request', operation: 'rights.set', request_id: crypto.randomUUID(),
      account_id, instance_id: live.binding.instance_id, rights_generation: live.generation,
      body: { operation_id: crypto.randomUUID(), session_id: entry.session_id, device_id: entry.device_id, expected_generation: entry.generation,
        permissions, device_encryption_public_key: permissions.length ? entry.public_key : null } };
    if (!live.contract.validateMessage(request).valid) return Promise.resolve<DeviceOutcome>('refused');
    kept.entries.set(keyOf(entry), entry);
    return send(live, kept, entry, { request, actor: { account_id, session_id, device_id } }, true);
  }

  const known = (key: string, work: (live: LiveServer, kept: Journal, entry: Entry) => Promise<DeviceOutcome>) =>
    exclusive(async (live, kept) => {
      const entry = kept.entries.get(key);
      return entry ? work(live, kept, entry) : 'unavailable';
    });

  return {
    snapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    canManage: () => !!usable(),
    permissions: (access: DeviceAccess) => accessPermissions(access, usable()?.live.permissions ?? []),
    /** Levels that differ, given the rights of this computer. */
    levels(): DeviceAccess[] {
      const held = usable()?.live.permissions ?? [];
      return (['read', 'use', 'full'] as const).filter(access => accessOf(accessPermissions(access, held)) === access);
    },
    load: () => exclusive(async () => 'applied'),
    /** A code from this relay and account, for another device than this one. */
    accepts(code: DeviceCode) {
      const live = usable()?.live;
      return !!live && code.relay_origin === live.scope.relayOrigin && code.account_id === live.scope.account_id
        && code.session_id !== live.scope.session_id && code.device_id !== live.scope.device_id;
    },
    grant(code: DeviceCode, access: DeviceAccess) {
      if (!this.accepts(code)) return Promise.resolve<DeviceOutcome>('unavailable');
      return exclusive(async (live, kept) => {
        const { session_id, device_id, label, public_key } = code;
        const prior = kept.entries.get(keyOf(code));
        if (prior?.change) return 'unknown';
        const permissions = accessPermissions(access, live.permissions);
        if (accessOf(permissions) !== access) return 'rights';
        return change(live, kept, { session_id, device_id, label, public_key,
          generation: prior?.generation ?? 0, permissions: prior?.permissions ?? [] }, permissions);
      });
    },
    revoke: (key: string) => known(key, async (live, kept, entry) =>
      entry.change ? 'unknown' : entry.permissions.length ? change(live, kept, entry, []) : 'applied'),
    check: (key: string) => known(key, async (live, kept, entry) =>
      entry.change ? send(live, kept, entry, entry.change, false) : 'applied'),
    resend: (key: string) => known(key, async (live, kept, entry) => {
      const pending = entry.change;
      if (!pending?.missing) return 'unknown';
      const { scope } = live;
      // Another session cannot repeat this operation. The expected generation
      // still lets only one of the two take effect.
      if (pending.actor.session_id !== scope.session_id || pending.actor.device_id !== scope.device_id) {
        return change(live, kept, entry, (pending.request.body.permissions as string[]).filter(right => live.permissions.includes(right)));
      }
      return send(live, kept, entry, { ...pending, request: { ...pending.request, request_id: crypto.randomUUID(), rights_generation: live.generation } }, true, true);
    }),
    /** What the other device needs to reach this server. */
    serverCode(key: string): string | null {
      const current = server();
      const entry = journal?.entries.get(key);
      if (!current || !entry) return null;
      const { live, association } = current;
      return writeServerCode({ relay_origin: live.scope.relayOrigin, account_id: live.scope.account_id,
        session_id: entry.session_id, device_id: entry.device_id, binding: association.binding, machine: association.machine });
    },
  };
}
export type ServerDevices = ReturnType<typeof createServerDevices>;
