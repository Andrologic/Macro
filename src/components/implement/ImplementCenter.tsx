import React from 'react';
import ChatZone from '../chat/ChatZone';
import { useAppStore } from '../../stores/useAppStore';
import { useArchitectLaunchStore } from '../../stores/useArchitectLaunchStore';
import { useTerminalStore } from '../../stores/useTerminalStore';
import { useOperateTabsStore } from '../../stores/useOperateTabsStore';
import { runTerminalTaskId } from '../../services/runTerminal';
import { useTaskStore } from '../../stores/useTaskStore';
import { subscribeOperateInbox, useOperateInboxStore } from '../../stores/useOperateInboxStore';
import { demoWorkflowJourney, useOperateSelection } from '../../services/operateWorkspace';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { PanelEmptyState } from '../shared/PanelEmptyState';

const OperateRunPanel = React.lazy(() => import('../operate/OperateRunPanel'));

export const ImplementCenter: React.FC = () => {
  const selection = useOperateSelection();
  const { t } = useAgsdlTranslation();
  const taskId = useAppStore(state => state.selectedTaskId);

  // Same sources as the queue: only suggest a selection when it lists something to open.
  const hasRuns = useOperateInboxStore(state => state.runs.length > 0);
  const hasTasks = useTaskStore(state => state.tasks.some(task => task.task_source !== 'agsdl' && !task.archived_at));
  const selectable = hasRuns || hasTasks;
  const owner = selection.kind === 'tasks' ? taskId
    : selection.target ? runTerminalTaskId(selection.target.scope.systemStartId) : null;

  React.useLayoutEffect(() => {
    if (!owner) return;
    return () => useOperateTabsStore.getState().attachWindows(owner);
  }, [owner]);

  React.useEffect(() => demoWorkflowJourney ? undefined : subscribeOperateInbox(), []);
  React.useEffect(() => {
    if (selection.kind !== 'tasks') return;
    // A command that asks to be seen opens its own tab in the selected task.
    const revealTerminal = () => {
      const { selectedTaskId, isRightPanelOpen, setRightPanelOpen } = useAppStore.getState();
      const { tabs, activeTabId, setPanelOpen } = useTerminalStore.getState();
      const tab = activeTabId ? tabs[activeTabId] : undefined;
      if (!tab || !selectedTaskId || tab.taskId !== selectedTaskId) {
        setPanelOpen(false);
        return;
      }
      if (useOperateTabsStore.getState().byTask.get(selectedTaskId)?.activeId !== tab.id) {
        useOperateTabsStore.getState().open(selectedTaskId, { id: tab.id, kind: 'terminal' });
      }
      if (!isRightPanelOpen) setRightPanelOpen(true);
    };
    if (useTerminalStore.getState().panelOpen) revealTerminal();
    return useTerminalStore.subscribe((next, previous) => {
      if (next.panelOpen && (!previous.panelOpen || next.activeTabId !== previous.activeTabId)) revealTerminal();
    });
  }, [selection.kind]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {selection.kind === 'agents' && selection.target
        ? <React.Suspense fallback={null}><OperateRunPanel target={selection.target} /></React.Suspense>
        : selection.kind === 'tasks' && taskId ? <ChatZone />
        : <div className="grid min-h-0 flex-1 place-items-center">
          <PanelEmptyState icon={selectable ? 'message-circle' : 'workflow'}
            description={t(selectable ? 'agsdl.messages030.selectTask' : 'agsdl.messages030.launchFirst')}
            action={<Button size="sm" variant="secondary" leftIcon={<Icon name="play" size={13} />}
              onClick={() => useArchitectLaunchStore.getState().open()}>{t('agsdl.launch.title')}</Button>} />
        </div>}
    </div>
  );
};

export default ImplementCenter;
