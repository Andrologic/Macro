import { afterEach,expect,it,mock } from 'bun:test';
import { installTauriRuntimeMock,removeTauriRuntimeMock } from '../test-utils/tauriRuntime';
import { createDeferred } from '../test-utils/deferred';
import { createRunInspectionAccess030 } from './agsdl/runAccess030';
import { nativeAgentRunFixture030,nativeIntentFor030,nativeTransportFor030 } from './agsdl/runAccess030.testSupport';
import { ARCHIVE_RUN_PROJECT, type ArchiveRunRecord } from './ipc/architectLaunch';
import {
configureProductionWorkflowRunAccess030,
configureWorkflowRunAccess030,
getWorkflowRunAccess030,
refreshArchiveRunAccess,refreshProjectRunAccess030,
workflowRunAccessSnapshot030
} from './workflowRunAccess';

afterEach(() => { configureWorkflowRunAccess030(undefined); removeTauriRuntimeMock(); });

it('coalesces slow archive polls and publishes a fresh inventory after an explicit refresh', async () => {
  const first = createDeferred<ArchiveRunRecord[]>();
  const catalogStarted = createDeferred<void>();
  const catalog = createDeferred<void>();
  const owner = { projectId: ARCHIVE_RUN_PROJECT, planId: 'archive', branch: 'main' };
  const old: ArchiveRunRecord = { owner, systemLabel: 'Archive', systemStartId: 'first', version: { blueprintId: 'archive', number: 1 }, runName: null,
    projectId: 'library', projectName: 'Library' };
  const newer = { ...old, systemStartId: 'newer' };
  const transport = mock(async (command: string) => {
    expect(command).toBe('architect_launch_run_systems');
    return [old, newer];
  });
  transport.mockImplementationOnce(() => first.promise);
  installTauriRuntimeMock(transport);
  const refreshCatalog = mock(async () => {});
  refreshCatalog.mockImplementationOnce(async () => { catalogStarted.resolve(); await catalog.promise; });
  configureWorkflowRunAccess030(scope => ({ access: { ...createRunInspectionAccess030({ ...scope, conversationId: scope.conversationId! }), refreshCatalog } }));

  const reading = refreshArchiveRunAccess({ poll: true });
  const forced = refreshArchiveRunAccess();
  expect(refreshArchiveRunAccess()).toBe(forced);
  expect(refreshArchiveRunAccess({ poll: true })).toBe(reading);
  expect(transport).toHaveBeenCalledTimes(1);
  first.resolve([old]);
  await catalogStarted.promise;
  expect(refreshArchiveRunAccess({ poll: true })).toBe(reading);
  expect(transport).toHaveBeenCalledTimes(1);
  catalog.resolve();
  await forced;
  expect(transport).toHaveBeenCalledTimes(2);
  expect([...workflowRunAccessSnapshot030()[0].archiveRuns!.keys()]).toEqual(['first', 'newer']);
});

it('finds runs of earlier projects from their own records, without reading any plan', async () => {
  const f = await nativeAgentRunFixture030();
  const { transport } = nativeTransportFor030(f);
  const scope = { owner: f.summary.source.owner, conversationId: 'design-conversation' };
  const refresh = mock(async () => {});
  let available = false;
  const invoke = mock(async (command: string) => {
    expect(command).toBe('execution_list_project_scopes030');
    if (!available) throw new Error('starting');
    return [scope];
  });
  installTauriRuntimeMock(invoke);
  configureWorkflowRunAccess030(value => ({ access: { ...createRunInspectionAccess030({ ...value, conversationId: value.conversationId! }, transport), refreshCatalog: refresh } }));
  await expect(refreshProjectRunAccess030()).rejects.toThrow('starting');
  available = true;
  await refreshProjectRunAccess030();
  await refreshProjectRunAccess030();
  expect(workflowRunAccessSnapshot030().map(item => item.scope)).toEqual([scope]);
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(refresh).toHaveBeenCalledTimes(2);
});

