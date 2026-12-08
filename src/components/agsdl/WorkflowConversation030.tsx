import { useState, type ReactNode } from 'react';
import { ChatConversationPanel, ChatFooter, ChatHeader, ChatSurface, ChatTranscript, ChatWorkflowBadge } from '../chat/ChatLayout';
import { sameHumanScope030 } from '../../services/agsdl/humanRequests030';
import { retainedRunValue030, type RunInspection030 } from '../../services/agsdl/runtimeProjection030';
import { workflowHumanInstances030 } from '../../services/operateInboxModel';
import { Messages030 } from './Messages030';
import type { HumanRequests030Props } from './HumanRequests030';
import { useAgsdlTranslation } from './useAgsdlTranslation';

type ConversationRequests = NonNullable<HumanRequests030Props['conversation']>;

export function WorkflowConversation030({ run, title, instanceId, requestId, stale, readFailed, refresh, openRun, headerActions, renderHumans }: {
  run: RunInspection030;
  title: string;
  instanceId?: string;
  requestId?: string;
  stale: boolean;
  readFailed: boolean;
  refresh: () => void;
  openRun: () => void;
  headerActions?: ReactNode;
  renderHumans: (chat: ConversationRequests) => ReactNode;
}) {
  const { t } = useAgsdlTranslation();
  const [composer, setComposer] = useState<HTMLDivElement | null>(null);
  const [questionSelection, setQuestionSelection] = useState<{ requested?: string; selected: string }>();
  const questions = (retainedRunValue030(run.state.humans) ?? []).filter(request => {
    if (request.state.kind !== 'open' || request.content.kind !== 'question' ||
      !sameHumanScope030(request.scope, run.state.scope)) return false;
    const instances = workflowHumanInstances030(run, request);
    return instanceId ? instances.has(instanceId) : instances.size === 0;
  });
  const preferred = questionSelection?.requested === requestId ? questionSelection?.selected ?? requestId : requestId;
  const questionId = questions.find(question => question.id === preferred)?.id ?? questions[0]?.id;
  return <ChatSurface>
    <ChatConversationPanel aria-label={t(instanceId ? 'agsdl.run030.instance' : 'agsdl.run030.monitor')} role="region">
      <ChatHeader className="h-14 shrink-0 border-b border-border/50">
        <div className="flex min-w-0 items-center gap-3">
          <ChatWorkflowBadge icon="workflow" label={t('agsdl.run030.openRunInspector')} onClick={openRun} />
          <h1 className="truncate text-sm font-medium text-foreground" title={title}>{title}</h1>
        </div>
        <div className="flex shrink-0 items-center gap-2">{headerActions}</div>
      </ChatHeader>
      <ChatTranscript className="flex-1 px-12 pt-8 pb-4">
        <div className="mx-auto max-w-4xl">
          {readFailed && <p role="alert" className="mb-3 text-xs text-muted-foreground">{t('agsdl.run030.readFailed')}</p>}
          {renderHumans({
            composer,
            questionId,
            onQuestionSelect: selected => setQuestionSelection({ requested: requestId, selected }),
            renderTranscript: (requests = [], notice) => <Messages030 instanceId={instanceId}
              run={run} stale={stale} refresh={refresh} conversation
              composer={composer} replying={!!questionId} requests={requests} notice={notice} />,
          })}
        </div>
      </ChatTranscript>
      <ChatFooter className="shrink-0 px-3 [&:has(>div:empty)]:hidden">
        <div ref={setComposer} className="w-full max-w-3xl mx-auto space-y-3" />
      </ChatFooter>
    </ChatConversationPanel>
  </ChatSurface>;
}
