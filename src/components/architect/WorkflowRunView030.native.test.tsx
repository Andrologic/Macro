import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { WorkflowRunView030 } from '../agsdl/WorkflowRunView030';
import { createRunInspectionAccess030 } from '../../services/agsdl/runAccess030';
import { nativeAgentRunFixture030, nativeTransportFor030 } from '../../services/agsdl/runAccess030.testSupport';
import { RunInspectionDouble030 } from '../../services/agsdl/runInspection030.testSupport';
import { createHumanRequestClient030 } from '../../services/agsdl/humanRequests030';
import { humanFixture030, memoryDraftStorage030 } from '../agsdl/HumanRequests030.test-fixtures';
import { createReadOnlyHumanRequestClient030 } from '../../services/agsdl/humanReadAccess030';
import { notify } from '../ui/toastService';
import i18n from '../../i18n';
import type { RunInspectionAccess030 } from '../../services/agsdl/runtimeProjection030';
import { operatePrivateAccess } from '../../services/operatePrivateAccess';

let root: Root | undefined; let host: HTMLDivElement;
let notification: ReturnType<typeof spyOn<typeof notify,'actionRequired'>>;
beforeEach(() => { notification=spyOn(notify,'actionRequired').mockReturnValue('test'); });
afterEach(async()=>{ await act(async()=>root?.unmount()); root=undefined;host?.remove();notification.mockRestore(); });
async function observedNativeRun() {
  const f=await nativeAgentRunFixture030(); const {transport,scope}=nativeTransportFor030(f);
  const access=createRunInspectionAccess030(scope,transport); await access.refreshHistory();await access.refreshRun(f.capture.systemStartId);
  return {f,transport,access};
}
async function mount(access:RunInspectionAccess030, client:ReturnType<typeof createHumanRequestClient030>, target?:Parameters<typeof WorkflowRunView030>[0]['target']) {
  if(!root){host=document.createElement('div');document.body.append(host);root=createRoot(host);}
  await act(async()=>root!.render(<WorkflowRunView030 bundle={{access,humanClient:client}} target={target} />));
}
it('shows native human unavailability and a refresh message after an encompassing read conflict',async()=>{
  const {f,transport,access}=await observedNativeRun();
  const client=createReadOnlyHumanRequestClient030(f.scope,memoryDraftStorage030(),transport);
  await mount(access,client,{scope:f.scope});
  expect(host.querySelector('form')).toBeNull(); expect(notification).not.toHaveBeenCalled();
  transport.readExecutionRuntimeProjection030=async()=>{throw {code:'CONFLICT',message:'Native revision changed'};};
  await act(async()=>{await access.refreshRun(f.capture.systemStartId).catch(()=>undefined);});
  expect(access.getSnapshot().runs[f.capture.systemStartId].kind).toBe('stale');
  expect(host.querySelector('form')).toBeNull();
  expect(host.textContent).toContain(i18n.t('agsdl.human030.stale',{ns:'agsdl'}));
  expect(notification).not.toHaveBeenCalled();
});

it('shows only the private request for the selected run and source revision', async () => {
  const { f, transport, access } = await observedNativeRun();
  const client = createReadOnlyHumanRequestClient030(f.scope, memoryDraftStorage030(), transport);
  const snapshot = access.getSnapshot();
  const read = snapshot.runs[f.scope.systemStartId];
  if (read.kind !== 'ready') throw new Error('No native observation');
  const observed = new RunInspectionDouble030({
    ...snapshot,
    runs: {
      ...snapshot.runs,
      [f.scope.systemStartId]: { ...read, value: {
        ...read.value, state: {
          ...read.value.state, humans: { kind: 'ready', revision: read.value.state.revision, value: [] },
        },
      } },
    },
  });
  const emptyRequests = i18n.t('agsdl.human030.empty', { ns: 'agsdl' });
  const prompt = {
    ...f.scope,
    id: 'private-request',
    toolName: 'read_status',
    serverId: 'catalogue',
    destination: 'https://example.test/mcp',
    step: ['check_status'],
    activationId: 'activation-1',
  };
  operatePrivateAccess.setState([
    prompt,
    { ...prompt, id: 'other-run', systemStartId: 'other-run', destination: 'https://other.test/mcp' },
    { ...prompt, id: 'other-revision', source: { ...prompt.source, revision: '99' }, destination: 'https://older.test/mcp' },
  ], true);
  try {
    await mount(observed, client, { scope: f.scope });
    expect(host.querySelectorAll('input[type="password"]')).toHaveLength(1);
    expect(host.textContent).toContain(prompt.destination);
    expect(host.textContent).not.toContain('https://other.test/mcp');
    expect(host.textContent).not.toContain('https://older.test/mcp');
    expect(host.textContent).not.toContain(emptyRequests);
  } finally {
    await act(async () => { operatePrivateAccess.setState([], true); });
  }
  expect(host.querySelector('input[type="password"]')).toBeNull();
  expect(host.textContent).toContain(emptyRequests);
});

