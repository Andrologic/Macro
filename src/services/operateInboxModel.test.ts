import { expect, it } from 'bun:test';
import { humanFixture030 } from '../components/agsdl/HumanRequests030.test-fixtures';
import type { OperateRunFacts, OperateThreadFacts } from '../types/generated/ipc';
import { humanFixture030 as mappedHuman, inspectionFixture030, ready } from './agsdl/runInspection030.testSupport';
import {
  isOperateRequestSnoozed, operateAttentionTier, operateRequestSummary, operateRunStatus, operateSnoozeDeadlineWarning,
  selectOperateInbox, type OperateRunInput,
} from './operateInboxModel';

const scope = inspectionFixture030().state.scope;
const facts: OperateRunFacts = {
  opened: false, startedAtMs: 100, finishedAtMs: null, stoppedByUser: false, failedInstanceIds: [], threads: [],
};
const thread = { instanceId: 'writer-1', agentId: 'writer', agentLabel: 'Rédacteur', requests: [] };
const run: OperateRunInput = {
  scope, location: { kind: 'local' }, systemLabel: 'Articles', runName: 'October review', status: 'active',
  facts, threads: [thread], unlinkedRequests: [], stale: false,
};
const now = 150;
const question = humanFixture030({ content: { kind: 'question', question: '?', expectedResponse: '',
  answerContract: { kind: 'unavailable', gap: 'question-validator' } } });

it('shows open requests, failures and terminal unread runs, but treats ordinary agent completion as run activity', () => {
  expect(selectOperateInbox([run], {}, now).attention).toEqual([]);
  const needsAttention: OperateRunInput = { ...run, threads: [{ ...thread, requests: [question] },
    { ...thread, instanceId: 'other', reason: 'error' }] };
  expect(selectOperateInbox([needsAttention], {}, now).attention.map(item => item.reason)).toEqual(['question', 'error']);
  expect(selectOperateInbox([{ ...needsAttention, threads: [thread] }], {}, now).attention).toEqual([]);
  const finished: OperateRunInput = { ...run, status: 'succeeded', facts: { ...facts, finishedAtMs: 130 } };
  const unread = selectOperateInbox([finished], {}, now);
  expect(unread.attention).toMatchObject([{ kind: 'runAttention', reason: 'finished', elapsedMs: 20 }]);
  expect(unread.finished[0]?.unopened).toBe(true);
  expect(selectOperateInbox([{ ...finished, facts: { ...finished.facts!, opened: true } }], {}, now).attention).toEqual([]);
  expect(unread.scheduled).toEqual([]);
});

it('scopes a search to one capture and preserves the other choices when names repeat', () => {
  const other: OperateRunInput = { ...run, scope: { ...scope, snapshotId: 'other-snapshot' },
    threads: [{ ...thread, agentLabel: 'Correction', requests: [question] }] };
  const runs = [run, other];
  const options = selectOperateInbox(runs, {}, now).executions;
  expect(options).toHaveLength(2);
  expect(options[0].key).not.toBe(options[1].key);
  const filtered = selectOperateInbox(runs, { runKey: options[0].key, query: 'Correction' }, now);
  expect(filtered.executions).toEqual(options);
  expect(filtered.active).toEqual([]);
  expect(filtered.attention).toEqual([]);
  const switched = selectOperateInbox(runs, { runKey: options[1].key, query: 'Correction' }, now);
  expect(switched.active.map(item => item.key)).toEqual([options[1].key]);
  expect(switched.attention).toHaveLength(1);
});

it('filters by system and accent-insensitive names while preserving hidden attention', () => {
  const hidden = () => new Set([thread.agentId]);
  const input = { ...run, threads: [{ ...thread, requests: [question] }] };
  const hits = selectOperateInbox([input], { query: ' REDACTEUR ' }, now, hidden);
  expect(hits.attention).toMatchObject([{ kind: 'thread', hidden: true }]);
  expect(hits.active).toEqual([]);
  const visible = selectOperateInbox([input], { query: 'october', showHidden: true }, now, hidden);
  expect(visible.active[0]?.threads).toMatchObject([{ hidden: true }]);
  expect(selectOperateInbox([input], { systemId: 'another' }, now).active).toEqual([]);
  expect(selectOperateInbox([input], { systemId: scope.source.owner.planId }, now).active).toHaveLength(1);
  expect(selectOperateInbox([input], { query: 'absent' }, now).attention).toEqual([]);
});

