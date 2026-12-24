import { expect, it } from 'bun:test';
import { humanFixture030 } from '../components/agsdl/HumanRequests030.test-fixtures';
import type { OperateRunFacts } from '../types/generated/ipc';
import { inspectionFixture030 } from './agsdl/runInspection030.testSupport';
import type { OperateRunInput } from './operateInboxModel';
import { createRunAttentionObserver } from './runAttentionEvents';

const facts: OperateRunFacts = {
  opened: false, startedAtMs: 100, finishedAtMs: null, stoppedByUser: false, failedInstanceIds: [], threads: [],
};
const run: OperateRunInput = {
  scope: inspectionFixture030().state.scope, location: { kind: 'local' }, systemLabel: 'Articles', runName: 'October review',
  status: 'active', facts, threads: [], unlinkedRequests: [], stale: false,
};
const approval = (openedAtMs: string) => humanFixture030({ content: { kind: 'actionApproval', title: 'Publish?', actionJson: '{}' },
  clock: { kind: 'available', value: { openedAtMs, observedAtMs: openedAtMs, timeoutMs: null, works: [] } } });
const kinds = (result: { fresh: { kind: string }[] }) => result.fresh.map(event => event.kind);

it('announces a request once, then the end of the run', () => {
  const observe = createRunAttentionObserver(200);
  const waiting = { ...run, unlinkedRequests: [approval('250')] };
  expect(observe([run], 210).fresh).toEqual([]);
  const first = observe([waiting], 260);
  expect(first.fresh).toMatchObject([{ kind: 'approval', title: 'Publish?', systemLabel: 'Articles' }]);
  // The same request moves to its thread once the run has been read in full.
  const linked = { ...run, threads: [{ instanceId: 'w', agentId: 'w', agentLabel: 'W', requests: waiting.unlinkedRequests }] };
  const second = observe([linked], 270);
  expect(second.fresh).toEqual([]);
  expect(second.activeKeys).toEqual(first.activeKeys);
  const ended = observe([{ ...run, status: 'succeeded', facts: { ...facts, finishedAtMs: 300 } }], 310);
  expect(kinds(ended)).toEqual(['succeeded']);
  expect(ended.activeKeys.size).toBe(1);
  expect(observe([{ ...run, status: 'succeeded', facts: { ...facts, finishedAtMs: 300, opened: true } }], 320).activeKeys.size).toBe(0);
});

it('stays quiet about what was waiting before Macro opened and about runs the user stopped', () => {
  const observe = createRunAttentionObserver(200);
  const finished = (status: OperateRunInput['status'], finishedAtMs: number) => [{ ...run, status, facts: { ...facts, finishedAtMs } }];
  expect(observe([{ ...run, unlinkedRequests: [approval('150')] }], 210).fresh).toEqual([]);
  expect(createRunAttentionObserver(200)(finished('failed', 150), 210).fresh).toEqual([]);
  expect(kinds(createRunAttentionObserver(200)(finished('failed', 205), 210))).toEqual(['failed']);
  expect(createRunAttentionObserver(200)(finished('terminated', 205), 210).fresh).toEqual([]);
});
