import { useEffect, useSyncExternalStore } from 'react';
import { retainedRunValue030 } from '../../services/agsdl/runtimeProjection030';
import { getWorkflowRunAccess030, sameWorkflowSource030, subscribeWorkflowRunAccess030, workflowRunAccessSnapshot030 } from '../../services/workflowAgentTasks';
import { useOperateInboxStore } from '../../stores/useOperateInboxStore';
import { WorkflowRunView030 } from '../agsdl/WorkflowRunView030';
import { WorkflowChatFrame030 } from '../agsdl/WorkflowConversation030';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';
import { ChatSurface } from '../chat/ChatLayout';

export default function OperateCenter() {
  const { t } = useAgsdlTranslation();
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
  return <ChatSurface>
    {conversation && conversationBundle
      ? <WorkflowRunView030 key={JSON.stringify([conversation.scope, conversation.instanceId])}
        bundle={conversationBundle} target={conversation} initialInstanceId={conversation.instanceId} conversation />
      : <WorkflowChatFrame030 title={t('header.operate', { ns: 'translation' })}>
        <p role="status" className="text-sm text-muted-foreground">
          {t(conversation ? 'agsdl.shell030.unavailable' : 'agsdl.run030.selectRun')}
        </p>
      </WorkflowChatFrame030>}
  </ChatSurface>;
}
