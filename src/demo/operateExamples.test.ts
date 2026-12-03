import { expect, test } from 'bun:test';
import { createRunInspectionAccess030, type RunReadTransport030 } from '../services/agsdl/runAccess030';
import { projectViewer } from '../services/agsdl/viewer';
import { operateRunStatus, snoozeState, workflowHumanInstances030 } from '../services/operateInboxModel';
import type { ArchiveRunRecord } from '../services/ipc/architectLaunch';
import type { BlueprintVersion } from '../services/ipc/architectLibrary';
import type { ScheduledLaunch } from '../services/ipc/architectSchedule';
import { createDemoRuntime } from './runtime';

test('Operate loads each demo run through the production read adapter and its saved blueprint', async () => {
  const { invoke } = createDemoRuntime(undefined, { architect: true });
  const transport: RunReadTransport030 = {
    listExecutionRuns030: request => invoke('execution_list_runs030', { request }) as ReturnType<RunReadTransport030['listExecutionRuns030']>,
    readExecutionSnapshot030: systemStartId => invoke('execution_read_snapshot', { systemStartId }) as ReturnType<RunReadTransport030['readExecutionSnapshot030']>,
    readExecutionRuntimeProjection030: scope => invoke('execution_read_runtime_projection030', { scope }) as ReturnType<RunReadTransport030['readExecutionRuntimeProjection030']>,
    readExecutionHumans030: scope => invoke('execution_read_humans030', { scope }) as ReturnType<RunReadTransport030['readExecutionHumans030']>,
    readExecutionIntentsVersioned: async () => [],
    readExecutionRunCorrelation030: (scope, systemStartId) => invoke('execution_read_run_correlation030', { scope, systemStartId }) as ReturnType<RunReadTransport030['readExecutionRunCorrelation030']>,
  };
  const records = await invoke('architect_launch_run_systems') as ArchiveRunRecord[];
  expect(records).toHaveLength(7);
  const statuses = new Set<string>();
  const humanRequests = new Set<string>();
  let snoozedThreads = 0;
  for (const record of records) {
    const access = createRunInspectionAccess030({ owner: record.owner, conversationId: record.owner.planId }, transport);
    await access.refreshCatalog?.();
    const read = access.getSnapshot().runs[record.systemStartId];
    expect(read).toMatchObject({ kind: 'ready' });
    if (read.kind !== 'ready') throw new Error('Demo run could not be read');
    const inspection = read.value;
    const { state, capture } = inspection;
    const version = await invoke('architect_get_version', { key: record.version }) as BlueprintVersion;
    expect(capture.authoredSource).toBe(version.document.source);
    const cards = projectViewer(capture.authoredSource).graphs.flatMap(graph => graph.cards);
    if (state.occurrences.kind !== 'ready' || state.humans.kind !== 'ready') throw new Error('Missing demo run projection');
    for (const { activation } of state.occurrences.value) {
      expect(cards.some(card => card.path === `/flow/steps/${activation.step?.[0]}`)).toBe(true);
    }
    for (const request of state.humans.value) {
      humanRequests.add(request.content.kind);
      if (request.content.kind === 'question') expect([...workflowHumanInstances030(inspection, request)]).toEqual(['thread-writer']);
    }
    snoozedThreads += inspection.inbox?.threads.filter(thread => snoozeState(thread, Date.now()) === 'snoozed').length ?? 0;
    statuses.add(operateRunStatus(state.verdict, state.physicalPending, state.stopping, false, state.paused));
  }
  expect(statuses).toEqual(new Set(['active', 'paused', 'succeeded', 'failed']));
  expect(humanRequests).toEqual(new Set(['flowChoice', 'question']));
  expect(snoozedThreads).toBe(1);

  const schedules = await invoke('architect_schedule_list') as ScheduledLaunch[];
  expect(schedules).toHaveLength(1);
  expect(await invoke('architect_get_version', { key: schedules[0].version })).toMatchObject(schedules[0].version);
});