it('suppresses attention during a snooze and restores it on activity or expiry', () => {
  const saved: OperateThreadFacts = {
    instanceId: thread.instanceId, activity: 10, activityAtMs: 120,
    snoozedAtActivity: 10, snoozeUntilMs: 190, snoozedForRequest: true,
  };
  const approval = humanFixture030({ content: { kind: 'actionApproval', title: 'Apply?', actionJson: '{}' },
    clock: { kind: 'available', value: { openedAtMs: '100', observedAtMs: '105', timeoutMs: '75', works: [] } } });
  const input = { ...run, facts: { ...facts, threads: [saved] }, threads: [{ ...thread, requests: [approval] }] };
  const reported = selectOperateInbox([input], {}, now);
  expect(reported.attention).toEqual([]);
  expect(reported.snoozed).toHaveLength(1);
  expect(operateSnoozeDeadlineWarning(reported.snoozed[0], 190)).toBe(175);
  expect(operateSnoozeDeadlineWarning(reported.snoozed[0], 170)).toBeNull();
  const delayed = selectOperateInbox([input], {}, 165);
  expect(operateSnoozeDeadlineWarning(delayed.snoozed[0], 176)).toBe(175);
  expect(selectOperateInbox([input], {}, 190).attention.map(item => item.reason)).toEqual(['approval']);
  const woke = { ...input, facts: { ...facts, threads: [{ ...saved, activity: 11 }] } };
  expect(selectOperateInbox([woke], {}, now).attention.map(item => item.reason)).toEqual(['approval']);
  expect(selectOperateInbox([{ ...woke, threads: [thread] }], {}, now).attention).toEqual([]);
  const idle = { ...woke, threads: [thread], facts: { ...facts, threads: [{ ...saved, activity: 11, snoozedForRequest: false }] } };
  expect(selectOperateInbox([idle], {}, now).attention.map(item => item.reason)).toEqual(['activity']);
  expect(selectOperateInbox([{ ...idle, facts: { ...facts, threads: [{ ...saved, snoozedForRequest: false }] } }], {}, 190)
    .attention.map(item => item.reason)).toEqual(['snoozeElapsed']);
});

it('suppresses notifications only for mapped, effectively snoozed threads', () => {
  const base = inspectionFixture030();
  const instanceId = base.state.instances[0].id;
  const occurrence = base.state.occurrences.kind === 'ready' ? base.state.occurrences.value[0] : null;
  if (!occurrence) throw new Error('Missing activation');
  const run = { ...base, state: { ...base.state, occurrences: ready([{ ...occurrence,
    activation: { ...occurrence.activation, instanceId } }]) } };
  const mapped = mappedHuman(run);
  const request = { ...mapped, occurrences: [{ workId: mapped.workIds[0],
    activation: { kind: 'available' as const, scope: run.state.scope, activationId: occurrence.activation.id } }] };
  const snoozed = { ...run, inbox: { ...facts, threads: [{ instanceId, activity: 1, activityAtMs: 100,
    snoozeUntilMs: 200, snoozedAtActivity: 1, snoozedForRequest: true }] } };
  expect(isOperateRequestSnoozed(snoozed, request, 150)).toBe(true);
  expect(isOperateRequestSnoozed(snoozed, request, 200)).toBe(false);
  expect(isOperateRequestSnoozed(snoozed, { ...request, occurrences: [] }, 150)).toBe(false);
});

it('sorts recent work first and requires native Stop plus physical completion to report termination', () => {
  const newer = { ...run, scope: { ...scope, systemStartId: 'new' }, facts: { ...facts, startedAtMs: 140 } };
  expect(selectOperateInbox([run, newer], {}, now).active.map(item => item.startedAtMs)).toEqual([140, 100]);
  expect(operateRunStatus(null, '1', true, true)).toBe('stopping');
  expect(operateRunStatus('cancelled', '1', true, true)).toBe('stopping');
  expect(operateRunStatus('cancelled', '0', true, true)).toBe('terminated');
  expect(operateRunStatus('cancelled', '0', false, false)).toBe('failed');
  expect(operateRunStatus('failed', '0', false, true)).toBe('failed');
});

const approvalWith = (id: string, title: string, timeoutMs: string | null) => humanFixture030({ id, content: { kind: 'actionApproval', title, actionJson: '{}' },
  clock: { kind: 'available', value: { openedAtMs: '100', observedAtMs: '105', timeoutMs, works: [] } } });

it('keeps only request titles the engine attested, on one readable line', () => {
  expect(operateRequestSummary(approvalWith('a', '  Apply\n the   patch?  ', null))).toEqual({ kind: 'actionApproval', title: 'Apply the patch?' });
  expect(operateRequestSummary(approvalWith('a', '   ', null))).toEqual({ kind: 'actionApproval', title: null });
  expect(operateRequestSummary(question)).toEqual({ kind: 'question', title: '?' });
  expect(operateRequestSummary(humanFixture030({ content: { kind: 'plan', plan: '# Steps\n1. Do it' } }))).toEqual({ kind: 'plan', title: null });
  expect(operateRequestSummary(humanFixture030({ content: { kind: 'question', question: 'x'.repeat(500), expectedResponse: '',
    answerContract: { kind: 'unavailable', gap: 'question-validator' } } })).title).toHaveLength(200);
});

