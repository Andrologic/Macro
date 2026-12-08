import { useEffect, useSyncExternalStore } from 'react';
import { useAppStore } from '../../stores/useAppStore';
import { useTaskStore } from '../../stores/useTaskStore';
import { sameHumanScope030 } from '../../services/agsdl/humanRequests030';
import { retainedRunValue030 } from '../../services/agsdl/runtimeProjection030';
import { getWorkflowRunAccess030, isWorkflowAgentTask, sameWorkflowSource030, subscribeWorkflowRunAccess030, workflowRunAccessSnapshot030 } from '../../services/workflowAgentTasks';
import { useOperateInboxStore } from '../../stores/useOperateInboxStore';
import { WorkflowRunView030 } from '../agsdl/WorkflowRunView030';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';

import ImplementCenter from '../implement/ImplementCenter';

export default function OperateCenter() {
  const { t } = useAgsdlTranslation();
  const selected = useAppStore(state => state.selectedTaskId);
  const task = useTaskStore(state => state.tasks.find(item => item.id === selected));
  const registrations = useSyncExternalStore(subscribeWorkflowRunAccess030, workflowRunAccessSnapshot030);
  const conversation = useOperateInboxStore(state => state.conversation);
  const owner = conversation?.scope.source.owner;
  const matches = owner && conversation ? registrations.filter(item =>
    item.scope.owner.projectId === owner.projectId && item.scope.owner.planId === owner.planId &&
    item.scope.owner.branch === owner.branch && (conversation.conversationId === undefined || item.scope.conversationId === conversation.conversationId)) : [];
  const conversationBundle = conversation && (matches.find(item => {
    const read = item.access.getSnapshot().runs[conversation.scope.systemStartId];
    const inspection = read && retainedRunValue030(read);
    return inspection && sameWorkflowSource030(inspection.state.scope.source, conversation.scope.source) &&
      (!('snapshotId' in conversation.scope) || inspection.state.scope.snapshotId === conversation.scope.snapshotId);
  }) ?? (matches.length === 1 ? matches[0] : undefined));
  useEffect(() => {
    if (!conversation || conversationBundle || matches.length > 0) return;
    try { getWorkflowRunAccess030({ owner: conversation.scope.source.owner, conversationId: conversation.conversationId }); }
    catch { /* The center reports unavailable access. */ }
  }, [conversation, conversationBundle, matches.length]);
  const ref = isWorkflowAgentTask(task) ? task?.workflow_execution : undefined;
  const matchingTask = !!ref && !!conversation && ref.agentInstanceId === conversation.instanceId &&
    sameHumanScope030(ref, conversation.scope);
  const conversationTaskStale = matchingTask && !!ref?.stale;
  const bundle = ref && registrations.find(item => {
    const read = item.access.getSnapshot().runs[ref.systemStartId];
    const inspection = read && retainedRunValue030(read);
    return inspection && inspection.capture.systemStartId === ref.systemStartId &&
      inspection.state.scope.systemStartId === ref.systemStartId && sameWorkflowSource030(inspection.capture.source, ref.source) &&
      sameWorkflowSource030(inspection.state.scope.source, ref.source) &&
      inspection.state.instances.some(instance => instance.id === ref.agentInstanceId);
  });
  if (conversation) return conversationBundle
    ? <ImplementCenter disableTerminal={!matchingTask || conversationBundle.location?.kind === 'remote'} renderConversation={headerActions => <WorkflowRunView030 key={JSON.stringify([conversation.scope, conversation.instanceId])}
      bundle={conversationBundle} target={conversation} initialInstanceId={conversation.instanceId} taskStale={conversationTaskStale}
      headerActions={headerActions} conversation />} />
    : <p role="status" className="m-auto p-4 text-sm text-muted-foreground">{t('agsdl.shell030.unavailable')}</p>;
  if (bundle && task && ref) return <ImplementCenter renderConversation={headerActions => <WorkflowRunView030 key={task.id}
    bundle={bundle} headerActions={headerActions} conversation
    target={{ scope: { systemStartId: ref.systemStartId, source: ref.source }, conversationId: bundle.scope.conversationId }}
    initialInstanceId={ref.agentInstanceId} taskStale={ref.stale} />} />;
  if (ref) return <p role="status" className="m-auto p-4 text-sm text-muted-foreground">{t('agsdl.shell030.exactUnavailable')}</p>;
  return <ImplementCenter />;
}
