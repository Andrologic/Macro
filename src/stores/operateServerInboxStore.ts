import { freshControls, operateControls, persistentControls, type Answer, type ControlJournal, type ControlRow } from '../services/operateControls';
import { operateLaunches, type LaunchJournal } from '../services/operateLaunches';
import { operateLifecycle, persistentLifecycle, type LifecycleJournal, type LifecycleOperation } from '../services/operateLifecycle';
import { persistentLaunches } from '../services/operateLaunchJournal';
import { taskAgentEnabled } from '../services/operateAgent/task';
import { operateSchedules, type DailyTiming, type TaskTiming, type ScheduleJournal } from '../services/operateSchedules';
import { persistentSchedules } from '../services/operateScheduleJournal';
import { desktopRevocationStorage, persistentRevocations, type RevocationStorage } from '../services/operateRevocationJournal';
import { canReadOperateInventory, readOperateInventory, type OperateInventory } from '../services/operateInventory';
import { canReadRunDetail, readRunDetail, type DetailCursor, type DetailResult, type DetailRow } from '../services/operateRunDetail';
import { DeploymentChanged, localRevocation, operateMandates, type MandatePort, type RevocationJournal } from '../services/operateMandates';
import { createStore } from 'zustand/vanilla';
import {
  lifecycleSettled, matchesServerSnapshot, selectOperateServerRows,
  type Binding, type Deployment, type OperateServerInbox, type OperateServerRead, type OperateServerRow,
} from '../services/operateServerInbox';

type Snapshot = OperateServerRead['snapshot'];
type DeploymentRow = Extract<OperateServerRow, { kind: 'deployment' }>;

// Internal port for one authenticated stream, supplied by composition/macroServerSurfaces.ts.
// The server owns renewal and must apply revocations before it can renew.
interface Stream {
  binding: Binding;
  syncRevocations(): Promise<void>;
}

