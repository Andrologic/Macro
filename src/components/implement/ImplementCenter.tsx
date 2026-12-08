import React from 'react';
import ChatZone from '../chat/ChatZone';
import { PanelResizer } from '../layout/PanelResizer';
import { cn } from '../../utils/cn';
import { isVisibleTerminalTab, useTerminalStore } from '../../stores/useTerminalStore';
import { useAppStore } from '../../stores/useAppStore';
import { resolveSelectedTaskTerminalScope } from '../../services/manualTerminalTargets';
import { useTaskStore } from '../../stores/useTaskStore';
import { useArchitectLaunchStore } from '../../stores/useArchitectLaunchStore';

const ArchitectLaunchDialog = React.lazy(() => import('../operate/ArchitectLaunchDialog'));
const TerminalPanel = React.lazy(() => import('../terminal/TerminalPanel'));

export const ImplementCenter: React.FC = () => {
  const launch = useArchitectLaunchStore(state => state.window);
  const panelOpen = useTerminalStore((state) => state.panelOpen);
  const panelHeight = useTerminalStore((state) => state.panelHeight);
  const tabs = useTerminalStore((state) => state.tabs);
  const tabOrder = useTerminalStore((state) => state.tabOrder);
  const lastManualProjectIdByTaskId = useTerminalStore((state) => state.lastManualProjectIdByTaskId);
  const setPanelOpen = useTerminalStore((state) => state.setPanelOpen);
  const setPanelHeight = useTerminalStore((state) => state.setPanelHeight);
  const selectedGroupId = useAppStore((state) => state.selectedGroupId);
  const selectedProjectId = useAppStore((state) => state.selectedProjectId);
  const selectedTaskId = useAppStore((state) => state.selectedTaskId);
  const standaloneProjects = useAppStore((state) => state.standaloneProjects);
  const projectGroups = useAppStore((state) => state.projectGroups);
  const tasks = useTaskStore((state) => state.tasks);

  const selectedTask = React.useMemo(
    () => tasks.find((task) => task.id === selectedTaskId) ?? null,
    [selectedTaskId, tasks]
  );
  const terminalScope = React.useMemo(
    () =>
      resolveSelectedTaskTerminalScope({
        standaloneProjects,
        projectGroups,
        selectedGroupId,
        selectedProjectId,
        selectedTask,
        lastManualProjectIdByTaskId,
      }),
    [lastManualProjectIdByTaskId, projectGroups, selectedGroupId, selectedProjectId, selectedTask, standaloneProjects]
  );
  const hasAnyTabForSelectedTask = React.useMemo(
    () =>
      terminalScope
        ? tabOrder.some((tabId) => tabs[tabId]?.taskId === terminalScope.taskId)
        : false,
    [tabOrder, tabs, terminalScope]
  );
  const visibleTerminalTabs = React.useMemo(
    () =>
      terminalScope
        ? tabOrder
            .map((tabId) => tabs[tabId])
            .filter(
              (tab): tab is NonNullable<typeof tab> =>
                Boolean(tab) &&
                tab.taskId === terminalScope.taskId &&
                tab.projectId === terminalScope.projectId &&
                isVisibleTerminalTab(tab)
            )
        : [],
    [tabOrder, tabs, terminalScope]
  );
  React.useEffect(() => {
    if (panelOpen && tabOrder.length === 0) {
      setPanelOpen(false);
    }
  }, [panelOpen, setPanelOpen, tabOrder.length]);

  React.useEffect(() => {
    const showingInitialMultiProjectPrompt =
      terminalScope && !hasAnyTabForSelectedTask && terminalScope.projects.length > 1;

    if (
      panelOpen &&
      terminalScope &&
      visibleTerminalTabs.length === 0 &&
      !showingInitialMultiProjectPrompt
    ) {
      setPanelOpen(false);
    }
  }, [hasAnyTabForSelectedTask, panelOpen, setPanelOpen, terminalScope, visibleTerminalTabs.length]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className={cn('min-h-0 flex flex-col', panelOpen ? 'flex-1' : 'h-full')}>
        <ChatZone />
      </div>

      {launch && (
        <React.Suspense fallback={null}>
          <ArchitectLaunchDialog key={JSON.stringify(launch.version ?? null)} initialVersion={launch.version} />
        </React.Suspense>
      )}
      {panelOpen && (
        <>
          <PanelResizer
            orientation="vertical"
            onResize={(delta) => setPanelHeight(panelHeight - delta)}
            className="w-full"
          />
          <div
            className="shrink-0 min-h-0 overflow-hidden"
            style={{ height: panelHeight }}
          >
            <React.Suspense fallback={null}><TerminalPanel /></React.Suspense>
          </div>
        </>
      )}
    </div>
  );
};

export default ImplementCenter;