it('reads run requests from the engine and initializes production idempotently', async () => {
  const f = await nativeAgentRunFixture030();
  const { transport } = nativeTransportFor030(f);
  const seen: string[] = [];
  installTauriRuntimeMock(mock(async (command,args) => {
    seen.push(command);
    if (command === 'execution_list_runs030') return {runs:[f.summary],nextCursor:null};
    if (command === 'execution_read_snapshot') return f.capture;
    if (command === 'execution_read_intents') return [nativeIntentFor030(f)];
    if (command === 'execution_read_run_correlation030') return transport.readExecutionRunCorrelation030(args?.scope, args?.systemStartId);
    if (command === 'execution_read_runtime_projection030') return f.runtime;
    if (command === 'execution_read_humans030') throw {code:'NOT_FOUND',message:'True-flow has no legacy Stored row'};
    if (command === 'execution_pending_approvals') return {approvals:[],incomplete:false};
    throw new Error(command);
  }));
  configureProductionWorkflowRunAccess030();
  const bundle = getWorkflowRunAccess030({owner:f.capture.source.owner,conversationId:'design-conversation'})!;
  const registry = workflowRunAccessSnapshot030();
  configureProductionWorkflowRunAccess030();
  expect(workflowRunAccessSnapshot030()).toBe(registry);
  expect(getWorkflowRunAccess030({owner:f.capture.source.owner,conversationId:'design-conversation'})).toBe(bundle);
  expect(seen).toEqual([]);
  await bundle.access.refreshCatalog!();
  expect(seen).toContain('execution_list_runs030');
  expect(seen).toContain('execution_read_intents');
  expect(seen.filter(command => command === 'execution_read_run_correlation030')).toHaveLength(1);
  expect(f.capture.associations).toEqual({});
  expect(bundle.access.getSnapshot().runs[f.capture.systemStartId]).toMatchObject({kind:'ready',value:{state:{humans:{kind:'unavailable',gap:'human-flow-projection'}}}});
});

it('uses durable receipt-attested correlation independently of a new open intent for captures without associations', async () => {
  const f = await nativeAgentRunFixture030(); const {transport,scope,retainedIntents} = nativeTransportFor030(f);
  configureWorkflowRunAccess030(candidate=>({access:createRunInspectionAccess030({...candidate,conversationId:candidate.conversationId!},transport)}));
  const access = getWorkflowRunAccess030(scope)!.access;
  await access.refreshRun(f.capture.systemStartId);
  expect(access.getSnapshot().runs[f.capture.systemStartId]).toMatchObject({kind:'ready',value:{capture:{associations:{}},state:{scope:{systemStartId:f.capture.systemStartId}}}});
  const foreign = getWorkflowRunAccess030({...scope,conversationId:'another-conversation'})!;
  await expect(foreign.access.refreshRun(f.capture.systemStartId)).rejects.toMatchObject({code:'SCOPE_INVALID'});
  const retained = retainedIntents.get(f.capture.systemStartId)!;
  if (retained.state.kind !== 'admitted') throw new Error('Expected an admitted native fixture');
  retained.state = { kind: 'closed', disposition: 'acknowledged', admission: retained.state.admission };
  const next = nativeIntentFor030(f);
  if (next.payload.kind !== 'start') throw new Error('Expected a Start fixture');
  next.key.intentId = 'next-intent'; next.payload.request.requestId = 'next-request';
  if (next.payload.request.entry) next.payload.request.entry.deliveryId = 'next-entry';
  next.state = { kind: 'prepared' };
  transport.readExecutionIntentsVersioned = async()=> [next];
  const reopened = createRunInspectionAccess030(scope,transport);
  await reopened.refreshRun(f.capture.systemStartId);
  expect(reopened.getSnapshot().runs[f.capture.systemStartId].kind).toBe('ready');
  expect(reopened.getSnapshot().retainedAdmission).toEqual({kind:'available',value:null});
  retainedIntents.delete(f.capture.systemStartId);
  const uncorrelated = createRunInspectionAccess030(scope,transport);
  await expect(uncorrelated.refreshRun(f.capture.systemStartId)).rejects.toMatchObject({code:'SCOPE_INVALID'});
});
