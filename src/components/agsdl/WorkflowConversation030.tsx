import { useState, type ReactNode, type Ref } from 'react';
import { chatHeaderIconClass, ChatConversationPanel, ChatFooter, ChatHeader, ChatTranscript, ChatWorkflowBadge } from '../chat/ChatLayout';
import { ChatTextComposer } from '../chat/ChatTextComposer';
import { Icon } from '../ui/Icon';
import type { RunInspection030 } from '../../services/agsdl/runtimeProjection030';
import { Messages030 } from './Messages030';
import type { HumanRequests030Props } from './HumanRequests030';
import { useAgsdlTranslation } from './useAgsdlTranslation';

type ConversationRequests = NonNullable<HumanRequests030Props['conversation']>;

export function WorkflowChatFrame030({ title, instanceId, openRun, composerRef, children }: {
  title: string;
  instanceId?: string;
  openRun?: () => void;
  composerRef?: Ref<HTMLDivElement>;
  children: ReactNode;
}) {
  const { t } = useAgsdlTranslation();
  return <ChatConversationPanel aria-label={t(instanceId ? 'agsdl.run030.instance' : 'agsdl.run030.monitor')} role="region">
    <ChatHeader className="h-14 shrink-0 border-b border-border/50">
      <div className="flex min-w-0 items-center gap-3">
        {openRun ? <ChatWorkflowBadge icon="workflow" label={t('agsdl.run030.openRunInspector')} onClick={openRun} />
          : <span className={chatHeaderIconClass}><Icon name="workflow" size={14} className="text-primary" /></span>}
        <h1 className="truncate text-sm font-medium text-foreground" title={title}>{title}</h1>
      </div>
    </ChatHeader>
    <ChatTranscript className="flex-1 px-12 pt-8 pb-4">
      <div className="mx-auto max-w-4xl">{children}</div>
    </ChatTranscript>
    <ChatFooter className="shrink-0 px-3">
      <div ref={composerRef} className="w-full max-w-3xl mx-auto space-y-3">
        {!composerRef && <ChatTextComposer value="" onChange={() => {}} onSend={() => {}} disabled />}
      </div>
    </ChatFooter>
  </ChatConversationPanel>;
}

export function WorkflowConversation030({ run, title, instanceId, requestId, stale, readFailed, refresh, openRun, renderHumans }: {
  run: RunInspection030;
  title: string;
  instanceId?: string;
  requestId?: string;
  stale: boolean;
  readFailed: boolean;
  refresh: () => void;
  openRun: () => void;
  renderHumans: (chat: ConversationRequests) => ReactNode;
}) {
  const { t } = useAgsdlTranslation();
  const [composer, setComposer] = useState<HTMLDivElement | null>(null);
  const [selection, setSelection] = useState<{ requested?: string; selected: string }>();
  const preferred = selection && selection.requested === requestId ? selection.selected : requestId;
  return <WorkflowChatFrame030 title={title} instanceId={instanceId} openRun={openRun} composerRef={setComposer}>
    {readFailed && <p role="alert" className="mb-3 text-xs text-muted-foreground">{t('agsdl.run030.readFailed')}</p>}
    {renderHumans({
      composer,
      requestId: preferred,
      onRequestSelect: selected => setSelection({ requested: requestId, selected }),
      renderTranscript: (requests = [], notice, replying = false) => <Messages030 instanceId={instanceId}
        run={run} stale={stale || (replying && requests.length === 0)} refresh={refresh} conversation
        composer={composer} replying={replying && requests.length > 0} requests={requests} notice={notice} />,
    })}
  </WorkflowChatFrame030>;
}
