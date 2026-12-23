import { createStore } from 'zustand/vanilla';
import {
  matchesServerSnapshot, selectOperateServerRows,
  type Binding, type OperateServerInbox, type OperateServerRead, type OperateServerRow,
} from '../services/operateServerInbox';

type Snapshot = OperateServerRead['snapshot'];
type DeploymentRow = Extract<OperateServerRow, { kind: 'deployment' }>;

// Internal port for one authenticated stream. No production transport is registered.
// The server owns renewal and must apply revocations before it can renew.
export interface OperateServerPort {
  binding: Binding;
  syncRevocations(): Promise<void>;
  read(): Promise<Snapshot>;
  launch(deploymentId: string, expectedRevision: number): Promise<void>;
}

function regresses(prior: Snapshot, next: Snapshot) {
  if (next.observedAtMs < prior.observedAtMs || prior.rights.state === 'revoked') return true;
  const previous = new Map(prior.deployments.map(item => [item.deployment_id, item]));
  return next.deployments.some(item => {
    const old = previous.get(item.deployment_id);
    if (!old) return false;
    if (item.revision < old.revision) return true;
    if (old.mandate_id !== item.mandate_id) return false;
    const revoked = item.revocation === 'applied' || item.mandateRead.departures === 'revoked'
      || item.mandateRead.mandate.state === 'revoked';
    if (revoked) return false;
    return old.revocation === 'applied' || old.mandateRead.departures === 'revoked'
      || old.mandateRead.mandate.state === 'revoked' || (old.revocation === 'pending' && !item.revocation);
  });
}

export function createOperateServerInboxStore(now = Date.now) {
  const inbox = createStore<OperateServerInbox>(() => ({ current: [], reads: [] }));
  let epoch = 0;

  function connect(port: OperateServerPort) {
    const binding = { ...port.binding };
    const active = () => inbox.getState().current[0] === binding;
    ++epoch;
    inbox.setState({ current: [binding], reads: [] });

    function lost() {
      if (!active()) return;
      const request = ++epoch;
      inbox.setState(({ reads }) => ({ reads: reads.map(read => ({ ...read, online: false })) }));
      return request;
    }

    // Events invalidate the entire read. A gap, reconnect or late response must
    // never merge old requests or restore commands from an earlier session.
    async function refresh() {
      const request = lost();
      if (request !== epoch) return false;
      try {
        await port.syncRevocations();
        if (request !== epoch) return false;
        const snapshot = await port.read();
        if (request !== epoch) return false;
        const prior = inbox.getState().reads[0]?.snapshot;
        if (!matchesServerSnapshot(binding, snapshot) || !Number.isFinite(snapshot.observedAtMs)
          || (prior && snapshot.rights.state !== 'revoked' && regresses(prior, snapshot))) return false;
        inbox.setState({ reads: [{ online: true, snapshot }] });
        return true;
      } catch {
        return false;
      }
    }

    async function launch(row: DeploymentRow) {
      if (!active() || row.binding !== binding) return false;
      const current = selectOperateServerRows(inbox.getState(), {}, now()).find(item => item.key === row.key);
      if (current?.kind !== 'deployment' || !current.canLaunch || current.revision !== row.revision) return false;
      await port.launch(current.deploymentId, current.revision);
      return true;
    }

    function close() {
      if (!active()) return;
      ++epoch;
      inbox.setState({ current: [], reads: [] });
    }
    return { lost, refresh, launch, close };
  }
  return { inbox, connect };
}