it('orders À traiter by gesture: requests by deadline, then failures, then results and reminders', () => {
  const failedRun: OperateRunInput = { ...run, scope: { ...scope, systemStartId: 'failed' }, status: 'failed', facts: { ...facts, finishedAtMs: 140 } };
  const doneRun: OperateRunInput = { ...run, scope: { ...scope, systemStartId: 'done' }, status: 'succeeded', facts: { ...facts, finishedAtMs: 149 } };
  const asking: OperateRunInput = { ...run, scope: { ...scope, systemStartId: 'asking' }, facts: { ...facts, startedAtMs: 10 },
    threads: [{ ...thread, requests: [question] }, { ...thread, instanceId: 'late', requests: [approvalWith('late', 'Later', '900')] },
      { ...thread, instanceId: 'soon', requests: [approvalWith('soon', 'Sooner', '50')] },
      { ...thread, instanceId: 'broken', reason: 'error' }] };
  const { attention } = selectOperateInbox([doneRun, failedRun, asking], {}, now);
  expect(attention.map(item => [operateAttentionTier(item), item.kind === 'thread' ? item.request?.title ?? item.reason : item.reason]))
    .toEqual([[0, 'Sooner'], [0, 'Later'], [0, '?'], [1, 'finished'], [1, 'error'], [2, 'finished']]);
  expect(attention.map(item => item.kind === 'runAttention' ? item.run.status : undefined).filter(Boolean)).toEqual(['failed', 'succeeded']);
});

it('puts the request expiring first on a thread that holds several, and carries its deadline', () => {
  const input = { ...run, threads: [{ ...thread, requests: [question, approvalWith('later', 'Later', '900'), approvalWith('sooner', 'Sooner', '50')] }] };
  const [item] = selectOperateInbox([input], {}, now).attention;
  expect(item).toMatchObject({ kind: 'thread', reason: 'approval', requestId: 'sooner', request: { title: 'Sooner' }, responseDeadlineMs: 150 });
});

it('keeps unlinked requests in one conversation and prioritizes the nearest deadline', () => {
  const later = approvalWith('later', 'Later', '900');
  const earlier = approvalWith('earlier', 'Earlier', '50');
  const input = { ...run, unlinkedRequests: [question, later, earlier] };
  const { attention } = selectOperateInbox([input], {}, now);
  expect(attention).toMatchObject([{ kind: 'runAttention', requestId: 'earlier', responseDeadlineMs: 150 }]);
  expect(selectOperateInbox([{ ...input, unlinkedRequests: [question, later] }], {}, now).attention[0].key).toBe(attention[0].key);
});

it('finds a conversation by request text whether it belongs to an agent or the run', () => {
  const input = {
    ...run,
    threads: [{ ...thread, requests: [approvalWith('linked', 'Vérifier la facture', null)] }],
    unlinkedRequests: [approvalWith('floating', 'Vérifier le bilan', null)],
  };
  expect(selectOperateInbox([input], { query: 'verifier la facture' }, now).attention)
    .toMatchObject([{ kind: 'thread', requestId: 'linked' }]);
  expect(selectOperateInbox([input], { query: 'verifier le bilan' }, now).attention)
    .toMatchObject([{ kind: 'runAttention', requestId: 'floating' }]);
});

it('counts open requests of a running run apart from its status, and none once it ended', () => {
  const unlinked = approvalWith('floating', 'Unlinked', '50');
  const waiting = { ...run, threads: [{ ...thread, requests: [question] }, { ...thread, instanceId: 'b', requests: [question] }], unlinkedRequests: [unlinked] };
  const [paused] = selectOperateInbox([{ ...waiting, status: 'paused' }], {}, now).active;
  expect(paused).toMatchObject({ status: 'paused', waitingRequests: 2 });
  expect(selectOperateInbox([{ ...waiting, status: 'active', threads: [thread] }], {}, now).active[0].waitingRequests).toBe(1);
  expect(selectOperateInbox([{ ...run, status: 'active' }], {}, now).active[0].waitingRequests).toBe(0);
  expect(selectOperateInbox([{ ...waiting, status: 'failed' }], {}, now).finished[0].waitingRequests).toBe(0);
  const floating = selectOperateInbox([waiting], {}, now).attention.find(item => item.kind === 'runAttention');
  expect(floating).toMatchObject({ reason: 'approval', requestId: 'floating', request: { title: 'Unlinked' }, responseDeadlineMs: 150 });
});

it('keeps two runs of the same system and the same agent apart by their own names', () => {
  const second = { ...run, scope: { ...scope, systemStartId: 'second' }, runName: 'November review', threads: [{ ...thread, requests: [question] }] };
  const first = { ...run, threads: [{ ...thread, requests: [question] }] };
  const { attention, active } = selectOperateInbox([first, second], {}, now);
  expect(attention.map(item => item.kind === 'thread' ? [item.systemLabel, item.runLabel, item.agentLabel] : null)).toEqual([
    ['Articles', 'October review', 'Rédacteur'], ['Articles', 'November review', 'Rédacteur']]);
  expect(new Set(active.map(item => item.key)).size).toBe(2);
});
