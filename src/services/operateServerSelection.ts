import type { Binding, OperateServerRow } from './operateServerInbox';

// Keep only the address in the workspace. Each render must find the content
// again in the current, authorized inventory, independently of local filters.
export type ServerTarget = { binding: Binding } & (
  | { kind: 'deployment'; deploymentId: string; minimumRevision: number }
  | { kind: 'run'; runId: string }
  | { kind: 'request'; runId: string; requestId: string; threadId: string }
  | { kind: 'receipt'; operationId: string }
);

export function sameServerBinding(a: Binding, b: Binding) {
  return a.origin === b.origin && a.account_id === b.account_id && a.instance_id === b.instance_id
    && a.space_id === b.space_id && a.session_id === b.session_id && a.device_id === b.device_id
    && a.generation === b.generation;
}

export function serverTarget(row: OperateServerRow): ServerTarget {
  const binding = { ...row.binding };
  switch (row.kind) {
    case 'deployment': return { binding, kind: row.kind, deploymentId: row.deploymentId, minimumRevision: row.revision };
    case 'run': return { binding, kind: row.kind, runId: row.runId };
    case 'request': return { binding, kind: row.kind, runId: row.runId, requestId: row.requestId, threadId: row.threadId };
    case 'receipt': return { binding, kind: row.kind, operationId: row.control.operation_id };
  }
}

export function selectedServerRow(rows: readonly OperateServerRow[], target: ServerTarget) {
  const scoped = rows.filter(row => sameServerBinding(target.binding, row.binding));
  switch (target.kind) {
    case 'deployment':
      return scoped.find(row => row.kind === 'deployment' && row.deploymentId === target.deploymentId
        && row.revision >= target.minimumRevision);
    case 'run': return scoped.find(row => row.kind === 'run' && row.runId === target.runId);
    case 'receipt': return scoped.find(row => row.kind === 'receipt' && row.control.operation_id === target.operationId);
    case 'request':
      // Answered requests disappear. Keep an outstanding receipt accessible
      // before falling back to the authorized run, never to another question.
      return scoped.find(row => row.kind === 'request' && row.runId === target.runId
        && row.threadId === target.threadId && row.requestId === target.requestId)
        ?? scoped.find(row => row.kind === 'receipt' && row.control.run_id === target.runId
          && row.control.request_id === target.requestId && row.control.state !== 'applied')
        ?? scoped.find(row => row.kind === 'run' && row.runId === target.runId);
  }
}
