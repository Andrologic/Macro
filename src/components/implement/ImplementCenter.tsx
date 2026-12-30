import React from 'react';
import { useArchitectLaunchStore } from '../../stores/useArchitectLaunchStore';
import { useOperateTabsStore } from '../../stores/useOperateTabsStore';
import { runTerminalTaskId } from '../../services/runTerminal';
import { subscribeOperateInbox, useOperateInboxStore } from '../../stores/useOperateInboxStore';
import { useOperateSelection } from '../../services/operateWorkspace';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { PanelEmptyState } from '../shared/PanelEmptyState';

const OperateServerPanel = React.lazy(() => import('../operate/OperateServerPanel'));
const OperateRunPanel = React.lazy(() => import('../operate/OperateRunPanel'));

export const ImplementCenter: React.FC = () => {
  const selection = useOperateSelection();
  const { target } = selection;
  const { t } = useAgsdlTranslation();
  const selectable = useOperateInboxStore(state => state.selectable);
  const owner = target && runTerminalTaskId(target.scope.systemStartId);

  React.useLayoutEffect(() => {
    if (!owner) return;
    return () => useOperateTabsStore.getState().attachWindows(owner);
  }, [owner]);
  React.useEffect(subscribeOperateInbox, []);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {selection.kind === 'server'
        ? <React.Suspense fallback={null}><OperateServerPanel target={selection.server} /></React.Suspense>
        : target ? <React.Suspense fallback={null}><OperateRunPanel target={target} /></React.Suspense>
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
