import { operateSchedules, type DailyTiming, type ScheduleJournal } from '../services/operateSchedules';
import { persistentSchedules } from '../services/operateScheduleJournal';
import { desktopRevocationStorage, persistentRevocations, type RevocationStorage } from '../services/operateRevocationJournal';
import { localRevocation, operateMandates, type MandatePort, type RevocationJournal } from '../services/operateMandates';
import { createStore } from 'zustand/vanilla';
import {
  matchesServerSnapshot, selectOperateServerRows,
  type Binding, type Deployment, type OperateServerInbox, type OperateServerRead, type OperateServerRow,
} from '../services/operateServerInbox';

type Snapshot = OperateServerRead['snapshot'];
type DeploymentRow = Extract<OperateServerRow, { kind: 'deployment' }>;

// Internal port for one authenticated stream. No production transport is registered.
// The server owns renewal and must apply revocations before it can renew.
interface Stream {
  binding: Binding;
  syncRevocations(): Promise<void>;
  launch(deploymentId: string, expectedRevision: number): Promise<void>;
}

type Inventory = Omit<Snapshot, 'deployments'> & { deployments: readonly Omit<Deployment, 'mandateRead'>[] };
export type OperateServerPort = Stream & (
  | { mandates?: undefined; read(): Promise<Snapshot> }
  | { mandates: MandatePort; read(): Promise<Inventory> }
);

function regresses(prior: Snapshot, next: Snapshot) {
  if (next.observedAtMs < prior.observedAtMs || prior.rights.state === 'revoked') return true;
  const previous = new Map(prior.deployments.map(item => [item.deployment_id, item]));
  return next.deployments.some(item => {
    const old = previous.get(item.deployment_id);
    if (!old) return false;
    if (item.revision < old.revision) return true;
    if (old.mandate_id !== item.mandate_id) return false;
    if (item.mandateRead.mandate.revision < old.mandateRead.mandate.revision
      || Date.parse(item.mandateRead.observed_at) < Date.parse(old.mandateRead.observed_at)) return true;
    const revoked = item.revocation === 'applied' || item.mandateRead.departures === 'revoked'
      || item.mandateRead.mandate.state === 'revoked';
    if (revoked) return false;
    return old.revocation === 'applied' || old.mandateRead.departures === 'revoked'
      || old.mandateRead.mandate.state === 'revoked' || (old.revocation === 'pending' && !item.revocation);
  });
}

