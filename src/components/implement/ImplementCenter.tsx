import React from 'react';
import ChatZone from '../chat/ChatZone';
import { useAppStore } from '../../stores/useAppStore';
import { useArchitectLaunchStore } from '../../stores/useArchitectLaunchStore';
import { useTerminalStore } from '../../stores/useTerminalStore';
import { useOperateTabsStore } from '../../stores/useOperateTabsStore';
import { useTaskStore } from '../../stores/useTaskStore';
import { getWritableTaskTerminalProjects } from '../../services/manualTerminalTargets';
import { isTauriAvailable } from '../../services/tauriIpc';
import { subscribeOperateInbox } from '../../stores/useOperateInboxStore';
import { demoWorkflowJourney, useOperateSelection, workflowRunTargetSnapshot030 } from '../../services/operateWorkspace';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { PanelEmptyState } from '../shared/PanelEmptyState';

const ArchitectLaunchDialog = React.lazy(() => import('../operate/ArchitectLaunchDialog'));
const OperateRunPanel = React.lazy(() => import('../operate/OperateRunPanel'));

export const ImplementCenter: React.FC = () => {
  const launch = useArchitectLaunchStore(state => state.window);
  const selection = useOperateSelection();
  const { t } = useAgsdlTranslation();
  const taskId = useAppStore(state => state.selectedTaskId);

  React.useEffect(() => demoWorkflowJourney ? undefined : subscribeOperateInbox(), []);
  React.useEffect(() => {
    if (selection.kind !== 'tasks') {
      useTerminalStore.getState().setPanelOpen(false);
      return;
    }
    const openTerminalPanel = () => {
      const app = useAppStore.getState();
      const { selectedTaskId, isRightPanelOpen, setRightPanelOpen } = app;
      const selectedTask = useTaskStore.getState().tasks.find(task => task.id === selectedTaskId);
      if (workflowRunTargetSnapshot030() || !selectedTaskId || !isTauriAvailable() || !getWritableTaskTerminalProjects({ ...app, selectedTask }).length) {
        useTerminalStore.getState().setPanelOpen(false);
        return;
      }
      useOperateTabsStore.getState().open(selectedTaskId, { id: 'terminal', kind: 'terminal' });
      if (!isRightPanelOpen) setRightPanelOpen(true);
    };
    if (useTerminalStore.getState().panelOpen) openTerminalPanel();

    const unsubscribeTerminal = useTerminalStore.subscribe((next, previous) => {
      if (next.panelOpen && !previous.panelOpen) openTerminalPanel();
    });
    const unsubscribePanel = useAppStore.subscribe((next, previous) => {
      if (next.isRightPanelOpen === previous.isRightPanelOpen && next.selectedTaskId === previous.selectedTaskId) return;
      const terminal = useTerminalStore.getState();
      const visible = next.mode === 'Implement' && next.isRightPanelOpen && next.selectedTaskId !== null
        && useOperateTabsStore.getState().byTask.get(next.selectedTaskId)?.activeId === 'terminal';
      if (terminal.panelOpen !== visible) terminal.setPanelOpen(visible);
    });
    return () => { unsubscribeTerminal(); unsubscribePanel(); };
  }, [selection.kind]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {selection.kind === 'agents' && selection.target
        ? <React.Suspense fallback={null}><OperateRunPanel target={selection.target} /></React.Suspense>
        : selection.kind === 'tasks' && taskId ? <ChatZone />
        : <div className="grid min-h-0 flex-1 place-items-center">
          <PanelEmptyState icon="message-circle" description={t(selection.kind === 'tasks' ? 'agsdl.messages030.selectTask' : 'agsdl.messages030.selectAgent')}
            action={selection.kind === 'agents' && <Button size="sm" variant="secondary" leftIcon={<Icon name="play" size={13} />}
              onClick={() => useArchitectLaunchStore.getState().open()}>{t('agsdl.launch.title')}</Button>} />
        </div>}
      {launch && (
        <React.Suspense fallback={null}>
          <ArchitectLaunchDialog key={JSON.stringify(launch.version ?? null)} initialVersion={launch.version} />
        </React.Suspense>
      )}
    </div>
  );
};

export default ImplementCenter;