/** The current native DTO cannot qualify humans. These two renderer checks add
 * an explicitly qualified product DTO to a real native capture/runtime so a
 * future human reader cannot accidentally enable retained stale requests. */
async function qualifiedRetainedRequest() {
  const {f,access}=await observedNativeRun();const snapshot=access.getSnapshot();
  const read=snapshot.runs[f.capture.systemStartId]; if(read.kind!=='ready')throw new Error('No native observation');
  const request=humanFixture030({scope:{systemStartId:f.capture.systemStartId,source:f.capture.source},
    occurrences:[{workId:'public-human-work',activation:{kind:'available',scope:f.scope,activationId:'activation-1'}}]});
  const inspection={...read.value,state:{...read.value.state,humans:{kind:'ready' as const,revision:request.revision,value:[request]}}};
  const observed=new RunInspectionDouble030({...snapshot,runs:{[f.capture.systemStartId]:{...read,value:inspection}}});
  const client=createHumanRequestClient030({storage:memoryDraftStorage030(),read:async()=>request,submit:async()=>{throw new Error('No submission authorized');}});
  return {f,request,inspection,observed,client};
}
it('disables retained human forms and emits no attention when the enclosing native observation is stale',async()=>{
  const {f,inspection,observed,client}=await qualifiedRetainedRequest();
  observed.publish({...observed.snapshot,runs:{[f.capture.systemStartId]:{kind:'stale',revision:inspection.state.revision,retained:inspection,
    refusal:{code:'REVISION_CONFLICT',message:'Native revision changed',currentRevision:null}}}});
  await mount(observed,client,{scope:f.scope});
  expect(host.querySelector('form')).not.toBeNull();
  expect([...host.querySelectorAll('form button')].every(item=>(item as HTMLButtonElement).disabled)).toBe(true);
  expect(notification).not.toHaveBeenCalled();
  expect(host.textContent).toContain(i18n.t('agsdl.human030.stale',{ns:'agsdl'}));
});
it('keeps typing focus on reader publication and stays quiet on remount',async()=>{
  const {f,request,inspection,observed,client}=await qualifiedRetainedRequest();
  const target={scope:request.scope,requestId:request.id,conversationId:'design-conversation'};
  await mount(observed,client,target);
  await act(async()=>{await new Promise(resolve=>requestAnimationFrame(resolve));});
  expect(notification).not.toHaveBeenCalled();
  const field=host.querySelector('textarea')!;field.focus();
  await act(async()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(field,'Draft');field.dispatchEvent(new Event('input',{bubbles:true}));});
  await act(async()=>observed.publish({...observed.snapshot,runs:{[f.capture.systemStartId]:{kind:'ready',revision:inspection.state.revision,value:{...inspection}}}}));
  await act(async()=>{await new Promise(resolve=>requestAnimationFrame(resolve));});
  expect(document.activeElement).toBe(field); expect(field.value).toBe('Draft');
  await act(async()=>root!.unmount());root=undefined;host.remove();
  await mount(observed,client,target);
  expect(notification).not.toHaveBeenCalled();
});

it('renders a failed first native read as an error instead of an indefinite loading history',async()=>{
  const {f}=await observedNativeRun();
  const {removeTauriRuntimeMock}=await import('../../test-utils/tauriRuntime');removeTauriRuntimeMock();
  const access=createRunInspectionAccess030({owner:f.scope.source.owner,conversationId:'design-conversation'});
  const client=createReadOnlyHumanRequestClient030(f.scope,memoryDraftStorage030());
  await mount(access,client);
  expect(access.getSnapshot().history.kind).toBe('error');
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(host.textContent).toContain(i18n.t('agsdl.run030.readFailed',{ns:'agsdl'}));
  expect(host.textContent).not.toContain(i18n.t('agsdl.run030.loading',{ns:'agsdl'}));
});

