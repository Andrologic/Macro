import { expect, test } from 'bun:test';
import { createRunInspectionAccess030, type RunReadTransport030 } from '../services/agsdl/runAccess030';
import { projectViewer } from '../services/agsdl/viewer';
import { operateRunStatus, snoozeState, workflowHumanInstances030 } from '../services/operateInboxModel';
import type { ArchiveRunRecord } from '../services/ipc/architectLaunch';
import type { BlueprintVersion } from '../services/ipc/architectLibrary';
import type { ScheduledLaunch } from '../services/ipc/architectSchedule';
import type { EngineSourceRevision, HumanPage030, PublicSnapshot, RunPage030, RuntimeProjectionPage030 } from '../types/generated/ipc';
import { inspectCatalogue } from './scenarioResults';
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
  expect(records).toHaveLength(9);
  expect(await invoke('workspace_list_tasks')).toMatchObject({ tasks: [] });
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
      if (request.content.kind === 'question') {
        expect(workflowHumanInstances030(inspection, request).size).toBe(1);
      }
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

test('keeps free messages scoped to one available agent and deduplicates retries', async () => {
  const { invoke } = createDemoRuntime(undefined, { architect: true });
  const { identity, source } = await invoke('architect_launch_start', { request: {
    version: { blueprintId: 'support-desk', number: 1 }, configuration: { workingFolder: null }, name: 'Accueil',
  } }) as { identity: { systemStartId: string; snapshotId: string }; source: EngineSourceRevision };
  const scope = { ...identity, source };
  const read = () => invoke('execution_read_runtime_projection030', { scope }) as Promise<RuntimeProjectionPage030>;
  const request = { scope, agentName: 'returns', instance: null, deliveryId: 'first', delivery: 'queue', messageJson: '{"prompt":"Une demande de retour"}' };
  const before = await read();
  expect(before.verdict).toBeNull();
  expect(before.items.map(item => item.value.id)).toEqual(['thread-orders', 'thread-returns']);
  const receipt = await invoke('execution_deliver030', { request });
  expect(await invoke('execution_deliver030', { request })).toEqual(receipt);
  await expect(invoke('execution_deliver030', { request: { ...request, agentName: 'orders' } })).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(invoke('execution_deliver030', { request: { ...request, agentName: 'missing', deliveryId: 'next' } })).rejects.toMatchObject({ code: 'INPUT_CONSTRAINT' });
  const after = await read();
  expect(after.items.filter(item => item.kind === 'activation')).toMatchObject([
    { value: { instanceId: 'thread-returns', message: { messageJson: request.messageJson, sender: 'host' }, workText: expect.stringContaining('retour') } },
  ]);
  const send = async (agentName: string, deliveryId: string, prompt: string) => {
    await invoke('execution_deliver030', { request: { ...request, agentName, deliveryId, messageJson: JSON.stringify({ prompt }) } });
    return (await read()).items.at(-1);
  };
  expect(await send('returns', 'damage', 'La tasse est cassée.')).toMatchObject({ value: { workText: expect.stringContaining('emballage') } });
  const replacement = await send('returns', 'reference', 'MC-1043');
  expect(replacement).toMatchObject({ value: { workText: expect.stringContaining('photo') } });
  expect(await send('returns', 'cancel', 'Et pour MC-1042 ?')).toMatchObject({ value: { workText: expect.stringContaining('annulation') } });
  expect(await send('returns', 'second', 'MC-1043')).toMatchObject({ value: { workText: expect.stringContaining('Retourner cet article') } });
  expect(await send('orders', 'third', 'MC-1042')).toMatchObject({ value: { workText: expect.stringContaining('En préparation') } });
  expect(await send('returns', 'fourth', 'Elle est cassée')).toMatchObject({ value: { workText: expect.stringContaining('photo') } });
  await invoke('execution_control030', { request: { scope, requestId: 'pause', action: { kind: 'pauseRun' } } });
  await expect(invoke('execution_deliver030', { request: { ...request, deliveryId: 'next' } })).rejects.toMatchObject({ code: 'INPUT_CONSTRAINT' });
});

