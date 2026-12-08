import { useChatStore } from '../stores/useChatStore';
import { useTaskStore } from '../stores/useTaskStore';
import { useViewFilterStore } from '../stores/useViewFilterStore';
import { detectNewConversationAttentionEvents, hasChatAttentionStateChanged } from '../services/conversationAttention';
import { resolveTaskReference } from '../services/durableIdentity';

export function subscribeToTaskSnoozeWake(): () => void {
  const unsubscribeChat = useChatStore.subscribe((next, previous) => {
    const { implement: { snoozedUntilByTaskId }, setImplementTaskSnooze } = useViewFilterStore.getState();
    if (!snoozedUntilByTaskId || next.hydrationStatus !== 'ready' || previous.hydrationStatus !== 'ready' ||
        !hasChatAttentionStateChanged(previous, next)) return;

    const tasks = useTaskStore.getState().tasks;
    const taskByConversation = new Map<string, string>();
    const conversations = next.conversations.filter(conversation => {
      if (conversation.scope_mode !== 'Implement') return false;
      const task = tasks.find(candidate => candidate.conversation_id === conversation.id) ??
        (conversation.task_id ? resolveTaskReference(tasks, conversation.task_id) : null);
      if (!task || !Object.hasOwn(snoozedUntilByTaskId, task.id)) return false;
      taskByConversation.set(conversation.id, task.id);
      return true;
    });
    if (!conversations.length) return;

    const requests = detectNewConversationAttentionEvents(
      { ...previous, conversations }, { ...next, conversations },
      { appForeground: false, mode: 'Implement', selectedConversationId: null, selectedGroupId: null, selectedProjectId: null, scopedProjectIds: [] }
    );
    const woken = new Set(requests.map(request => request.conversationId));
    for (const { id } of conversations) {
      // Hydrating a transcript may surface old user messages for the first time.
      if (previous.messageLoadStatusByConversationId[id] !== 'ready' || next.messageLoadStatusByConversationId[id] !== 'ready') continue;
      const before = previous.messagesByConversationId[id] ?? previous.messages.filter(message => message.conversation_id === id);
      const after = next.messagesByConversationId[id] ?? next.messages.filter(message => message.conversation_id === id);
      const lastMessage = before.at(-1);
      const previousEnd = lastMessage ? after.findIndex(message => message.id === lastMessage.id) : -1;
      if ((!lastMessage || previousEnd >= 0) && after.slice(previousEnd + 1).some(message => message.role === 'user')) woken.add(id);
    }
    for (const id of woken) {
      const taskId = taskByConversation.get(id);
      if (taskId) setImplementTaskSnooze(taskId, null);
    }
  });

  const unsubscribeTasks = useTaskStore.subscribe((next, previous) => {
    const { implement: { snoozedUntilByTaskId }, setImplementTaskSnooze } = useViewFilterStore.getState();
    if (!snoozedUntilByTaskId || next.tasks === previous.tasks) return;
    for (const task of next.tasks) {
      if (!Object.hasOwn(snoozedUntilByTaskId, task.id) || !['Failed', 'Completed'].includes(task.status)) continue;
      const before = previous.tasks.find(candidate => candidate.id === task.id);
      if (before && before.status !== task.status) setImplementTaskSnooze(task.id, null);
    }
  });

  return () => { unsubscribeChat(); unsubscribeTasks(); };
}