it('opens an exact target once across the containing view and monitor, without projecting siblings', async () => {
  const target = await nativeAgentRunFixture030('target', 'running');
  const sibling = await nativeAgentRunFixture030('sibling', 'running');
  const { transport, scope, calls } = nativeTransportFor030(target, sibling);
  const access = createRunInspectionAccess030(scope, transport);
  const client = createReadOnlyHumanRequestClient030(target.scope, memoryDraftStorage030(), transport);
  const ready = new Promise<void>(resolve => {
    const unsubscribe = access.subscribe(() => {
      if (access.getSnapshot().history.kind === 'ready') { unsubscribe(); resolve(); }
    });
  });
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(<StrictMode>
    <WorkflowRunView030 bundle={{ access, humanClient: client }} target={{ scope: target.scope }} />
  </StrictMode>));
  await act(async () => ready);
  expect(calls.filter(item => item === 'list')).toHaveLength(1);
  expect(calls.filter(item => item === 'snapshot')).toHaveLength(2);
  expect(calls.filter(item => item === 'humans')).toHaveLength(2);
  expect(calls.filter(item => item === 'runtime')).toHaveLength(1);
  expect(Object.keys(access.getSnapshot().runs)).toEqual(['target']);
  expect(host.querySelector('[data-run-id="target"] button')?.getAttribute('aria-pressed')).toBe('true');
});

it('replaces pending exact targets, drops obsolete reads and retains manual readback on unmount', async () => {
  const fixtures = await Promise.all(['a', 'b', 'c', 'd', 'e'].map(id => nativeAgentRunFixture030(id, 'running')));
  const { transport, scope } = nativeTransportFor030(...fixtures);
  const access = createRunInspectionAccess030(scope, transport);
  await access.refreshCatalog!();
  const client = createReadOnlyHumanRequestClient030(fixtures[0].scope, memoryDraftStorage030(), transport);
  const show = (index: number) => mount(access, client, { scope: fixtures[index].scope });
  const reads: { ids: readonly string[]; passive?: boolean }[] = [];
  let release!: () => void;
  const block = () => new Promise<void>(resolve => { release = resolve; });
  let blocked = block();
  access.refreshHistoryAndRuns = async (ids, options) => {
    reads.push({ ids, passive: options?.passive });
    await blocked;
  };
  for (const index of [0, 1, 2, 3, 4]) await show(index);
  await act(async () => release());
  expect(reads).toEqual([{ ids: ['a'], passive: true }, { ids: ['e'], passive: true }]);

  blocked = block();
  for (const index of [0, 1, 0]) await show(index);
  await act(async () => release());
  expect(reads.slice(2)).toEqual([{ ids: ['a'], passive: true }]);

  blocked = block();
  await show(1);
  await show(2);
  const refresh = [...host.querySelectorAll('button')].find(item => item.textContent === 'Refresh observations')!;
  await act(async () => refresh.click());
  await show(3);
  await act(async () => root!.render(null));
  await act(async () => release());
  expect(reads.slice(3)).toEqual([{ ids: ['b'], passive: true }, { ids: ['c'], passive: false }]);
});

it('shares a non-archive chat read with details focus and catalogue polling', async () => {
  const a = await nativeAgentRunFixture030('a', 'running');
  const b = await nativeAgentRunFixture030('b', 'running');
  const { transport, scope, calls } = nativeTransportFor030(a, b);
  const access = createRunInspectionAccess030(scope, transport);
  await access.refreshCatalog!();
  calls.length = 0;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const list = transport.listExecutionRuns030;
  transport.listExecutionRuns030 = async query => { await blocked; return list(query); };
  const observations = spyOn(access, 'refreshHistoryAndRuns');
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(<>
    <WorkflowRunView030 bundle={{ access }} target={{ scope: a.scope }} surface="chat" />
    <WorkflowRunView030 bundle={{ access }} target={{ scope: a.scope }} surface="details" />
  </>));
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    const catalog = access.refreshCatalog!({ passive: true });
    release();
    await catalog;
  });
  expect(observations.mock.calls.map(([ids, options]) => [ids, options?.passive])).toEqual([[['a'], true], [['a'], true]]);
  expect(calls.filter(item => item === 'list')).toHaveLength(1);
  expect(calls.filter(item => item === 'runtime')).toHaveLength(2);
});

