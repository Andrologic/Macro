import type { OperateServerConnection } from '../../stores/useMacroServerStore';
import { latestServerReads, selectOperateServerRows, type OperateServerRow } from '../operateServerInbox';
import { selectedServerRow, type ServerTarget } from '../operateServerSelection';
import type { DetailCursor } from '../operateRunDetail';
import type { TaskSnapshot } from './task';
import { freshControls } from '../operateControls';
import { serverActions } from './serverActions';

type Run = Extract<OperateServerRow, { kind: 'run' }>;

async function report(connection: OperateServerConnection, row: Run) {
  if (!row.canReadDetail) return row.reportSummary ? { text: row.reportSummary, partial: true } : undefined;
  let cursor: DetailCursor | null = null;
  let text = '';
  for (let page = 0; page < 8; page++) {
    const result = await connection.stream.readDetail(row, cursor);
    if (result.state !== 'ready') return;
    for (const part of result.page.parts) {
      // Only report text may enter the model. Never forward human decisions or answers.
      if (part.section !== 'report' || part.request) return text ? { text, partial: false } : undefined;
      if (part.redacted) return;
      text += part.text;
      if (text.length > 16000) return { text: text.slice(0, 16000), partial: true };
    }
    cursor = result.page.next;
    if (!cursor) return text ? { text, partial: false } : undefined;
  }
  return text ? { text, partial: true } : undefined;
}

export function serverTask(connection: OperateServerConnection, target: ServerTarget, now = Date.now()): TaskSnapshot | undefined {
  const inbox = connection.inbox.getState();
  const rows = selectOperateServerRows(inbox, {}, now);
  const selected = selectedServerRow(rows, target);
  if (!selected || selected.kind === 'receipt') return;
  const read = latestServerReads(inbox).get(selected.binding);
  if (!read || read.snapshot.rights.state !== 'granted') return;
  const { origin, account_id, instance_id, space_id } = selected.binding;
  const focus = selected.kind === 'deployment' ? undefined : selected.runId;
  const deploymentId = selected.deploymentId;
  const deployment = rows.find((row): row is Extract<OperateServerRow, { kind: 'deployment' }> =>
    row.kind === 'deployment' && row.binding === selected.binding && row.deploymentId === deploymentId);
  const related = rows.filter((item): item is Run => item.kind === 'run' && item.binding === selected.binding &&
    (deploymentId ? item.deploymentId === deploymentId : item.runId === focus));
  related.sort((a, b) => (b.startedAtMs ?? 0) - (a.startedAtMs ?? 0));
  const scope = JSON.stringify(['server', origin, account_id, instance_id, space_id,
    deploymentId ? ['deployment', deploymentId] : ['run', focus],
    // Previously read content must not be shown under reduced rights.
    [...read.snapshot.rights.permissions].sort(), !!read.canReadDetail]);
  return {
    ...serverActions(connection, deployment, related.find(run => run.runId === (focus ?? deployment?.activeRun?.id)), now),
    mandate: deployment?.mandate,
    schedule: deployment && (deployment.schedule ? { ...deployment.schedule, departure: deployment.departure } : null),
    launch: deployment?.launch && { state: deployment.launch.state, runId: deployment.launch.runId },
    scope, focus, state: selected.kind === 'deployment' ? selected.state : selected.kind === 'run' ? selected.status : selected.reason,
    offline: selected.offline, observedAtMs: selected.observedAtMs, truncated: read.snapshot.runsTruncated,
    stale: !freshControls(selected.observedAtMs, now),
    runs: related.map(({ runId, status, startedAtMs, version, reportSummary }) =>
      ({ id: runId, status, startedAtMs, version, summary: reportSummary })),
    async report(id) {
      const row = related.find(run => run.runId === id);
      if (!row || row.offline) return;
      const value = await report(connection, row);
      const latest = serverTask(connection, target);
      return latest?.scope === scope && !latest.offline && latest.runs.some(run => run.id === id) ? value : undefined;
    },
  };
}
