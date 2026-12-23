import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { useAppStore } from '../../stores/useAppStore';
import { confirmedBlueprintDraft, useArchitectLibraryStore } from '../../stores/useArchitectLibraryStore';
import { useChatStore } from '../../stores/useChatStore';
import { useNotificationCenterStore } from '../../stores/useNotificationCenterStore';
import {
  detectNewChatAttentionEvents,
  getActiveChatAttentionKeys,
  hasChatAttentionStateChanged,
} from '../../services/workflowAttentionEvents';
import type { ConversationAttentionEvent } from '../../services/conversationAttention';
import { getScopedProjectIds } from '../../services/globalProjects';
import { initializeDesktopNotifications, isAppForeground } from '../../services/desktopNotifications';
import { openWorkflowNotificationContext } from '../../services/openWorkflowNotificationContext';
import type { WorkflowNotificationNavigation } from '../../services/workflowNotificationNavigation';
import { notify } from '../ui/toastService';
import { openWorkflowRun030 } from '../../services/workflowRunAccess';
import { connectOperatePrivateAccess, operatePrivateAccess, type OperatePrivateAccessPrompt } from '../../services/operatePrivateAccess';

const getAttentionContext = () => {
  const appState = useAppStore.getState();
  const libraryDraft = appState.mode === 'Architect'
    ? confirmedBlueprintDraft(useArchitectLibraryStore.getState())
    : null;
  return {
    appForeground: isAppForeground(),
    mode: appState.mode,
    selectedConversationId: useChatStore.getState().selectedConversationId,
    architectLibraryConversationId: libraryDraft?.conversationId ?? null,
    selectedGroupId: appState.selectedGroupId,
    selectedProjectId: appState.selectedProjectId,
    scopedProjectIds: getScopedProjectIds(
      {
        standaloneProjects: appState.standaloneProjects,
        projectGroups: appState.projectGroups,
      },
      appState.selectedGroupId,
      appState.selectedProjectId,
    ),
  };
};

export const emitWorkflowAttentionNotification = (
  event: ConversationAttentionEvent,
  t: TFunction,
): void => {
  const workflowNavigation: WorkflowNotificationNavigation =
    { kind: 'conversation', requestKind: event.kind, conversationId: event.conversationId };
  const action = {
    label: t('notifications.workflow.openAction', 'Open'),
    onClick: () => openWorkflowNotificationContext(workflowNavigation),
  };

  if (event.kind === 'questionnaire') {
    notify.actionRequired(
      t('notifications.workflow.questionnaireTitle', 'Question waiting'),
      {
        description: t(
          'notifications.workflow.questionnaireBody',
          '{{conversation}} is waiting for your answer: {{prompt}}',
          { conversation: event.conversationTitle, prompt: event.prompt },
        ),
        category: 'task_attention_required',
        notificationKey: event.key,
        tone: 'info',
        actions: [action],
        workflowNavigation,
      },
    );
    return;
  }

  notify.actionRequired(
    t('notifications.workflow.approvalTitle', 'Approval required'),
    {
      description: t(
        'notifications.workflow.approvalBody',
        '{{conversation}} needs your approval: {{summary}}',
        { conversation: event.conversationTitle, summary: event.summary },
      ),
      category: 'task_attention_required',
      notificationKey: event.key,
      tone: event.isDestructive ? 'warning' : 'info',
      actions: [action],
      workflowNavigation,
    },
  );
};

// Resolution removes the obsolete call to action. Loading an old request never emits it again.
export const reconcileWorkflowAttentionNotifications = (): void => {
  const chat = useChatStore.getState();
  const center = useNotificationCenterStore.getState();
  const activeKeys = getActiveChatAttentionKeys(chat);
  const remove = (item: (typeof center.items)[number]) => {
    if (item.sessionToastId != null) notify.dismiss(item.sessionToastId);
    center.removeItem(item.id);
  };
  for (const item of center.items) {
    const navigation = item.workflowNavigation;
    if (!navigation) continue;
    if (chat.hydrationStatus !== 'ready') continue;
    const conversation = chat.conversations.find((candidate) => candidate.id === navigation.conversationId);
    if (!conversation) {
      remove(item);
    } else if ((navigation.requestKind === 'approval' ||
        chat.messageLoadStatusByConversationId[conversation.id] === 'ready') && !activeKeys.has(item.id)) {
      remove(item);
    }
  }
};

export interface WorkflowAttentionSubscriptionDiagnostics {
  onChatRecalculation?: () => void;
}

export const subscribeToWorkflowAttentionNotifications = (
  t: TFunction,
  diagnostics?: WorkflowAttentionSubscriptionDiagnostics,
) => {
  void initializeDesktopNotifications();
  reconcileWorkflowAttentionNotifications();
  const unsubscribeChat = useChatStore.subscribe((nextState, previousState) => {
    if (!hasChatAttentionStateChanged(previousState, nextState)) {
      return;
    }
    diagnostics?.onChatRecalculation?.();
    const events = detectNewChatAttentionEvents(
      previousState,
      nextState,
      getAttentionContext(),
    );
    events.forEach((event) => emitWorkflowAttentionNotification(event, t));
    reconcileWorkflowAttentionNotifications();
  });

  return unsubscribeChat;
};

export const WorkflowAttentionNotifications = () => {
  const { t } = useTranslation();
  useEffect(() => subscribeToWorkflowAttentionNotifications(t), [t]);
  useEffect(() => connectOperatePrivateAccess(), []);
  useEffect(() => {
    const notices = new Set<string>();
    const removeNotice = (key: string) => {
      notify.dismiss(key);
      useNotificationCenterStore.getState().removeItem(key);
      notices.delete(key);
    };
    const sync = (prompts: OperatePrivateAccessPrompt[]) => {
      const activeKeys = new Set(prompts.map(prompt => `operate-private-access:${prompt.id}`));
      for (const key of notices) if (!activeKeys.has(key)) removeNotice(key);
      for (const prompt of prompts) {
        const key = `operate-private-access:${prompt.id}`;
        if (notices.has(key)) continue;
        notify.actionRequired(t('secretRequest.title', 'Private information requested'), {
          notificationKey: key,
          description: `${prompt.toolName} · ${prompt.destination}`,
          actions: [{
            label: t('secretRequest.openRequest', 'Open request'),
            variant: 'primary',
            onClick: () => {
              if (!operatePrivateAccess.getState().some(item => item.id === prompt.id)) return;
              useAppStore.getState().setMode('Implement');
              openWorkflowRun030({
                scope: { source: prompt.source, systemStartId: prompt.systemStartId },
                conversationId: prompt.source.owner.planId, activationId: prompt.activationId,
              });
            },
          }],
        });
        notices.add(key);
      }
    };
    const stop = operatePrivateAccess.subscribe(sync);
    sync(operatePrivateAccess.getState());
    return () => {
      stop();
      for (const key of notices) removeNotice(key);
    };
  }, [t]);
  return null;
};