export type OperateServerPort = Stream & (
  | { mandates?: undefined; read(): Promise<Snapshot> }
  | { mandates: MandatePort; read?(): Promise<OperateInventory> }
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
  const launchMemory: LaunchJournal = new Map();
  const lifecycleMemory: LifecycleJournal = new Map();
  const controlMemory = new Map<string, ControlJournal>();
  let epoch = 0;
  const writes = new Set<Promise<void>>();

  function connect(port: OperateServerPort) {
    const binding = { ...port.binding };
    const adapter = port.mandates;
    const active = () => {
      if (inbox.getState().current[0] !== binding) return false;
      // A transport failure may retain an offline snapshot. A reduced grant
      // must also retire the previously visible sections and report excerpts.
      const prior = inbox.getState().reads[0]?.snapshot;
      if (adapter && !port.read && prior?.rights.permissions.some(right => !adapter.permissions.includes(right))) {
        close();
        return false;
      }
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
    const controlStorage = storage && adapter && persistentControls(storage, binding);
    const scope = JSON.stringify([binding.origin, binding.account_id, binding.instance_id, binding.space_id]);
    const controlJournal = controlStorage?.journal ?? controlMemory.get(scope) ?? new Map();
    if (!storage) controlMemory.set(scope, controlJournal);
    const launchStorage = storage && adapter && persistentLaunches(storage, binding, adapter);
    const lifecycleStorage = storage && adapter && persistentLifecycle(storage, binding, adapter);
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
    const controls = adapter && operateControls(adapter, binding, controlJournal, project, save(controlStorage));
    const mandates = adapter && operateMandates(adapter, binding, active, journal, project, save(durable));
    const schedules = adapter && operateSchedules(adapter, binding, active, scheduleStorage?.journal ?? scheduleMemory,
      project, now, save(scheduleStorage), item => {
        const read = inbox.getState().reads[0];
        return read?.online && read.snapshot.rights.permissions.includes('schedules.manage')
          && read.snapshot.observedAtMs <= now() && read.snapshot.deployments.some(d =>
            d.deployment_id === item.deployment_id && d.mandateRead === item.mandateRead && !d.localRevocation && lifecycleSettled(d));
      });
    const launches = adapter && operateLaunches(adapter, binding, active, launchStorage?.journal ?? launchMemory,
      project, now, save(launchStorage));
    const lifecycle = adapter && operateLifecycle(adapter, binding, active, lifecycleStorage?.journal ?? lifecycleMemory,
      project, now, save(lifecycleStorage));
    function projected(snapshot: Snapshot, online: boolean): OperateServerRead {
      return { online, controls: controls?.project(snapshot.rights.permissions), instanceCanLaunch: launches?.available(), canReadLaunchReceipt: launches?.readable(),
        canReadDetail: !!adapter && canReadRunDetail(adapter, binding),
        relayCanRevoke: mandates?.canRevoke() ?? false, relayCanReadRevocation: mandates?.canReadReceipt(),
        instanceCanSchedule: schedules?.available(), lifecycleAvailable: lifecycle?.available(), snapshot: { ...snapshot,
        deployments: snapshot.deployments.map(item => {
          const status = schedules?.status(item);
          const launch = launches?.readable() && snapshot.rights.permissions.includes('runs.launch')
            ? launches.status(item) : undefined;
          const showRun = adapter?.permissions.includes('runs.read') && snapshot.rights.permissions.includes('runs.read');
          return { ...item, launch: launch && { ...launch, runId: showRun ? launch.runId : undefined },
            localRevocation: localRevocation(journal, binding, item), lifecycle: lifecycle?.status(item), lifecyclePending: lifecycle?.pending(item),
            revocationRetryId: mandates?.retryId(item), missingSchedule: schedules?.missingSchedule(item),
            schedulePending: status === 'pending', schedule: item.schedule ?? (status === 'pending' ? undefined : status) };
        }) } };
    }
    function project(online?: boolean, refreshing?: boolean) {
      const read = inbox.getState().reads[0];
      if (read && active()) {
        const next = projected(read.snapshot, online ?? read.online);
        if ((refreshing ?? read.refreshing) && (read.online || read.refreshing)) next.refreshing = true;
        if (active()) inbox.setState({ reads: [next] });
      }
    }
    ++epoch;
    inbox.setState({ current: [binding], reads: [] });

    function lost(refreshing = false) {
      if (!active()) return;
      const request = ++epoch;
      project(false, refreshing);
      return request;
    }

    // Events invalidate the entire read. A gap, reconnect or late response must
    // never merge old requests or restore commands from an earlier session.
    async function refresh(retry = true): Promise<boolean> {
      const request = lost(true);
      if (request !== epoch) return false;
      try {
        if (durable) {
          // A prior connection may still be committing its last receipt.
          await Promise.allSettled(writes);
          if (!active() || request !== epoch) return false;
          await durable.restore();
          await scheduleStorage?.restore();
          await launchStorage?.restore();
          await controlStorage?.restore();
          await lifecycleStorage?.restore();
          if (!active() || request !== epoch) return false;
        }
        if (mandates) {
          await mandates.reconcile(() => active() && request === epoch);
          if (!active() || request !== epoch) return false;
        }
        // Before the inventory, which then shows the confirmed state.
        await lifecycle?.reconcile(() => active() && request === epoch);
        await port.syncRevocations();
        if (!active() || request !== epoch) return false;
        let snapshot: Snapshot;
        if (port.mandates && mandates) {
          const live = port.mandates;
          // Existing injected readers can also supply snapshots without inventory.read.
          const checkGrant = canReadOperateInventory(live, binding, live.permissions);
          const inventory = await (port.read ? port.read() : readOperateInventory(live, binding, taskAgentEnabled));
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
              if (checkGrant && Date.parse(deployment.mandateRead.observed_at) < inventory.observedAtMs) return false;
              if (schedules && inventory.rights.permissions.includes('schedules.manage')
                && schedules.status(deployment) === 'pending') {
                await schedules.resume(deployment);
                if (!active() || request !== epoch) return false;
              }
              await schedules?.forgetCleared(deployment, inventory.observedAtMs);
              if (!active() || request !== epoch) return false;
              if (launches && inventory.rights.permissions.includes('runs.launch') && launches.status(deployment)?.unresolved) {
                await launches.resume(deployment, () => active() && request === epoch);
                if (!active() || request !== epoch) return false;
              }
              deployments.push(deployment);
            }
          }
          if (checkGrant && !canReadOperateInventory(live, binding, inventory.rights.permissions)) return false;
          snapshot = { ...inventory, deployments };
        } else if (!port.mandates) snapshot = await port.read();
        else return false;
        if (!active() || request !== epoch) return false;
        const prior = inbox.getState().reads[0]?.snapshot;
        if (!matchesServerSnapshot(binding, snapshot) || !Number.isFinite(snapshot.observedAtMs)
          || (prior && snapshot.rights.state !== 'revoked' && regresses(prior, snapshot))) return false;
        if (controls && snapshot.rights.state === 'granted') {
          await controls.resume(snapshot.rights.permissions, () => active() && request === epoch
            && freshControls(snapshot.observedAtMs, now()));
          if (!active() || request !== epoch) return false;
        }
        const next = projected(snapshot, true);
        if (!active() || request !== epoch) return false;
        inbox.setState({ reads: [next] });
        return true;
      } catch (error) {
        // A deployment may change between inventory.read and mandate.read.
        if (active() && request === epoch && retry && error instanceof DeploymentChanged) return refresh(false);
        return false;
      } finally {
        if (request === epoch && inbox.getState().reads[0]?.refreshing) project(false, false);
      }
    }

    function target(row: DeploymentRow) {
      if (!active() || row.binding !== binding) return;
      const state = inbox.getState();
      const current = selectOperateServerRows(state, {}, now()).find(item => item.key === row.key);
      if (current?.kind !== 'deployment' || current.deploymentId !== row.deploymentId
        || current.revision !== row.revision || current.mandateId !== row.mandateId
        || current.mandateRevision !== row.mandateRevision) return;
      const { snapshot } = state.reads[0];
      const item = snapshot.deployments.find(d => d.deployment_id === current.deploymentId);
      if (item) return { current, item, permissions: snapshot.rights.permissions };
    }

    async function schedule(row: DeploymentRow, action: DailyTiming | TaskTiming | 'receipt' | 'resend') {
      const match = target(row);
      if (!schedules || !match?.permissions.includes('schedules.manage') || match.current.offline) return;
      const { current, item } = match;
      if (action === 'receipt') {
        const confirmed = await schedules.resume(item);
        if (confirmed && item.scheduleGuarded && active()) await refresh();
        return confirmed;
      }
      if (typeof action === 'object' && 'repeat' in action) {
        if (!row.canSetSchedule || !current.canSetSchedule || current.schedule?.scheduleId !== row.schedule?.scheduleId) return;
        const confirmed = await schedules.setSchedule(item, action);
        if (confirmed && active()) await refresh();
        return confirmed;
      }
      const recovery = current.scheduleRecovery;
      if (recovery?.requestId !== row.scheduleRecovery?.requestId || recovery?.action !== row.scheduleRecovery?.action
        || recovery?.firstAtMs !== row.scheduleRecovery?.firstAtMs || recovery?.timeZone !== row.scheduleRecovery?.timeZone) return;
      if (action === 'resend') {
        if (recovery?.action === 'resend') return schedules.resume(item, true);
      } else if ((current.canSchedule && row.canSchedule) || recovery?.action === 'replace') {
        return schedules.createDaily(item, action, recovery?.requestId);
      }
    }

    async function revocation(row: DeploymentRow, action: 'revoke' | 'receipt' | 'resend') {
      const match = target(row);
      if (!mandates || !match?.permissions.includes('mandates.revoke')) return false;
      const { current, item } = match;
      if (action !== 'receipt' && current.activeRun?.id !== row.activeRun?.id) return false;
      if (action === 'revoke') return row.canRevoke && current.canRevoke && mandates.revoke(item);
      if (action === 'resend' && (!current.revocationRetryId || current.revocationRetryId !== row.revocationRetryId)) return false;
      return mandates.resume(item, action === 'resend');
    }

    async function launch(row: DeploymentRow, receipt = false) {
      const match = target(row);
      if (!launches || !match || match.current.launch?.operationId !== row.launch?.operationId) return false;
      const { item, current } = match;
      const request = epoch;
      const live = () => active() && request === epoch;
      if (receipt) return current.canReadLaunchReceipt && launches.resume(item, live);
      if (!current.canLaunch) return false;
      return launches.launch(item, live, () => {
        const read = inbox.getState().reads[0];
        return read?.online && read.snapshot.rights.permissions.includes('runs.launch')
          && read.snapshot.observedAtMs <= now() && read.snapshot.deployments.some(d =>
          d.deployment_id === item.deployment_id && d.mandateRead === item.mandateRead && !d.localRevocation && lifecycleSettled(d));
      });
    }

    async function changeDeployment(row: DeploymentRow, action: LifecycleOperation | 'receipt' | 'resend') {
      const match = target(row);
      if (!lifecycle || !match || match.current.lifecycle?.state !== row.lifecycle?.state
        || match.current.lifecycle?.operation !== row.lifecycle?.operation) return false;
      const { item, current } = match;
      const request = epoch;
      const live = () => active() && request === epoch;
      let applied = false;
      if (action === 'receipt' || action === 'resend') {
        if (action === 'receipt' ? !current.canReadLifecycleReceipt : !current.canResendLifecycle) return false;
        applied = await lifecycle.resume(item, live, action === 'resend');
      } else {
        if (!current.lifecycleActions.includes(action)
          || (action === 'schedule.clear' && current.schedule?.scheduleId !== row.schedule?.scheduleId)) return false;
        applied = await lifecycle.change(item, action, live, () => {
          const read = inbox.getState().reads[0];
          return !!read?.online && read.snapshot.observedAtMs <= now() && read.snapshot.deployments.some(d =>
            d.deployment_id === item.deployment_id && d.mandateRead === item.mandateRead && !d.localRevocation);
        });
      }
      // The row only changes with the state that the server confirms.
      if (live() && (applied || lifecycle.status(item)?.state === 'stale')) await refresh();
      return applied;
    }

    async function control(row: Exclude<OperateServerRow, DeploymentRow>, action: Answer | 'stop' | 'receipt') {
      if (!controls || !active() || row.binding !== binding) return false;
      const state = inbox.getState();
      const current = selectOperateServerRows(state, {}, now()).find(item => item.key === row.key);
      if (!current || current.kind === 'deployment' || current.kind !== row.kind
        || current.observedAtMs !== row.observedAtMs || current.control?.operation_id !== row.control?.operation_id) return false;
      const request = epoch;
      const live = () => active() && request === epoch && freshControls(current.observedAtMs, now());
      const permissions = state.reads[0].snapshot.rights.permissions;
      if (action === 'receipt') return current.canReadControl && !!current.control
        && controls.resume(permissions, live, current.control.operation_id);
      if (current.kind === 'receipt') return false;
      if (current.kind === 'run') {
        if (action !== 'stop' || !current.canStop) return false;
      } else if (action === 'stop' || row.kind !== 'request' || current.title !== row.title
        || current.reason !== row.reason || !(current.canApprove || current.canRespond)) return false;
      const applied = await controls.submit(current, action === 'stop' ? undefined : action, permissions, live);
      if (live()) {
        const status = controls.project(permissions).statuses.find(item => item.run_id === current.runId
          && item.request_id === (current.kind === 'request' ? current.requestId : undefined));
        if (status?.state === 'stale' || status?.state === 'rejected') await refresh();
      }
      return applied;
    }

    /** One page of a run that the inventory still lists. It has no effect, so it
     * neither waits for the commands nor retires them. */
    async function readDetail(row: DetailRow, cursor: DetailCursor | null): Promise<DetailResult> {
      const listed = () => active() && inbox.getState().reads[0]?.snapshot.runs.some(run => run.id === row.runId);
      if (!adapter || !active() || row.binding !== binding) return { state: 'denied' };
      if (!listed()) return { state: 'gone' };
      const result = await readRunDetail(adapter, binding, row.runId, row.kind === 'request' ? row.threadId : null, cursor);
      // The access or the run may be gone since the request left.
      if (!active()) return { state: 'denied' };
      return listed() ? result : { state: 'gone' };
    }

    function close() {
      if (inbox.getState().current[0] !== binding) return;
      ++epoch;
      inbox.setState({ current: [], reads: [] });
    }
    return { lost: () => lost(), refresh: () => refresh(), close,
      stop: (row: Extract<ControlRow, { kind: 'run' }>) => control(row, 'stop'),
      answer: (row: Extract<ControlRow, { kind: 'request' }>, answer: Answer) => control(row, answer),
      controlReceipt: (row: Exclude<OperateServerRow, DeploymentRow>) => control(row, 'receipt'),
      changeDeployment, readDetail,
      launch: (row: DeploymentRow) => launch(row),
      launchReceipt: (row: DeploymentRow) => launch(row, true),
      setSchedule: (row: DeploymentRow, timing: TaskTiming) => schedule(row, timing),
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
