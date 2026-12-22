import React from 'react';
import ChatZone from '../chat/ChatZone';
import { useAppStore } from '../../stores/useAppStore';
import { useArchitectLaunchStore } from '../../stores/useArchitectLaunchStore';
import { useTerminalStore } from '../../stores/useTerminalStore';
import { useOperateTabsStore } from '../../stores/useOperateTabsStore';
import { useTaskStore } from '../../stores/useTaskStore';
import { getWritableTaskTerminalProjects } from '../../services/manualTerminalTargets';
import { selectedRunTerminalScope } from '../../services/runTerminal';
import { isTauriAvailable } from '../../services/tauriIpc';
import { subscribeOperateInbox } from '../../stores/useOperateInboxStore';
import { demoWorkflowJourney, useOperateSelection, workflowRunTargetSnapshot030 } from '../../services/operateWorkspace';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { PanelEmptyState } from '../shared/PanelEmptyState';

const OperateRunPanel = React.lazy(() => import('../operate/OperateRunPanel'));

export const ImplementCenter: React.FC = () => {
  const selection = useOperateSelection();
  const { t } = useAgsdlTranslation();
  const taskId = useAppStore(state => state.selectedTaskId);

  React.useLayoutEffect(() => {
    if (selection.kind !== 'tasks' || !taskId) return;
    return () => useOperateTabsStore.getState().attachWindows(taskId);
  }, [selection.kind, taskId]);

  React.useEffect(() => demoWorkflowJourney ? undefined : subscribeOperateInbox(), []);
  React.useEffect(() => {
    if (selection.kind !== 'tasks') {
      // The run panel owns this flag while its own terminal is showing.
      const run = selectedRunTerminalScope();
      if (!run || useOperateTabsStore.getState().byTask.get(run.taskId)?.activeId !== 'terminal') {
        useTerminalStore.getState().setPanelOpen(false);
      }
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
          <PanelEmptyState icon="message-circle" description={t('agsdl.messages030.selectTask')}
            action={<Button size="sm" variant="secondary" leftIcon={<Icon name="play" size={13} />}
              onClick={() => useArchitectLaunchStore.getState().open()}>{t('agsdl.launch.title')}</Button>} />
        </div>}
    </div>
  );
};

export default ImplementCenter;
