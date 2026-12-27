import { afterEach, expect, it, mock } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createConnectConsumerFixture } from '../../../dev/fixtures/connectConsumer';
import { useArchitectLibraryStore } from '../../stores/useArchitectLibraryStore';
import { operateSelectionSnapshot } from '../../services/operateWorkspace';
import { useViewFilterStore } from '../../stores/useViewFilterStore';
import { ALL_PROJECTS_FILTER } from '../../services/viewFilterPreferences';
import ArchitectLibraryNavigator from '../architect/ArchitectLibraryNavigator';
import { OperateColumn } from '../operate/OperateNavigator';
import { RemoteWorkspaceProvider, WorkspaceCenter } from './ConnectedWorkspace';
import { useAppStore } from '../../stores/useAppStore';
import { useWorkspaceShell } from '../../composition/useWorkspaceShell';
import { useChatStore } from '../../stores/useChatStore';
import type { ReaderMode } from '../../services/macroPilot/consumerReader';

function CurrentSession() {
  const { session, hasRightPanel } = useWorkspaceShell();
  const target = session.executionTarget;
  return <output data-host={target.kind === 'local' ? 'local' : target.targetId}
    data-scope={session.scope.kind} data-panel={String(hasRightPanel)} />;
}

const initialMode = useAppStore.getState().mode;
const library = useArchitectLibraryStore.getState();
const filters = useViewFilterStore.getState();
let root: Root;
afterEach(async () => {
  if (root) await act(async () => root.unmount());
  useAppStore.setState({ mode: initialMode });
  useArchitectLibraryStore.setState(library, true);
  useViewFilterStore.setState(filters, true);
});

it('switches modes and machines without using remote IDs to open a local blueprint, task or conversation', async () => {
  const fixture = createConnectConsumerFixture();
  const select = mock(async () => {});
  const local = useChatStore.getState().selectedConversationId;
  const task = operateSelectionSnapshot();
  useViewFilterStore.setState({ implement: { ...filters.implement, projectId: ALL_PROJECTS_FILTER, status: 'all' } });
  useArchitectLibraryStore.setState({ projects: { status: 'ready', value: [{ id: 'p', name: 'Local' }] },
    projectId: 'p', blueprintId: 'same', projectBlueprints: { p: { status: 'ready', value: [
      { id: 'same', projectId: 'p', name: 'Local system', archived: false, origin: null, revision: 1, conversationId: null },
    ] } }, refreshAllBlueprints: async () => {}, refreshProjects: async () => {}, refreshBlueprints: async () => {}, selectBlueprint: select });
  fixture.read(async (id, dispatch) => {
    if (dispatch.kind !== 'submit' || dispatch.request.operation !== 'workspace.list') return fixture.terminal(id, dispatch);
    const { request } = dispatch;
    const mode = request.body.mode;
    const now = Date.now();
    const item = { entry_id: 'same', mode, project_key: 'p', project: 'Portfolio', name: mode + ' ' + id };
    return { contract_version: '2.0', type: 'response', operation: request.operation, request_id: request.request_id,
      account_id: request.account_id, result: { instance_id: id, mode, page: { snapshot_id: 'snapshot:a', revision: 1,
        observed_at: new Date(now).toISOString(), expires_at: new Date(now + 60000).toISOString(),
        export_policy_revision: 'visible-1', total: 1, offset: 0, next_cursor: null },
        items: [mode === 'Architect' ? { ...item, archived: false, conversation_id: 'conversation:same' } :
          { ...item, system: 'Review', status: 'active', version: 3, thread_count: 7, started_at: null, finished_at: null }] } };
  });
  const host = document.createElement('div');
  root = createRoot(host);
  const render = (mode: ReaderMode) => act(async () => {
    useAppStore.setState({ mode: mode === 'Operate' ? 'Implement' : mode });
    root.render(<RemoteWorkspaceProvider ports={fixture.ports} mode={mode}>
      {mode === 'Architect' ? <ArchitectLibraryNavigator /> : <OperateColumn runs={[]} filter={{}} nowMs={Date.now()}
        loading={false} readFailed={false} setFilter={() => {}} />}
      <CurrentSession />
      <WorkspaceCenter>Local view</WorkspaceCenter>
    </RemoteWorkspaceProvider>);
  });
  const current = () => ({ ...host.querySelector('output')!.dataset });
  const click = async (label: string) => {
    const button = [...host.querySelectorAll('button')].find(element => element.textContent?.includes(label));
    expect(button).toBeDefined();
    await act(async () => button!.click());
  };
  await render('Architect');
  await click('Architect instance:alpha');
  expect(current()).toEqual({ host: 'instance:alpha', scope: 'plan', panel: 'false' });
  expect(host.textContent).toContain('instance:alpha message');
  await click('Architect instance:beta');
  expect(current().host).toBe('instance:beta');
  expect(host.textContent).toContain('instance:beta message');
  expect(host.textContent).not.toContain('instance:alpha message');
  expect(select).not.toHaveBeenCalled();
  await click('Local system');
  expect(current()).toMatchObject({ host: 'local', panel: 'true' });
  expect(host.textContent).toContain('Local view');
  expect(select).toHaveBeenCalledWith('p', 'same');
  await click('Architect instance:alpha');
  const owner = fixture.owner()!;
  await render('Operate');
  expect(owner.diagnostics().targets).toBe(0);
  expect(host.textContent).not.toContain('instance:alpha message');
  await click('Operate instance:beta');
  expect(current()).toEqual({ host: 'instance:beta', scope: 'run', panel: 'false' });
  expect(host.querySelector('dl')?.textContent).toContain('Review');
  expect(host.querySelector('dl')?.textContent).toContain('7');
  expect(host.querySelectorAll('[aria-current=page]')).toHaveLength(1);
  expect(operateSelectionSnapshot()).toBe(task);
  expect(useChatStore.getState().selectedConversationId).toBe(local);
  await act(async () => fixture.changeAccount());
  expect(current().host).toBe('local');
  expect(host.textContent).not.toContain('Portfolio');
  expect(host.querySelector('dl')).toBeNull();
});
