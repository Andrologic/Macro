import React from 'react';
import ChatZone from '../chat/ChatZone';
import { useAppStore } from '../../stores/useAppStore';
import { useArchitectLaunchStore } from '../../stores/useArchitectLaunchStore';
import { useTerminalStore } from '../../stores/useTerminalStore';

const ArchitectLaunchDialog = React.lazy(() => import('../operate/ArchitectLaunchDialog'));

export const ImplementCenter: React.FC = () => {
  const launch = useArchitectLaunchStore(state => state.window);

  React.useEffect(() => {
    const openTerminalPanel = () => useAppStore.getState().setRightPanelOpen(true);
    if (useTerminalStore.getState().panelOpen) openTerminalPanel();

    const unsubscribeTerminal = useTerminalStore.subscribe((next, previous) => {
      if (next.panelOpen && !previous.panelOpen) openTerminalPanel();
    });
    const unsubscribePanel = useAppStore.subscribe((next, previous) => {
      if (!next.isRightPanelOpen && previous.isRightPanelOpen && useTerminalStore.getState().panelOpen) {
        useTerminalStore.getState().setPanelOpen(false);
      }
    });
    return () => { unsubscribeTerminal(); unsubscribePanel(); };
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ChatZone />
      {launch && (
        <React.Suspense fallback={null}>
          <ArchitectLaunchDialog key={JSON.stringify(launch.version ?? null)} initialVersion={launch.version} />
        </React.Suspense>
      )}
    </div>
  );
};

export default ImplementCenter;