export function createOperateServerInboxStore(now = Date.now,
  storage: RevocationStorage | null = desktopRevocationStorage() ?? null) {
  const inbox = createStore<OperateServerInbox>(() => ({ current: [], reads: [] }));
  const memory: RevocationJournal = new Map();
  const scheduleMemory: ScheduleJournal = new Map();
  let epoch = 0;
  const writes = new Set<Promise<void>>();

  function connect(port: OperateServerPort) {
    const binding = { ...port.binding };
    const adapter = port.mandates;
    const active = () => {
      if (inbox.getState().current[0] !== binding) return false;
      if ((Object.keys(binding) as (keyof Binding)[]).some(field => binding[field] !== port.binding[field])
        || adapter !== port.mandates || (adapter && !adapter.isCurrent(binding))) {
        close();
        return false;
      }
      return true;
    };
    const durable = storage && persistentRevocations(storage, binding, adapter?.contract);
    const journal = durable ? durable.journal : memory;
    const scheduleStorage = storage && adapter && persistentSchedules(storage, binding, adapter);
    function save(target: { save(): Promise<void> } | null | undefined) {
      if (!target) return;
      return async () => {
        const write = target.save();
        writes.add(write);
        try {
          await write;
        } catch (error) {
          close();
          throw error;
        } finally {
          writes.delete(write);
        }
      };
    }
    const mandates = adapter && operateMandates(adapter, binding, active, journal, project, save(durable));
    const schedules = adapter && operateSchedules(adapter, binding, active, scheduleStorage?.journal ?? scheduleMemory,
      project, now, save(scheduleStorage), item => {
        const read = inbox.getState().reads[0];
        return read?.online && read.snapshot.rights.permissions.includes('schedules.manage')
          && read.snapshot.observedAtMs <= now() && read.snapshot.deployments.some(d =>
            d.deployment_id === item.deployment_id && d.mandateRead === item.mandateRead && !d.localRevocation);
      });
    function projected(snapshot: Snapshot, online: boolean): OperateServerRead {
      return { online, relayCanRevoke: mandates?.canRevoke(), instanceCanSchedule: schedules?.available(), snapshot: { ...snapshot,
        deployments: snapshot.deployments.map(item => {
          const status = schedules?.status(item);
          return { ...item, localRevocation: localRevocation(journal, binding, item),
            schedulePending: status === 'pending', schedule: item.schedule ?? (status === 'pending' ? undefined : status) };
        }) } };
    }
    function project(online?: boolean) {
      const read = inbox.getState().reads[0];
      if (read && active()) {
        const next = projected(read.snapshot, online ?? read.online);
        if (active()) inbox.setState({ reads: [next] });
      }
    }
    ++epoch;
    inbox.setState({ current: [binding], reads: [] });

    function lost() {
      if (!active()) return;
      const request = ++epoch;
      project(false);
      return request;
    }

    // Events invalidate the entire read. A gap, reconnect or late response must
    // never merge old requests or restore commands from an earlier session.
    async function refresh() {
      const request = lost();
      if (request !== epoch) return false;
      try {
        if (durable) {
          // A prior connection may still be committing its last receipt.
          await Promise.allSettled(writes);
          if (!active() || request !== epoch) return false;
          await durable.restore();
          await scheduleStorage?.restore();
          if (!active() || request !== epoch) return false;
        }
        if (mandates) {
          await mandates.reconcile(() => active() && request === epoch);
          if (!active() || request !== epoch) return false;
        }
        await port.syncRevocations();
        if (!active() || request !== epoch) return false;
        let snapshot: Snapshot;
        if (port.mandates && mandates) {
          const inventory = await port.read();
          if (!active() || request !== epoch) return false;
          if (!matchesServerSnapshot(binding, inventory) || inventory.rights.state === 'revoked') {
            close();
            return inventory.rights.state === 'revoked' && matchesServerSnapshot(binding, inventory);
          }
          const deployments: Deployment[] = [];
          if (inventory.rights.permissions.includes('deployments.read')) {
            for (const item of inventory.deployments) {
              const deployment = await mandates.read(item);
              if (!active() || request !== epoch) return false;
              if (schedules && inventory.rights.permissions.includes('schedules.manage')
                && schedules.status(deployment) === 'pending') {
                await schedules.resume(deployment);
                if (!active() || request !== epoch) return false;
              }
              deployments.push(deployment);
            }
          }
          snapshot = { ...inventory, deployments };
        } else if (!port.mandates) snapshot = await port.read();
        else return false;
        if (!active() || request !== epoch) return false;
        const prior = inbox.getState().reads[0]?.snapshot;
        if (!matchesServerSnapshot(binding, snapshot) || !Number.isFinite(snapshot.observedAtMs)
          || (prior && snapshot.rights.state !== 'revoked' && regresses(prior, snapshot))) return false;
        const next = projected(snapshot, true);
        if (!active() || request !== epoch) return false;
        inbox.setState({ reads: [next] });
        return true;
      } catch {
        active();
        return false;
      }
    }

    function target(row: DeploymentRow) {
      if (!active() || row.binding !== binding) return;
      const state = inbox.getState();
      const current = selectOperateServerRows(state, {}, now()).find(item => item.key === row.key);
      if (current?.kind !== 'deployment' || current.revision !== row.revision || current.mandateId !== row.mandateId
        || current.mandateRevision !== row.mandateRevision) return;
      const { snapshot } = state.reads[0];
      const item = snapshot.deployments.find(d => d.deployment_id === current.deploymentId);
      if (item) return { current, item, permissions: snapshot.rights.permissions };
    }

    async function schedule(row: DeploymentRow, action: DailyTiming | 'receipt' | 'resend') {
      const match = target(row);
      if (!schedules || !match?.permissions.includes('schedules.manage') || match.current.offline) return;
      const { current, item } = match;
      if (typeof action === 'string') return schedules.resume(item, action === 'resend');
      if (current.canSchedule) return schedules.createDaily(item, action);
    }

    async function revocation(row: DeploymentRow, action: 'revoke' | 'receipt' | 'resend') {
      const match = target(row);
      if (!mandates || !match?.permissions.includes('mandates.revoke')) return false;
      const { current, item } = match;
      if (action === 'revoke') return current.canRevoke && mandates.revoke(item);
      return mandates.resume(item, action === 'resend');
    }

    async function launch(row: DeploymentRow) {
      if (!active() || row.binding !== binding) return false;
      const current = selectOperateServerRows(inbox.getState(), {}, now()).find(item => item.key === row.key);
      if (current?.kind !== 'deployment' || !current.canLaunch || current.revision !== row.revision) return false;
      await port.launch(current.deploymentId, current.revision);
      return active();
    }

    function close() {
      if (inbox.getState().current[0] !== binding) return;
      ++epoch;
      inbox.setState({ current: [], reads: [] });
    }
    return { lost, refresh, launch, close,
      createDaily: (row: DeploymentRow, timing: DailyTiming) => schedule(row, timing),
      scheduleReceipt: (row: DeploymentRow) => schedule(row, 'receipt'),
      resendSchedule: (row: DeploymentRow) => schedule(row, 'resend'),
      revoke: (row: DeploymentRow) => revocation(row, 'revoke'),
      receipt: (row: DeploymentRow) => revocation(row, 'receipt'),
      resend: (row: DeploymentRow) => revocation(row, 'resend'),
    };
  }
  return { inbox, connect };
}
