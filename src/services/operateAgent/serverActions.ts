import type { OperateServerConnection } from '../../stores/useMacroServerStore';
import { latestServerReads, type OperateServerRow } from '../operateServerInbox';
import { freshControls } from '../operateControls';
import type { Change, Command, Outcome, PendingReceipt } from './actions';

type DeploymentRow = Extract<OperateServerRow, { kind: 'deployment' }>;
type RunRow = Extract<OperateServerRow, { kind: 'run' }>;

const result = async (call: Promise<boolean>): Promise<Outcome> => (await call) ? 'confirmed' : 'unconfirmed';

export function serverActions(connection: OperateServerConnection, row: DeploymentRow | undefined,
  run: RunRow | undefined, now: number) {
  const commands: Command[] = [];
  const receipts: PendingReceipt[] = [];
  const { stream, inbox } = connection;
  const target = row ?? run;
  if (!target || target.offline || target.refreshing) return { commands, receipts };
  const fresh = freshControls(target.observedAtMs, now);
  if (row) {
    const item = latestServerReads(inbox.getState()).get(row.binding)?.snapshot.deployments
      .find(d => d.deployment_id === row.deploymentId);
    if (!item) return { commands, receipts };
    const key = JSON.stringify([row.binding, row.deploymentId, row.revision, row.version, item.plan_sha256,
      row.mandateId, row.mandateRevision, row.mandate, row.serverLabel, row.label, row.launchContext,
      row.activeRun?.id, row.launch?.operationId, row.state, row.lifecycle, row.schedule]);
    const add = (kind: Change, perform: Command['perform']) => {
      if (fresh) commands.push({ kind, key, label: row.label, version: row.version, server: row.serverLabel,
        launchContext: ['launch', 'schedule', 'reschedule'].includes(kind) ? row.launchContext : undefined,
        previous: ['reschedule', 'clear_schedule'].includes(kind) ? row.schedule : undefined,
        runId: row.activeRun?.id, perform });
    };
    if (row.canSetSchedule && (!row.schedule || (row.schedule.timeZone === Intl.DateTimeFormat().resolvedOptions().timeZone
      && ['daily', 'weekly', 'once'].includes(row.schedule.repeat?.kind ?? '')))) {
      add(row.schedule ? 'reschedule' : 'schedule', async timing =>
        timing && await stream.setSchedule(row, timing) ? 'confirmed' : 'unconfirmed');
    }
    if (row.canReadScheduleReceipt) receipts.push({ kind: 'schedule', key,
      check: async () => await stream.scheduleReceipt(row) ? 'confirmed' : 'unconfirmed' });
    if (item.scheduleGuarded && row.schedule?.scheduleId && row.lifecycleActions.includes('schedule.clear')) {
      add('clear_schedule', () => result(stream.changeDeployment(row, 'schedule.clear')));
    }
    if (row.canReadLifecycleReceipt && row.lifecycle?.operation === 'schedule.clear') {
      receipts.push({ kind: 'clear_schedule', key, check: () => result(stream.changeDeployment(row, 'receipt')) });
    }
    if (row.canLaunch) add('launch', () => result(stream.launch(row)));
    if (row.canReadLaunchReceipt) receipts.push({ kind: 'launch', key, check: () => result(stream.launchReceipt(row)) });
    for (const kind of ['suspend', 'resume'] as const) {
      const op = `deployment.${kind}` as const;
      if (row.lifecycleActions.includes(op)) add(kind, () => result(stream.changeDeployment(row, op)));
      if (row.canReadLifecycleReceipt && row.lifecycle?.operation === op) {
        receipts.push({ kind, key, check: () => result(stream.changeDeployment(row, 'receipt')) });
      }
    }
    // A positive relay acknowledgement can still mean pending.
    async function revoke(check: boolean): Promise<Outcome> {
      if (!row || !await (check ? stream.receipt(row) : stream.revoke(row))) return 'unconfirmed';
      const current = latestServerReads(inbox.getState()).get(row.binding)?.snapshot.deployments
        .find(d => d.deployment_id === row.deploymentId && d.mandate_id === row.mandateId);
      return current?.localRevocation === 'applied' || current?.revocation === 'applied' ? 'confirmed' : 'unconfirmed';
    }
    if (row.canRevoke) add('revoke', () => revoke(false));
    if (row.canReadRevocationReceipt) receipts.push({ kind: 'revoke', key, check: () => revoke(true) });
  }
  if (run && !run.offline && !run.refreshing) {
    const key = JSON.stringify([run.binding, run.runId, run.deploymentId, run.version, run.label,
      run.serverLabel, run.status, run.control?.operation_id]);
    if (run.canStop && fresh) commands.push({ kind: 'stop', key, label: run.label, version: run.version,
      server: run.serverLabel, runId: run.runId, perform: () => result(stream.stop(run)) });
    if (run.canReadControl) receipts.push({ kind: 'stop', key, check: () => result(stream.controlReceipt(run)) });
  }
  return { commands, receipts };
}
