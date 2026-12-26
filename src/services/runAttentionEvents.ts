import {
  operateRunKey, selectOperateInbox, type HiddenOperateAgents, type OperateAttentionRow, type OperateRunInput, type OperateRunTarget,
} from './operateInboxModel';

export const RUN_ATTENTION_KEY_PREFIX = 'operate-run:';

export interface RunAttentionEvent {
  key: string;
  kind: 'approval' | 'question' | 'succeeded' | 'failed' | 'interrupted';
  systemLabel: string;
  runLabel: string;
  title: string | null;
  target: OperateRunTarget;
  requestId?: string;
}

function toEvent(row: OperateAttentionRow): RunAttentionEvent | null {
  const run = row.kind === 'thread' ? row : row.run;
  const base = { systemLabel: run.systemLabel, runLabel: run.runLabel,
    target: { location: run.location, scope: run.scope, conversationId: run.conversationId } };
  if (row.requestId && (row.reason === 'approval' || row.reason === 'question')) {
    return { ...base, key: `${RUN_ATTENTION_KEY_PREFIX}request:${row.requestId}`, kind: row.reason,
      title: row.request?.title ?? null, requestId: row.requestId };
  }
  if (row.kind !== 'runAttention' || row.reason !== 'finished') return null;
  const { status, key } = row.run;
  // The user who stops a run already knows it ended.
  if (status !== 'succeeded' && status !== 'failed' && status !== 'interrupted') return null;
  return { ...base, key: `${RUN_ATTENTION_KEY_PREFIX}finished:${key}`, kind: status, title: null };
}

/**
 * Tells which runs newly need the user. What was already waiting when Macro
 * opened is listed in Operate and never announced again.
 */
export function createRunAttentionObserver(sinceMs: number) {
  const seen = new Set<string>();
  const observedRuns = new Set<string>();

  const isNew = (event: RunAttentionEvent, run: OperateRunInput | undefined) => {
    if (!run || seen.has(event.key)) return false;
    if (observedRuns.has(operateRunKey(run)) || (run.facts?.startedAtMs ?? -1) >= sinceMs) return true;
    if (!event.requestId) return (run.facts?.finishedAtMs ?? -1) >= sinceMs;
    const request = [...run.threads.flatMap(thread => thread.requests), ...run.unlinkedRequests].find(item => item.id === event.requestId);
    return request?.clock.kind === 'available' && Number(request.clock.value.openedAtMs) >= sinceMs;
  };

  return (runs: readonly OperateRunInput[], nowMs: number, hiddenAgents?: HiddenOperateAgents) => {
    const byKey = new Map(runs.map(run => [operateRunKey(run), run]));
    const active = selectOperateInbox(runs, {}, nowMs, hiddenAgents).attention.flatMap(row => toEvent(row) ?? []);
    const fresh = active.filter(event => isNew(event, byKey.get(operateRunKey({ location: event.target.location!, scope: event.target.scope }))));
    active.forEach(event => seen.add(event.key));
    byKey.forEach((_, key) => observedRuns.add(key));
    return { fresh, activeKeys: new Set(active.map(event => event.key)) };
  };
}
