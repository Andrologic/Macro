import React from 'react';
import ChatZone from '../chat/ChatZone';
import { useAppStore } from '../../stores/useAppStore';
import { useArchitectLaunchStore } from '../../stores/useArchitectLaunchStore';
import { useTerminalStore } from '../../stores/useTerminalStore';
import { useOperateTabsStore } from '../../stores/useOperateTabsStore';
import { useTaskStore } from '../../stores/useTaskStore';
import { getWritableTaskTerminalProjects } from '../../services/manualTerminalTargets';
import { isTauriAvailable } from '../../services/tauriIpc';
import { openWorkflowRun030, subscribeWorkflowRunTarget030, workflowRunTargetSnapshot030 } from '../../services/workflowAgentTasks';

const ArchitectLaunchDialog = React.lazy(() => import('../operate/ArchitectLaunchDialog'));
const OperateRunPanel = React.lazy(() => import('../operate/OperateRunPanel'));

export const ImplementCenter: React.FC = () => {
  const taskId = useAppStore(state => state.selectedTaskId);
  React.useLayoutEffect(() => () => {
    if (taskId) useOperateTabsStore.getState().attachWindows(taskId);
  }, [taskId]);
  const launch = useArchitectLaunchStore(state => state.window);
  const run = React.useSyncExternalStore(subscribeWorkflowRunTarget030, workflowRunTargetSnapshot030, workflowRunTargetSnapshot030);

  React.useEffect(() => {
    const openTerminalPanel = () => {
      const app = useAppStore.getState();
      const { selectedTaskId, isRightPanelOpen, setRightPanelOpen } = app;
      const selectedTask = useTaskStore.getState().tasks.find(task => task.id === selectedTaskId);
      if (!selectedTaskId || !isTauriAvailable() || !getWritableTaskTerminalProjects({ ...app, selectedTask }).length) {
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
      if (next.selectedTaskId !== previous.selectedTaskId || next.selectedProjectId !== previous.selectedProjectId ||
          next.selectedGroupId !== previous.selectedGroupId) {
        if (workflowRunTargetSnapshot030()) openWorkflowRun030(null);
      }
      if (next.isRightPanelOpen === previous.isRightPanelOpen && next.selectedTaskId === previous.selectedTaskId) return;
      const terminal = useTerminalStore.getState();
      const visible = next.mode === 'Implement' && next.isRightPanelOpen && next.selectedTaskId !== null
        && useOperateTabsStore.getState().byTask.get(next.selectedTaskId)?.activeId === 'terminal';
      if (terminal.panelOpen !== visible) terminal.setPanelOpen(visible);
    });
    return () => { unsubscribeTerminal(); unsubscribePanel(); };
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className={run ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}>
        <ChatZone />
      </div>
      {run && <React.Suspense fallback={null}><OperateRunPanel target={run} /></React.Suspense>}
      {launch && (
        <React.Suspense fallback={null}>
          <ArchitectLaunchDialog key={JSON.stringify(launch.version ?? null)} initialVersion={launch.version} />
        </React.Suspense>
      )}
    </div>
  );
};

export default ImplementCenter;
