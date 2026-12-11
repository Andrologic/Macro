import { useEffect, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { sameHumanScope030 } from '../../services/agsdl/humanRequests030';
import { retainedRunValue030 } from '../../services/agsdl/runtimeProjection030';
import {
  getWorkflowRunAccess030, openWorkflowRun030, subscribeWorkflowRunAccess030,
  subscribeWorkflowRunTarget030, workflowRunAccessSnapshot030, workflowRunOpenSequence030,
  type WorkflowRunTarget030,
} from '../../services/workflowAgentTasks';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';
import { WorkflowRunView030 } from '../agsdl/WorkflowRunView030';
import { Icon } from '../ui/Icon';

export default function OperateRunPanel({ target }: { target: WorkflowRunTarget030 }) {
  const { t } = useTranslation();
  const { t: runT } = useAgsdlTranslation();
  const registrations = useSyncExternalStore(subscribeWorkflowRunAccess030, workflowRunAccessSnapshot030, workflowRunAccessSnapshot030);
  const opening = useSyncExternalStore(subscribeWorkflowRunTarget030, workflowRunOpenSequence030, workflowRunOpenSequence030);
  const owner = target.scope.source.owner;
  const candidates = registrations.filter(({ scope }) => scope.owner.projectId === owner.projectId &&
    scope.owner.planId === owner.planId && scope.owner.branch === owner.branch &&
    (target.conversationId === undefined || scope.conversationId === target.conversationId));
  const bundle = candidates.find(({ access }) => {
    const read = access.getSnapshot().runs[target.scope.systemStartId];
    const run = read && retainedRunValue030(read);
    return run && sameHumanScope030(run.capture, target.scope) && sameHumanScope030(run.state.scope, target.scope);
  }) ?? candidates.find(({ scope }) => scope.conversationId === target.conversationId);
  useEffect(() => {
    if (bundle) return;
    try {
      getWorkflowRunAccess030({ owner, conversationId: target.conversationId });
    } catch { /* The panel reports unavailable access. */ }
  }, [target, owner, bundle]);

  return <section aria-label={runT('agsdl.shell030.executions')} className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
    <header className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
      <button type="button" onClick={() => openWorkflowRun030(null)} aria-label={t('common.close', 'Close')}
        title={t('common.close', 'Close')} className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground">
        <Icon name="arrow-left" size={16} />
      </button>
      <h2 className="text-sm font-medium">{runT('agsdl.shell030.executions')}</h2>
    </header>
    {bundle ? <WorkflowRunView030 key={opening} bundle={bundle} target={target} initialInstanceId={target.instanceId} />
      : <p role="status" className="p-3 text-xs">{runT('agsdl.shell030.unavailable')}</p>}
  </section>;
}
