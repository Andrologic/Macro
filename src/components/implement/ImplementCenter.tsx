import React from 'react';
import ChatZone from '../chat/ChatZone';
import { useAppStore } from '../../stores/useAppStore';
import { useArchitectLaunchStore } from '../../stores/useArchitectLaunchStore';
import { useOperateTabsStore } from '../../stores/useOperateTabsStore';
import { subscribeOperateInbox } from '../../stores/useOperateInboxStore';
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

  React.useLayoutEffect(() => {
    if (selection.kind !== 'tasks' || !taskId) return;
    return () => useOperateTabsStore.getState().attachWindows(taskId);
  }, [selection.kind, taskId]);

  React.useEffect(() => demoWorkflowJourney ? undefined : subscribeOperateInbox(), []);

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
