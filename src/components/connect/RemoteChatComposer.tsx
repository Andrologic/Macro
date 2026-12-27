import { ToolApprovalFooter } from '../chat/ToolApprovalFooter';
import type { ApprovalControl } from '../../services/macroPilot/remoteApprovals';
import { PilotClientError } from '../../services/macroPilot/clientError';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { recordQuestionnaireAnswer } from '../../services/chatQuestionnaires';
import { QuestionnaireFooter } from '../chat/QuestionnaireFooter';
import { ChatTextComposer } from '../chat/ChatTextComposer';
import { ChatPlainText, ChatTurn } from '../chat/ChatTurn';
import { ChatComposerNotice, ChatComposerNoticeStack } from '../chat/ChatComposerNotices';
import { Monitor, X } from 'lucide-react';
import { SpinnerIcon } from '../ui/SpinnerIcon';
import { notify } from '../ui/toastService';
import { Button } from '../ui/Button';
import { useTranslation } from 'react-i18next';
import type { ChatInteraction, ConsumerReader, ReaderPanel, ReaderReply } from '../../services/macroPilot/consumerReader';
import { remoteMessageLimit, type QuestionControl, type RemoteChatOutbox } from '../../services/macroPilot/remoteChat';
import { ChatConversationHeader, ChatFooter, chatComposerWidthClass, chatInteractionWidthClass } from '../chat/ChatLayout';

export function RemoteChatHeader({ title, computer, close, children }: {
  title: string; computer: string; close(): void; children?: React.ReactNode;
}) {
  const { t } = useTranslation();
  return <ChatConversationHeader title={title} subtitle={computer}
    icon={<Monitor className="text-primary" size={14} aria-hidden />}>
    {children}
    <Button size="sm" variant="ghost" aria-label={t('common.close')} onClick={close}><X size={15}/></Button>
  </ChatConversationHeader>;
}

export function OutgoingMessage({ text }: { text: string }) {
  const { t } = useTranslation();
  const bubble = useRef<HTMLElement>(null);
  useLayoutEffect(() => { bubble.current?.scrollIntoView?.({ block: 'nearest' }); }, []);
  return <article ref={bubble} aria-label={t('settings.connectReader.role.user')} data-chat-message-role="user">
    <ChatTurn role="user">
      <ChatPlainText role="user">{text.trim()}</ChatPlainText>
      <span className="absolute bottom-2 right-2 flex size-7 items-center justify-center">
        <SpinnerIcon size={13} className="text-muted-foreground" label={t('settings.connectReader.sendState.pending')} />
      </span>
    </ChatTurn>
  </article>;
}

export function SendingFooter() {
  const { t } = useTranslation();
  return <ChatFooter className="shrink-0 px-3">
    <div className={chatComposerWidthClass}>
      <ChatTextComposer value="" busy placeholder={t('settings.connectReader.write')} onChange={() => {}} onSend={() => {}} />
    </div>
  </ChatFooter>;
}

export function RemoteChatComposer({ reader, outbox, panelKey, reply, stopAction }: {
  stopAction?: ReturnType<typeof useRemoteInteraction>['stopAction']; reader: ConsumerReader; outbox: RemoteChatOutbox; panelKey: string; reply: ReaderReply;
}) {
  const { t } = useTranslation();
  const { text, status } = useSyncExternalStore(outbox.subscribe, () => outbox.get(reply.ref));
  const pending = status === 'pending';
  const uncertain = status === 'uncertain';
  const length = Array.from(text).length;
  const tooLong = length > remoteMessageLimit;
  const disabled = pending || Boolean(reply.blocked) || !text.trim() || tooLong;
  const send = () => { if (!disabled) void reader.sendMessage(panelKey, reply); };
  const notice = tooLong ? t('settings.connectReader.limitMessage', { count: remoteMessageLimit })
    : status !== 'idle' ? t(`settings.connectReader.sendState.${status}`)
    : reply.blocked && reply.blocked !== 'generating' ? t(`settings.connectReader.attention.${reply.blocked}`) : null;
  if (reply.blocked === 'tool_approval') return <ChatComposerNoticeStack>
    <ChatComposerNotice tone="neutral" icon="alert-circle">{t('settings.connectReader.attention.tool_approval')}</ChatComposerNotice>
  </ChatComposerNoticeStack>;
  return <>
    {notice && <ChatComposerNoticeStack>
      <ChatComposerNotice tone="neutral" icon="alert-circle">{notice}</ChatComposerNotice>
    </ChatComposerNoticeStack>}
    <ChatFooter className="shrink-0 px-3">
      <div className={chatComposerWidthClass}>
        <ChatTextComposer value={text} onChange={value => outbox.edit(reply.ref, value)} onSend={send}
          placeholder={t('settings.connectReader.write')} sendDisabled={disabled} busy={pending} readOnly={uncertain}
          stopAction={uncertain ? undefined : stopAction} submitOnEnter={!uncertain}
          submitLabel={uncertain ? t('common.retry') : undefined} />
      </div>
    </ChatFooter>
  </>;
}

