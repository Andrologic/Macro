import {
  isFinishedOperateRun, operateRequestSummary, operateRunKey, selectOperateInbox, snoozeState,
  type HiddenOperateAgents, type OperateRunInput, type OperateRunTarget,
} from './operateInboxModel';

export const RUN_ATTENTION_KEY_PREFIX = 'operate-run:';

export interface RunAttentionEvent {
  key: string;
  kind: 'approval' | 'question' | 'succeeded' | 'failed' | 'interrupted' | 'thread-error' | 'thread-interrupted';
  systemLabel: string;
  runLabel: string;
  title: string | null;
  target: OperateRunTarget;
  requestId?: string;
  instanceId?: string;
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
    if (!event.requestId) return !event.kind.startsWith('thread-') && (run.facts?.finishedAtMs ?? -1) >= sinceMs;
    return [...run.threads.flatMap(thread => thread.requests), ...run.unlinkedRequests].some(request =>
      request.id === event.requestId && request.clock.kind === 'available' && Number(request.clock.value.openedAtMs) >= sinceMs);
  };

  return (runs: readonly OperateRunInput[], nowMs: number, hiddenAgents?: HiddenOperateAgents) => {
    const byKey = new Map(runs.map(run => [operateRunKey(run), run]));
    const inbox = selectOperateInbox(runs, {}, nowMs, hiddenAgents);
    const events = new Map<string, RunAttentionEvent>();
    const snoozedKeys = new Set<string>();
    for (const row of inbox.active) {
      const run = byKey.get(row.key);
      if (!run || isFinishedOperateRun(run.status)) continue;
      const base = { systemLabel: row.systemLabel, runLabel: row.runLabel,
        target: { location: row.location, scope: row.scope, conversationId: row.conversationId } };
      const addRequest = (request: OperateRunInput['unlinkedRequests'][number], snoozed = false) => {
        if (request.state.kind !== 'open') return;
        const key = `${RUN_ATTENTION_KEY_PREFIX}request:${JSON.stringify([row.key, request.id])}`;
        if (snoozed) { snoozedKeys.add(key); return; }
        events.set(key, { ...base, key, kind: request.content.kind === 'question' ? 'question' : 'approval',
          title: operateRequestSummary(request).title, requestId: request.id });
      };
      run.unlinkedRequests.forEach(request => addRequest(request));
      for (const thread of run.threads) {
        const facts = run.facts?.threads.find(item => item.instanceId === thread.instanceId);
        const snoozed = snoozeState(facts, nowMs) === 'snoozed';
        thread.requests.forEach(request => addRequest(request, snoozed));
        if (thread.reason) {
          const key = `${RUN_ATTENTION_KEY_PREFIX}thread:${JSON.stringify([row.key, thread.instanceId, thread.reason])}`;
          if (snoozed) { snoozedKeys.add(key); continue; }
          events.set(key, { ...base, key, kind: `thread-${thread.reason}`, title: null, instanceId: thread.instanceId });
        }
      }
    }
    for (const row of inbox.attention) {
      if (row.kind !== 'runAttention' || row.reason !== 'finished') continue;
      const { status, key } = row.run;
      // The user who stops a run already knows it ended.
      if (status !== 'succeeded' && status !== 'failed' && status !== 'interrupted') continue;
      const event: RunAttentionEvent = { key: `${RUN_ATTENTION_KEY_PREFIX}finished:${key}`, kind: status,
        systemLabel: row.run.systemLabel, runLabel: row.run.runLabel, title: null,
        target: { location: row.run.location, scope: row.run.scope, conversationId: row.run.conversationId } };
      events.set(event.key, event);
    }
    const active = [...events.values()];
    const fresh = active.filter(event => isNew(event, byKey.get(operateRunKey({ location: event.target.location!, scope: event.target.scope }))));
    // A thread can become blocked again after recovering or waking from snooze.
    for (const key of seen) {
      if (key.startsWith(`${RUN_ATTENTION_KEY_PREFIX}thread:`) && !events.has(key)) seen.delete(key);
    }
    active.forEach(event => seen.add(event.key));
    byKey.forEach((_, key) => observedRuns.add(key));
    return { fresh, activeKeys: new Set([...events.keys(), ...snoozedKeys]) };
  };
}