it('reconciles a failed details focus with the inspected run and later catalogue observations', async () => {
  const a = await nativeAgentRunFixture030('a', 'running');
  const b = await nativeAgentRunFixture030('b', 'running');
  const { transport, scope } = nativeTransportFor030(a, b);
  const access = createRunInspectionAccess030(scope, transport);
  await access.refreshCatalog!();
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  const show = (target: typeof a) => act(async () => root!.render(
    <WorkflowRunView030 bundle={{ access }} target={{ scope: target.scope }} surface="details" />));
  await show(a);
  const intents = transport.readExecutionIntentsVersioned;
  transport.readExecutionIntentsVersioned = async () => { throw new Error('offline'); };
  const observe = spyOn(access, 'refreshHistoryAndRuns');
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    await expect(observe.mock.results[0].value).rejects.toBeDefined();
  });
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(access.getSnapshot().runs.a.kind).toBe('ready');
  await show(b);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  await show(a);
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  transport.readExecutionIntentsVersioned = intents;
  await act(async () => access.refreshRun('b'));
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  await act(async () => access.refreshCatalog!({ passive: true }));
  expect(host.querySelector('[role="alert"]')).toBeNull();

  const list = transport.listExecutionRuns030;
  transport.listExecutionRuns030 = async () => { throw new Error('offline'); };
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    await expect(observe.mock.results[1].value).rejects.toBeDefined();
  });
  expect(access.getSnapshot().runs.a.kind).toBe('stale');
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  transport.listExecutionRuns030 = list;
  await act(async () => access.refreshCatalog!({ passive: true }));
  expect(host.querySelector('[role="alert"]')).toBeNull();
  await show(b);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

for (const scenario of ['navigate', 'unmount', 'unmount-before-skip', 'catalogue', 'late-catalogue'] as const) {
  it(`keeps passive chat and details reads current across views during ${scenario}`, async () => {
    const [a, b, c] = await Promise.all(['a', 'b', 'c'].map(id => nativeAgentRunFixture030(id, 'running')));
    // Navigation can precede or follow the decision to skip B.
    const { transport, scope, calls } = scenario === 'unmount-before-skip'
      ? nativeTransportFor030(a, b, c) : nativeTransportFor030(b, c, a);
    const access = createRunInspectionAccess030(scope, transport);
    await access.refreshCatalog!();
    calls.length = 0;
    let release!: () => void, entered!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const projections: string[] = [];
    const list = transport.listExecutionRuns030;
    const runtime = transport.readExecutionRuntimeProjection030;
    if (scenario.endsWith('catalogue')) {
      transport.listExecutionRuns030 = async query => { entered(); await blocked; return list(query); };
    }
    transport.readExecutionRuntimeProjection030 = async (query, page) => {
      projections.push(query.systemStartId);
      if (query.systemStartId === 'a') { entered(); await blocked; }
      return runtime(query, page);
    };
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    const show = (target: typeof a) => act(async () => root!.render(<>
      <WorkflowRunView030 bundle={{ access }} target={{ scope: target.scope }} surface="chat" />
      <WorkflowRunView030 bundle={{ access }} target={{ scope: target.scope }} surface="details" />
    </>));
    const observations = spyOn(access, 'refreshHistoryAndRuns');
    await show(a);
    await started;
    const catalog = scenario === 'catalogue' && access.refreshCatalog!({ passive: true });
    await show(b);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    const lateCatalog = scenario === 'late-catalogue' && access.refreshCatalog!({ passive: true });
    if (scenario === 'navigate') {
      await show(c);
      await act(async () => { window.dispatchEvent(new Event('focus')); });
    }
    if (scenario.startsWith('unmount')) await act(async () => root!.render(null));
    await act(async () => {
      release();
      await Promise.all([catalog, lateCatalog]);
      // Include any follow-up dispatched when the first observation settles.
      const settled = () => Promise.all(observations.mock.results.map(result => result.value));
      await settled();
      await settled();
    });
    expect(projections).toEqual(scenario.endsWith('catalogue') ? ['b', 'c', 'a'] : scenario === 'navigate' ? ['a', 'c'] : ['a']);
    expect(calls.filter(item => item === 'list')).toHaveLength(scenario === 'navigate' ? 2 : 1);
  });
}