// One capture per displayed conversation serves both the footer and the Stop shortcut.
export function useRemoteInteraction(reader: ConsumerReader | null, panel?: ReaderPanel) {
  const { t } = useTranslation();
  const key = panel?.key;
  const revision = !panel?.outgoing && (panel?.reply?.interactionRevision !== undefined || panel?.reply?.approvalRevision !== undefined)
    ? JSON.stringify(panel.reply) : undefined;
  const [capture, setCapture] = useState<{ reader: ConsumerReader; revision: string; control: ChatInteraction }>();
  const [pending, setPending] = useState<ChatInteraction>();
  useEffect(() => {
    if (!reader || !key || !revision) return;
    const displayed = reader.getSnapshot().panels.find(p => p.key === key)?.reply;
    if (!displayed || JSON.stringify(displayed) !== revision) return;
    const unsubscribe = reader.watchInteraction(key, displayed, control => setCapture(control ? { reader, revision, control } : undefined));
    return () => {
      unsubscribe();
      setCapture(undefined);
    };
  }, [reader, key, revision]);
  if (!capture || capture.reader !== reader || capture.revision !== revision) return {};
  const { control } = capture;
  if (control.kind === 'approval') return { approval: control.approval };
  if (control.kind === 'answer') return { question: control.question };
  const stop = async () => {
    setPending(control);
    try { await control.stop(); }
    catch { notify.error(t('settings.connectReader.stopUnconfirmed')); }
    finally { setPending(current => current === control ? undefined : current); }
  };
  return { stopAction: { stop, stopping: pending === control } };
}

export function RemoteQuestionnaire({ question }: { question: QuestionControl }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(question.draft);
  const [pending, setPending] = useState(false);
  const submitting = useRef(false);
  const { steps } = question;
  const currentStep = steps[draft.currentStepIndex]!;
  const save = (next: typeof draft) => {
    question.save(next);
    setDraft(next);
  };
  const answer = async (value: string) => {
    if (submitting.current) return;
    const recorded = recordQuestionnaireAnswer(draft, steps, value);
    if (!recorded) return;
    save(recorded.draft);
    if (!recorded.completed) return;
    submitting.current = true;
    setPending(true);
    try { await question.submit(recorded.draft); }
    catch { notify.error(t('settings.connectReader.answerUnconfirmed')); }
    finally { submitting.current = false; setPending(false); }
  };
  return <ChatFooter className="shrink-0 px-3">
    <div className={chatInteractionWidthClass}>
      <QuestionnaireFooter activeQuestionnaire={{ ...draft, currentStep, totalSteps: steps.length,
        isLastStep: draft.currentStepIndex === steps.length - 1 }}
        answerLimit={remoteMessageLimit} isBusySending={pending} onAnswer={answer}
        onStepChange={currentStepIndex => save({ ...draft, currentStepIndex })}
        onDraftTextChange={value => save({ ...draft, draftTextByStepId: { ...draft.draftTextByStepId, [currentStep.id]: value } })} />
    </div>
  </ChatFooter>;
}

export function RemoteToolApproval({ control, computer }: { control: ApprovalControl; computer: string }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const decide = async (decision: 'once' | 'deny', reason?: string) => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    try { await control.resolve(decision, reason); }
    catch (error) {
      notify.error(error instanceof PilotClientError && error.code === 'validation_failed'
        ? t('settings.connectReader.sendState.invalid') : t('settings.connectReader.approvalUnconfirmed'));
    } finally { submitting.current = false; setBusy(false); }
  };
  return <ChatFooter className="shrink-0 px-3">
    <div className={chatInteractionWidthClass}>
      <ToolApprovalFooter pendingApproval={control.approval} remote={{ computer, canApprove: control.canApprove, busy }}
        onAllowOnce={() => decide('once')} onDeny={reason => decide('deny', reason)} />
    </div>
  </ChatFooter>;
}
