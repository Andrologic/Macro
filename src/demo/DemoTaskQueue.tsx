import { useTranslation } from 'react-i18next';
import TaskQueue from '../components/tasks/TaskQueue';
import { Button } from '../components/ui/Button';
import { notify } from '../components/ui/toastService';
import { readExecutionSnapshot030 } from '../services/ipc/agsdlExecution030';
import { openWorkflowRun030 } from '../services/workflowAgentTasks';
import { DEMO_MACRO_LIBRARY_ID } from './macroBlueprintLibrary';
import { demoPrivateAccess } from './privateAccess';
const excludedProjectIds = [DEMO_MACRO_LIBRARY_ID];

export default function DemoTaskQueue() {
  const { t } = useTranslation();
  if (import.meta.env.VITE_MACRO_DEMO !== 'architect') return <TaskQueue excludedProjectIds={excludedProjectIds} />;
  const openPrivateAccess = async () => {
    try {
      const { source, systemStartId } = await readExecutionSnapshot030(demoPrivateAccess.runId);
      openWorkflowRun030({
        scope: { source, systemStartId }, conversationId: source.owner.planId,
        requestId: demoPrivateAccess.requestId, instanceId: demoPrivateAccess.instanceId,
      });
    } catch {
      notify.error(t('agsdl.shell030.unavailable', { ns: 'agsdl' }));
    }
  };
  return <div className="flex h-full min-h-0 flex-col">
    <div className="border-b border-border p-2">
      <Button size="sm" variant="ghost" onClick={() => void openPrivateAccess()}>
        {t('chatPrivateCall.openSimulation', 'Private access demo')}
      </Button>
    </div>
    <div className="min-h-0 flex-1"><TaskQueue excludedProjectIds={excludedProjectIds} /></div>
  </div>;
}