test('prepares, launches, controls and deletes a simulated run', async () => {
  const { invoke } = createDemoRuntime(undefined, { architect: true });
  const version = { blueprintId: 'brief', number: 1 };
  const configuration = { workingFolder: null };
  const launch = { version, configuration, startMessage: 'Livraison 2.4 à annoncer aux clients.', name: 'Essai', modelOverrides: {} };
  expect(await invoke('architect_launch_prepare', { version, configuration })).toMatchObject({
    version, startMessageRequired: true, blockers: [], workingFolderMode: 'perExecution',
  });
  await expect(invoke('architect_launch_start', { request: { ...launch, startMessage: '' } })).rejects.toMatchObject({ code: 'INPUT_CONSTRAINT' });
  const { identity, source } = await invoke('architect_launch_start', { request: launch }) as {
    identity: { systemStartId: string; snapshotId: string }; source: EngineSourceRevision;
  };
  const scope = { ...identity, source };
  const read = () => invoke('execution_read_runtime_projection030', { scope });
  await expect(invoke('execution_read_runtime_projection030', { scope: { ...scope, snapshotId: 'other' } })).rejects.toMatchObject({ code: 'SCOPE_INVALID' });
  expect(await read()).toMatchObject({ revision: '2', paused: false, verdict: null });
  await invoke('execution_control030', { request: { scope, requestId: 'pause', action: { kind: 'pauseRun' } } });
  expect(await read()).toMatchObject({ revision: '3', paused: true });
  await invoke('execution_control030', { request: { scope, requestId: 'resume', action: { kind: 'resumeRun' } } });
  expect(await read()).toMatchObject({ revision: '4', paused: false });
  await expect(invoke('execution_delete030', { scope })).rejects.toMatchObject({ code: 'CONFLICT' });
  await invoke('execution_stop', { request: { systemStartId: scope.systemStartId, requestId: 'stop' } });
  expect(await read()).toMatchObject({ verdict: 'cancelled', revision: '5' });
  await invoke('execution_delete030', { scope });
  await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('the automatic folder applies to manual launches and a one-off override leaves it intact', async () => {
  const { invoke } = createDemoRuntime(undefined, { architect: true });
  const version = { blueprintId: 'catalogue', number: 2 };
  const prepare = (workingFolder: string | null) => invoke('architect_launch_prepare', {
    version, configuration: { workingFolder }, automaticFolder: true,
  });
  expect(await prepare(null)).toMatchObject({
    automaticWorkingFolder: '/demo/Documents/Macro', workingFolderMode: 'atLaunch', blockers: [],
  });
  await invoke('architect_launch_set_automatic_folder', { folder: '/demo/luma' });
  expect(await prepare('/demo/helio')).toMatchObject({
    automaticWorkingFolder: '/demo/luma', configuration: { workingFolder: '/demo/helio' },
  });
  expect(await prepare(null)).toMatchObject({
    automaticWorkingFolder: '/demo/luma', configuration: { workingFolder: null },
  });
  expect(await invoke('architect_launch_set_automatic_folder', { folder: null })).toEqual({
    path: '/demo/Documents/Macro', custom: false,
  });
  expect(await invoke('architect_launch_prepare', { version, configuration: { workingFolder: null } })).toMatchObject({
    blockers: [{ code: 'workingFolderRequired' }],
  });
});

test('snoozes a question, validates the reply and preserves the resolution for inspection', async () => {
  const { invoke } = createDemoRuntime(undefined, { architect: true });
  const systemStartId = 'demo-run-brief-question';
  const capture = await invoke('execution_read_snapshot', { systemStartId }) as PublicSnapshot;
  const scope = { systemStartId, source: capture.source };
  const page = await invoke('execution_read_humans030', { scope }) as HumanPage030;
  const [request] = page.requests;
  const { runs: [run] } = await invoke('execution_list_runs030', { request: { owner: capture.source.owner } }) as RunPage030;
  expect(run.systemStartId).toBe(systemStartId);
  const [thread] = run.inbox.threads;
  const untilMs = Date.now() + 60_000;
  await invoke('execution_update_operate_inbox', { ...scope, snapshotId: run.snapshotId, action: {
    kind: 'snooze', instanceId: thread.instanceId, activity: thread.activity, untilMs, forRequest: true,
  } });
  expect(await invoke('execution_list_runs030', { request: { owner: capture.source.owner } })).toMatchObject({
    runs: [{ inbox: { threads: [{ snoozeUntilMs: untilMs }] } }, expect.anything()],
  });
  const input = { scope, requestId: request.id, expectedRevision: request.revision, answer: { kind: 'question', answerJson: 'Aux clients.' } };
  await expect(invoke('execution_submit_human030', { input: { ...input, expectedRevision: '0' } })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
  const receiptId = await invoke('execution_submit_human030', { input });
  const resolved = await invoke('execution_read_humans030', { scope }) as typeof page;
  expect(JSON.parse(resolved.requests[0].flowJson!)).toMatchObject({
    state: { kind: 'consumed', resolutionReceiptId: receiptId, resolution: { receiptId, answer: { answer: input.answer } } },
  });
  const result = await invoke('execution_read_runtime_projection030', { scope: { ...scope, snapshotId: run.snapshotId } });
  expect(JSON.stringify(result)).toContain('Public — Aux clients.');
});

test('consumes the seeded portal approval when the run finishes', async () => {
  const { invoke } = createDemoRuntime(undefined, { architect: true });
  const systemStartId = 'demo-run-portal-approval';
  const capture = await invoke('execution_read_snapshot', { systemStartId }) as PublicSnapshot;
  const scope = { systemStartId, source: capture.source };
  const { requests: [request] } = await invoke('execution_read_humans030', { scope }) as HumanPage030;
  const answer = { kind: 'approval', choice: 'approuver', comment: 'Bilan validé.' };
  const receiptId = await invoke('execution_submit_human030', { input: { scope, requestId: request.id, expectedRevision: request.revision, answer } });
  expect(await invoke('execution_read_runtime_projection030', { scope: { ...scope, snapshotId: `${systemStartId}-snapshot` } }))
    .toMatchObject({ verdict: 'succeeded' });
  const { requests: [finished] } = await invoke('execution_read_humans030', { scope }) as HumanPage030;
  expect(finished.status).toBe('consumed');
  expect(JSON.parse(finished.flowJson!).state).toMatchObject({
    kind: 'consumed', resolutionReceiptId: receiptId, resolution: { receiptId, answer: { answer } },
  });
});

test('keeps a seeded answer resolved while another request is open, then consumes both', async () => {
  let now = Date.now();
  const { invoke } = createDemoRuntime(undefined, { architect: true, clock: () => now });
  const systemStartId = 'demo-run-portal-running';
  const capture = await invoke('execution_read_snapshot', { systemStartId }) as PublicSnapshot;
  const scope = { systemStartId, source: capture.source };
  const read = () => invoke('execution_read_humans030', { scope }) as Promise<HumanPage030>;
  const { requests: [first, second] } = await read();
  const answer = { kind: 'question', answerJson: 'Oui.' };
  const receiptId = await invoke('execution_submit_human030', { input: { scope, requestId: first.id, expectedRevision: first.revision, answer } });
  const waiting = await read();
  expect(waiting.requests.map(request => request.status)).toEqual(['resolved', 'open']);
  expect(JSON.parse(waiting.requests[0].flowJson!).state).toMatchObject({
    kind: 'resolved', receiptId, resolution: { receiptId, answer: { answer } },
  });
  const secondAnswer = { kind: 'question', answerJson: 'Espace client.' };
  const secondReceiptId = await invoke('execution_submit_human030', { input: {
    scope, requestId: second.id, expectedRevision: second.revision, answer: secondAnswer,
  } });
  const finished = await read();
  expect(finished.requests.map(request => request.status)).toEqual(['consumed', 'consumed']);
  expect(JSON.parse(finished.requests[0].flowJson!).state).toMatchObject({
    kind: 'consumed', resolutionReceiptId: receiptId, resolution: { receiptId, answer: { answer } },
  });
  expect(JSON.parse(finished.requests[1].flowJson!).state).toMatchObject({
    kind: 'consumed', resolutionReceiptId: secondReceiptId, resolution: { receiptId: secondReceiptId, answer: { answer: secondAnswer } },
  });
  for (let i = 0; i < 2; i++) {
    now += 5_000;
    await invoke('architect_launch_run_systems');
  }
  const decision = (await read()).requests.at(-1);
  expect(decision?.status).toBe('open');
  if (decision?.content.kind !== 'approval') throw new Error('Missing approval');
  expect(decision.content.message).toContain('Espace client.');
  expect(decision.content.message).toContain('Oui.');
});

test('opens the seeded schedule for editing and retains schedule actions in memory', async () => {
  const { invoke } = createDemoRuntime(undefined, { architect: true });
  const [schedule] = await invoke('architect_schedule_list') as ScheduledLaunch[];
  expect(await invoke('architect_launch_prepare', { version: schedule.version, configuration: schedule.configuration })).toMatchObject({ version: schedule.version, blockers: [] });
  await invoke('architect_schedule_action', { id: schedule.id, action: { kind: 'suspend' } });
  expect(await invoke('architect_schedule_list')).toMatchObject([{ id: schedule.id, suspended: true }]);
  await invoke('architect_schedule_action', { id: schedule.id, action: { kind: 'resume' } });
  expect(await invoke('architect_schedule_list')).toMatchObject([{ id: schedule.id, suspended: false }]);
  await invoke('architect_schedule_action', { id: schedule.id, action: { kind: 'delete' } });
  expect(await invoke('architect_schedule_list')).toEqual([]);
});

test('lists an adapted execution under its own name while preserving the original and the run name', async () => {
  const { invoke } = createDemoRuntime(undefined, { architect: true });
  const key = { blueprintId: 'portal-review', number: 1 };
  const draft = await invoke('architect_adapt_version', { key, name: 'Portail 3.1', projectId: 'demo-studio' }) as { id: string; revision: number };
  const version = { blueprintId: draft.id, number: 1 };
  await invoke('architect_save_version', { blueprintId: draft.id, expectedRevision: draft.revision });
  await invoke('architect_launch_start', { request: { version, configuration: { workingFolder: null }, name: 'Essai' } });
  const records = () => invoke('architect_launch_run_systems') as Promise<ArchiveRunRecord[]>;
  const entries = await records();
  expect(entries.find(row => row.version.blueprintId === draft.id)).toMatchObject({ systemLabel: 'Portail 3.1', runName: 'Essai' });
  expect(entries.find(row => row.version.blueprintId === key.blueprintId)?.systemLabel).toBe('Revue du portail client');
  await invoke('architect_rename_blueprint', { blueprintId: draft.id, expectedName: 'Portail 3.1', name: 'Portail 3.2' });
  expect((await records()).find(row => row.version.blueprintId === draft.id)).toMatchObject({ systemLabel: 'Portail 3.2', runName: 'Essai' });
});

test('plays parallel checks through the join and stays at the approval until answered', async () => {
  let now = Date.now();
  const { invoke } = createDemoRuntime(undefined, { architect: true, clock: () => now });
  const { identity, source } = await invoke('architect_launch_start', { request: {
    version: { blueprintId: 'portal-review', number: 1 }, configuration: { workingFolder: null }, name: 'Essai de bout en bout',
  } }) as { identity: { systemStartId: string; snapshotId: string }; source: EngineSourceRevision };
  const scope = { ...identity, source };
  const read = () => invoke('execution_read_runtime_projection030', { scope }) as Promise<RuntimeProjectionPage030>;
  const tick = async () => {
    now += 5_000;
    await invoke('architect_launch_run_systems');
    return read();
  };
  const running = (page: Awaited<ReturnType<typeof read>>) => page.items
    .flatMap(item => item.kind === 'activation' && item.value.phase === 'running' ? item.value.step ?? [] : []);
  expect(running(await read())).toEqual(['scope']);
  await invoke('execution_control030', { request: { scope, requestId: 'pause', action: { kind: 'pauseRun' } } });
  expect(running(await tick())).toEqual(['scope']);
  await invoke('execution_control030', { request: { scope, requestId: 'resume', action: { kind: 'resumeRun' } } });
  expect(running(await tick())).toEqual(['copy', 'keyboard']);
  expect(running(await tick())).toEqual(['gather']);
  expect(running(await tick())).toEqual(['report']);
  expect((await tick()).verdict).toBeNull();
  const page = await invoke('execution_read_humans030', { scope }) as HumanPage030;
  const [request] = page.requests;
  expect(request).toMatchObject({ status: 'open', content: {
    choices: ['approuver', 'refuser'], message: expect.stringContaining('Aucun point bloquant'),
    description: '',
  } });
  expect((await tick()).verdict).toBeNull();
  const answer = { kind: 'approval', choice: 'approuver', comment: 'Bilan validé.' };
  const receiptId = await invoke('execution_submit_human030', { input: {
    scope, requestId: request.id, expectedRevision: request.revision, answer,
  } });
  expect(await read()).toMatchObject({ verdict: 'succeeded' });
  const finalPage = await invoke('execution_read_humans030', { scope }) as HumanPage030;
  expect(finalPage.requests[0].status).toBe('consumed');
  expect(JSON.parse(finalPage.requests[0].flowJson!).state).toMatchObject({
    kind: 'consumed', resolutionReceiptId: receiptId, resolution: { receiptId, answer: { answer } },
  });
});

test('continues a launched voice report after the human reply in the same agent thread', async () => {
  let now = Date.now();
  const { invoke } = createDemoRuntime(undefined, { architect: true, clock: () => now });
  const { identity, source } = await invoke('architect_launch_start', { request: {
    version: { blueprintId: 'voice-notes', number: 1 }, configuration: { workingFolder: null },
  } }) as { identity: { systemStartId: string; snapshotId: string }; source: EngineSourceRevision };
  const scope = { ...identity, source };
  const tick = async () => {
    now += 5_000;
    await invoke('architect_launch_run_systems');
  };
  await tick();
  const { requests: [request] } = await invoke('execution_read_humans030', { scope }) as HumanPage030;
  expect(request.content.kind).toBe('question');
  await invoke('execution_submit_human030', { input: {
    scope, requestId: request.id, expectedRevision: request.revision, answer: { kind: 'question', answerJson: 'Éva et Sam.' },
  } });
  await tick();
  const result = await invoke('execution_read_runtime_projection030', { scope }) as RuntimeProjectionPage030;
  expect(result.verdict).toBe('succeeded');
  expect(result.items.filter(item => item.kind === 'instance' && item.value.id === 'thread-writer')).toHaveLength(1);
  expect(result.items.some(item => item.kind === 'activation' && item.value.instanceId === 'thread-writer' && item.value.message?.sender === 'host')).toBe(false);
  expect(result.items).toContainEqual(expect.objectContaining({ kind: 'activation', value: expect.objectContaining({
    step: ['write'], instanceId: 'thread-writer', phase: 'done', workText: expect.stringContaining('Éva présentera'),
  }) }));
});

test('checks only the selected CSV rows and flags incomplete coverage', () => {
  const csv = 'sku;prix\nA;15\nA;\n';
  expect(inspectCatalogue(csv, { limit: 1 })).toMatchObject({ report: expect.stringContaining('Aucune anomalie sur cet extrait') });
  expect(inspectCatalogue(csv)).toMatchObject({ report: expect.stringContaining('A figure déjà ligne 2') });
  expect(inspectCatalogue('sku;nom\nA;Sac')).toHaveProperty('error');
});

test.each(['approuver', 'refuser'])('routes the catalogue decision through its saved graph — %s', async choice => {
  let now = Date.now();
  const { invoke } = createDemoRuntime(undefined, { architect: true, clock: () => now });
  const blueprintId = 'catalogue';
  const draft = await invoke('architect_get_draft', { blueprintId }) as { revision: number };
  const version = await invoke('architect_save_version', { blueprintId, expectedRevision: draft.revision }) as BlueprintVersion;
  const { identity, source } = await invoke('architect_launch_start', { request: {
    version: { blueprintId, number: version.number }, configuration: { workingFolder: '/demo/helio' },
    launchValues: { catalogue: 'Maison', includeSamples: true }, startMessage: null,
  } }) as { identity: { systemStartId: string; snapshotId: string }; source: EngineSourceRevision };
  const scope = { ...identity, source };
  const tick = async () => {
    now += 5_000;
    await invoke('architect_launch_run_systems');
  };
  const humans = () => invoke('execution_read_humans030', { scope }) as Promise<HumanPage030>;
  await tick();
  expect((await humans()).requests).toHaveLength(0);
  await tick();
  const { requests: [request] } = await humans();
  expect(request).toMatchObject({ status: 'open', content: { kind: 'approval', choices: ['approuver', 'refuser'] } });
  if (request.content.kind !== 'approval') throw new Error('Missing approval');
  for (const text of ['Maison', 'MUG-01', 'BAG-02', 'Extrait du fichier']) {
    expect(request.content.message).toContain(text);
  }
  const input = { scope, requestId: request.id, expectedRevision: request.revision, answer: { kind: 'approval', choice, comment: '' } };
  await invoke('execution_submit_human030', { input });
  await tick();
  const result = await invoke('execution_read_runtime_projection030', { scope }) as RuntimeProjectionPage030;
  expect(result.verdict).toBe('succeeded');
  const archives = result.items.filter(item => item.kind === 'activation' && item.value.step?.[0] === 'archive');
  expect(archives).toHaveLength(choice === 'approuver' ? 1 : 0);
  if (archives.length) expect(archives[0].value).toMatchObject({ workText: expect.stringContaining('BAG-02') });
});

test('a clear transcript goes straight to the report without asking for names', async () => {
  let now = Date.now();
  const { invoke } = createDemoRuntime(undefined, { architect: true, clock: () => now });
  const { identity, source } = await invoke('architect_launch_start', { request: {
    version: { blueprintId: 'voice-notes', number: 1 }, configuration: { workingFolder: null },
    startMessage: 'Décision : ouvrir la bêta.\nLou publiera le formulaire vendredi.',
  } }) as { identity: { systemStartId: string; snapshotId: string }; source: EngineSourceRevision };
  const scope = { ...identity, source };
  for (let i = 0; i < 2; i++) {
    now += 5_000;
    await invoke('architect_launch_run_systems');
  }
  expect(await invoke('execution_read_humans030', { scope })).toMatchObject({ requests: [] });
  const result = await invoke('execution_read_runtime_projection030', { scope }) as RuntimeProjectionPage030;
  expect(result.verdict).toBe('succeeded');
  expect(result.items).toContainEqual(expect.objectContaining({ kind: 'activation', value: expect.objectContaining({
    step: ['write'], workText: expect.stringContaining('Lou publiera le formulaire vendredi.'),
  }) }));
});

test('Architect and Operate share the demo projects and each run stays in its system project', async () => {
  const { invoke, conversations } = createDemoRuntime(undefined, { architect: true });
  const architectProjects = await invoke('architect_list_projects', {}) as Array<{ id: string; name: string }>;
  const workspaceProjects = (await invoke('workspace_get_bootstrap', {}) as { standaloneProjects: Array<{ id: string; name: string }> }).standaloneProjects;
  expect(workspaceProjects.map(({ id, name }) => ({ id, name }))).toEqual(architectProjects);
  const systemProject = new Map<string, string>();
  for (const project of architectProjects) {
    for (const blueprint of await invoke('architect_list_blueprints', { projectId: project.id }) as Array<{ id: string }>) systemProject.set(blueprint.id, project.id);
  }
  const records = await invoke('architect_launch_run_systems', {}) as ArchiveRunRecord[];
  expect(records.length).toBeGreaterThan(0);
  for (const record of records) expect(record.projectId).toBe(systemProject.get(record.version.blueprintId));
  const [schedule] = await invoke('architect_schedule_list', {}) as ScheduledLaunch[];
  expect(schedule.configuration.projectId).toBe(systemProject.get(schedule.version.blueprintId));
  expect(conversations.filter(conversation => conversation.scope_mode === 'Chat').every(conversation => conversation.project_id === null)).toBe(true);
  const created = await invoke('architect_create_project', { name: 'Atelier' }) as { id: string };
  const after = (await invoke('workspace_get_bootstrap', {}) as { standaloneProjects: Array<{ id: string; name: string }> }).standaloneProjects;
  expect(after.some(project => project.id === created.id && project.name === 'Atelier')).toBe(true);
});

test.each([
  ['Ma tasse MC-1043 est arrivée cassée.', 'returns', 'photo de la casse'],
  ['Où en est ma commande MC-1042 ?', 'orders', 'en préparation'],
])('routes a customer message to its referent and waits for validation — %s', async (message, referent, excerpt) => {
  let now = Date.now();
  const { invoke } = createDemoRuntime(undefined, { architect: true, clock: () => now });
  const { identity, source } = await invoke('architect_launch_start', { request: {
    version: { blueprintId: 'support-desk', number: 3 }, configuration: { workingFolder: null }, startMessage: message,
  } }) as { identity: { systemStartId: string; snapshotId: string }; source: EngineSourceRevision };
  const scope = { ...identity, source };
  const read = () => invoke('execution_read_runtime_projection030', { scope }) as Promise<RuntimeProjectionPage030>;
  const tick = async () => {
    now += 5_000;
    await invoke('architect_launch_run_systems');
    return read();
  };
  const steps = (page: RuntimeProjectionPage030) => page.items.flatMap(item => item.kind === 'activation' ? item.value.step ?? [] : []);
  expect(steps(await read())).toEqual(['sort']);
  expect(steps(await tick())).toEqual([referent, 'sort']);
  expect(steps(await tick())).toContain('validate');
  const { requests: [request] } = await invoke('execution_read_humans030', { scope }) as HumanPage030;
  expect(request.content).toMatchObject({ kind: 'approval', choices: ['approuver', 'refuser'], message: expect.stringContaining(excerpt) });
  expect((await tick()).verdict).toBeNull();
  await invoke('execution_submit_human030', { input: {
    scope, requestId: request.id, expectedRevision: request.revision, answer: { kind: 'approval', choice: 'approuver', comment: '' },
  } });
  expect(await read()).toMatchObject({ verdict: 'succeeded' });
});
