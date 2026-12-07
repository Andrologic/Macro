import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChatTurn } from '../chat/ChatTurn';
import { ChatTextComposer } from '../chat/ChatTextComposer';
import type { RunAttestedHumanAnswer030, RunHumanOccurrence030, RunHumanRequest030, RunRead030 } from '../../types/agsdlRunUi030';
import {
  humanDuration030, humanRemainingMs030, humanRequestKey030, mcpApprovalLabel030, nativeCommandSummary030, nativeMcpSummary030, runHumanView030,
  type HumanFormDraft030, type HumanRequestClient030, type HumanSendOutcome030, type ReadHuman030,
} from '../../services/agsdl/humanRequests030';
import { claimHumanAttention030 } from '../../services/agsdl/humanAttention030';
import { notify } from '../ui/toastService';
import { DisclosureSummary } from './DisclosureSummary';
import { ExecutionHumanRequest, type ExecutionHumanAnswer } from './ExecutionHumanRequest';
import { useAgsdlTranslation } from './useAgsdlTranslation';

export interface ConversationRequestEntry030 {
  request: RunHumanRequest030;
  content: ReactNode;
}

export interface HumanRequests030Props {
  requests: RunRead030<readonly RunHumanRequest030[]>;
  client: HumanRequestClient030;
  captureKey?: string;
  readOnly?: boolean;
  pendingOnly?: boolean;
  conversation?: {
    composer: HTMLDivElement | null;
    questionId?: string;
    onQuestionSelect: (id: string) => void;
    renderTranscript: (entries: readonly ConversationRequestEntry030[], notice?: ReactNode) => ReactNode;
  };
  /** Navigate to this exact scope/request, including from the notification centre. */
  onOpenRequest: (target: Parameters<ReadHuman030>[0]) => void | Promise<void>;
  onOpenOccurrence: (activation: Extract<RunHumanOccurrence030['activation'], { kind: 'available' }>) => void;
  suppressNotification?: (request: RunHumanRequest030) => boolean;
  onRequestUpdated?: () => void;
  showRequest?: (request: RunHumanRequest030) => boolean;
  showOccurrence?: (occurrence: RunHumanOccurrence030) => boolean;
}

function AttestedAnswer({ answer }: { answer: RunAttestedHumanAnswer030 }) {
  const { t } = useAgsdlTranslation();
  const a = answer.answer;
  return <div className="space-y-1 rounded border border-border p-2" data-human-answer>
    <h4 className="font-medium">{t('agsdl.human030.recordedAnswer')}</h4>
    {a.kind === 'question' ? <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{a.answerJson}</p> : <>
      <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{a.kind === 'approval' ? a.choice : t(`agsdl.human030.decision.${a.decision}`)}</p>
      <p>{t('agsdl.human030.comment')}</p>
      <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{a.comment === '' ? t('agsdl.human030.noComment') : a.comment}</p>
    </>}
    <p className="text-muted-foreground">{t(`agsdl.human030.origin.${answer.origin}`)}</p>
  </div>;
}

function McpApprovalArguments({ mcp, pending }: {
  mcp: NonNullable<ReturnType<typeof nativeMcpSummary030>>;
  pending: boolean;
}) {
  const { t } = useAgsdlTranslation();
  const [expanded, setExpanded] = useState(false);
  const full = useMemo(() => expanded ? mcp.fullArguments() : null, [expanded, mcp]);
  const id = useId();
  return <>
    {(pending || expanded) && <pre id={id} className="max-h-64 overflow-auto whitespace-pre-wrap rounded bg-muted/60 p-2" tabIndex={0}>
      {full ?? mcp.preview}
    </pre>}
    {(!pending || mcp.truncated) && <button type="button" aria-expanded={expanded} aria-controls={pending || expanded ? id : undefined}
      className="underline" onClick={() => setExpanded(!expanded)}>
      {t(expanded ? 'agsdl.human030.hideFullArguments' : 'agsdl.human030.showFullArguments')}
    </button>}
  </>;
}

function HumanRequestCard030({ request, client, captureKey, fresh, onOpenRequest, onOpenOccurrence, showOccurrence, suppressNotification, onRequestUpdated, conversation }: {
  request: RunHumanRequest030; client: HumanRequestClient030; captureKey?: string; fresh: boolean;
  onOpenRequest: HumanRequests030Props['onOpenRequest'];
  onOpenOccurrence: HumanRequests030Props['onOpenOccurrence'];
  showOccurrence: HumanRequests030Props['showOccurrence'];
  suppressNotification: HumanRequests030Props['suppressNotification'];
  onRequestUpdated: HumanRequests030Props['onRequestUpdated'];
  conversation?: HumanRequests030Props['conversation'];
}) {
  const { t } = useAgsdlTranslation();
  const headingId = useId();
  const card = useRef<HTMLElement>(null);
  const [draft, setDraft] = useState<HumanFormDraft030>(() => {
    try { return client.loadDraft(request) ?? { choice: null, text: '' }; }
    catch { return { choice: null, text: '' }; }
  });
  const [storageFailed, setStorageFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [attempt, setAttempt] = useState<{ result: HumanSendOutcome030['result']; request: RunHumanRequest030 }>();
  const outcome = attempt?.result;
  const working = useRef(false);
  let blocked = true;
  let revisionStale = false;
  let storageUnavailable = false;
  try { blocked = client.blocked(request); revisionStale = client.stale(request); } catch { storageUnavailable = true; }
  const content = request.content;
  const actionJson = content.kind === 'actionApproval' ? content.actionJson : null;
  const mcp = useMemo(() => actionJson === null ? null : nativeMcpSummary030(actionJson), [actionJson]);
  const command = useMemo(() => actionJson === null || mcp ? null : nativeCommandSummary030(actionJson), [actionJson, mcp]);
  const qualified = content.kind !== 'unclassified' && (content.kind !== 'question' || content.answerContract.kind === 'available');
  const editable = request.state.kind === 'open' && fresh && !readFailed && !revisionStale && !blocked && !storageUnavailable && qualified && !busy;
  const open = editable && !storageFailed;
  const view = mcp && content.kind === 'actionApproval'
    ? { kind: 'actionApproval' as const, title: mcpApprovalLabel030(content.title), message: '' }
    : runHumanView030(request, { plan: t('agsdl.human030.plan'), question: t('agsdl.human030.question'), unknown: t('agsdl.human030.unknown') });

  useEffect(() => {
    if (!fresh || request.state.kind !== 'open' || !qualified || suppressNotification?.(request)) return;
    if (!claimHumanAttention030(request)) return;
    notify.actionRequired(t('agsdl.human030.notification'), {
      description: view.title,
      notificationKey: `human030:${humanRequestKey030(request)}`,
      actions: [{ label: t('agsdl.human030.openRequest'), onClick: async () => {
        await onOpenRequest({ scope: request.scope, requestId: request.id });
        card.current?.focus();
        card.current?.scrollIntoView?.({ block: 'nearest' });
      } }],
    });
  }, [fresh, request, qualified, view.title, onOpenRequest, t, suppressNotification]);

  const saveDraft = (next: HumanFormDraft030) => {
    setDraft(next);
    try { client.saveDraft(request, next); setStorageFailed(false); }
    catch { setStorageFailed(true); }
  };
  const send = async (answer: ExecutionHumanAnswer) => {
    if (!open || working.current) return;
    working.current = true; setBusy(true);
    try {
      const next = await client.send(request, answer, captureKey);
      setAttempt({ result: next.result, request: next.current ?? request });
      setReadFailed(next.readFailed);
      if (next.result?.kind === 'received' || (next.current && next.current.state.kind !== 'open')) onRequestUpdated?.();
    } catch {
      setReadFailed(true);
      setAttempt({ result: { kind: 'uncertain', code: 'UNCERTAIN', receiptId: null }, request });
    } finally { working.current = false; setBusy(false); }
  };
  const refresh = async () => {
    if (working.current) return;
    working.current = true; setBusy(true);
    try { await client.refresh(request, captureKey); setReadFailed(false); }
    catch { setReadFailed(true); }
    finally { working.current = false; setBusy(false); }
  };
  const state = request.state;
  const resolution = 'resolution' in state ? state.resolution : null;
  const answer = state.kind === 'submitted' ? state.answer : resolution?.answer;
  const clock = request.clock.kind === 'available' ? request.clock.value : null;
  const remaining = clock ? humanRemainingMs030(clock) : null;
  const refreshNeeded = !fresh || readFailed || revisionStale || blocked;
  const refreshButton = <button type="button" className="rounded border border-border px-2 py-1 hover:bg-accent disabled:opacity-50" disabled={busy} onClick={() => void refresh()}>{t('agsdl.human030.refresh')}</button>;
  const sendNotice = storageFailed || storageUnavailable ? t('agsdl.human030.storageFailed')
    : blocked || outcome?.kind === 'uncertain' ? t('agsdl.human030.sendUncertain')
    : outcome?.kind === 'refused' ? outcome.refusal.message : undefined;
  if (conversation && content.kind === 'question') {
    const active = request.state.kind === 'open' && request.id === conversation.questionId;
    const reply = answer?.answer.kind === 'question' ? answer.answer.answerJson : undefined;
    return <article ref={card} tabIndex={-1} data-human-request={request.id} className="space-y-4 focus:outline-none">
      <ChatTurn role="assistant" content={content.question}>
        {content.expectedResponse && <p className="mt-1 text-xs text-muted-foreground">{content.expectedResponse}</p>}
        {!active && request.state.kind === 'open' && <button type="button" className="mt-2 text-xs text-primary hover:underline"
          onClick={() => conversation.onQuestionSelect(request.id)}>{t('agsdl.inbox.action.answer')}</button>}
        {!qualified && <p role="status" className="text-xs text-muted-foreground">{t('agsdl.human030.questionUnavailable')}</p>}
        {request.state.kind === 'open' && refreshNeeded && refreshButton}
      </ChatTurn>
      {reply !== undefined && <ChatTurn role="user" content={reply} />}
      {active && conversation.composer && createPortal(<>
        <ChatTextComposer value={draft.text} onChange={text => saveDraft({ ...draft, text })} onSend={() => void send({ kind: 'question', answer: draft.text })}
          disabled={!editable} sendDisabled={!open} busy={busy}>
          {sendNotice && <p role="alert">{sendNotice}</p>}
        </ChatTextComposer>
      </>, conversation.composer)}
    </article>;
  }
  if (conversation && content.kind === 'flowChoice') {
    const choice = answer?.answer.kind === 'approval' ? answer.answer.choice : undefined;
    return <article ref={card} tabIndex={-1} data-human-request={request.id} className="space-y-4 focus:outline-none">
      <ChatTurn role="assistant" content={content.title}>
        {content.description && <p className="whitespace-pre-wrap">{content.description}</p>}
        {content.messageJson && <details className="mt-2 text-xs text-muted-foreground">
          <DisclosureSummary>{t('agsdl.human030.messageDetails')}</DisclosureSummary>
          <pre className="whitespace-pre-wrap [overflow-wrap:anywhere]">{content.messageJson}</pre>
        </details>}
        {state.kind === 'open' && <div className="mt-3 flex flex-wrap items-center gap-2">
          {content.choices.map(value => <button key={value} type="button" disabled={!open}
            className="min-h-8 rounded-md border border-border px-3 text-xs hover:bg-accent disabled:opacity-50"
            onClick={() => void send({ kind: 'approval', choice: value, comment: draft.text })}>{value}</button>)}
          {refreshNeeded && refreshButton}
        </div>}
        {state.kind === 'open' && <details className="mt-2 text-xs text-muted-foreground">
          <summary>{t('agsdl.human030.comment')}</summary>
          <textarea aria-label={t('agsdl.human030.comment')} className="mt-1 w-full rounded-md border border-border bg-background p-2" rows={2}
            value={draft.text} readOnly={!editable} onChange={event => saveDraft({ ...draft, text: event.target.value })} />
        </details>}
        {sendNotice && <p role="alert" className="text-xs">{sendNotice}</p>}
      </ChatTurn>
      {choice !== undefined && <ChatTurn role="user" content={choice} />}
    </article>;
  }
  return <article ref={card} tabIndex={-1} aria-labelledby={headingId} className="min-w-0 space-y-3 rounded-lg border border-border bg-card p-3 text-xs focus:outline focus:outline-1 focus:outline-ring" data-human-request={request.id}>
    <header className="flex flex-wrap items-center justify-between gap-2">
      <h3 id={headingId} className="break-words text-sm font-semibold">{view.title}</h3>
      <div className="flex flex-wrap items-center gap-2">
        <p role="status" className={state.kind === 'open' ? 'rounded bg-primary/10 px-2 py-0.5 font-medium text-primary' : 'text-muted-foreground'}>{t(`agsdl.human030.state.${state.kind}`)}</p>
        {refreshNeeded && refreshButton}
      </div>
    </header>
    {command && <div className="space-y-2" data-native-command-summary>
      <p>{t('agsdl.human030.nativeCommandHint')}</p>
      <dl className="space-y-1 [overflow-wrap:anywhere]">
        <dt className="text-muted-foreground">{t('agsdl.human030.command')}</dt><dd className="whitespace-pre-wrap">{command.command}</dd>
        <dt className="text-muted-foreground">{t('agsdl.human030.file')}</dt><dd className="whitespace-pre-wrap">{command.file}</dd>
        <dt className="text-muted-foreground">{t('agsdl.human030.cwd')}</dt><dd className="whitespace-pre-wrap">{command.cwd}</dd>
      </dl>
    </div>}
    {mcp && <dl className="space-y-1 [overflow-wrap:anywhere]" data-native-mcp-summary>
      <dt className="text-muted-foreground">{t('agsdl.human030.mcpServer')}</dt><dd>{mcp.server}</dd>
      <dt className="text-muted-foreground">{t('agsdl.human030.mcpTool')}</dt><dd>{mcp.tool}</dd>
      <dt className="text-muted-foreground">{t('agsdl.human030.mcpArguments')}</dt>
      <dd><McpApprovalArguments key={`${request.revision}:${state.kind}`} mcp={mcp} pending={state.kind === 'open'} /></dd>
    </dl>}
    {state.kind !== "open" && <details><summary>{t("agsdl.human030.draftHint")}</summary>
      <ExecutionHumanRequest request={view} labels={{ choice: t("agsdl.human030.choice"), comment: t("agsdl.human030.comment"), answer: t("agsdl.human030.answer"), submit: t("agsdl.human030.submit"), approve: t("agsdl.human030.approve"), reject: t("agsdl.human030.reject"), failed: t("agsdl.human030.sendUncertain") }} open={false} onAnswer={send} draft={draft} titleInHeader />
    </details>}
    {state.kind === "open" && <ExecutionHumanRequest request={view} labels={{ choice: t('agsdl.human030.choice'), comment: t('agsdl.human030.comment'), answer: t('agsdl.human030.answer'),
      submit: t('agsdl.human030.submit'), approve: t('agsdl.human030.approve'), reject: t('agsdl.human030.reject'), failed: t('agsdl.human030.sendUncertain'),
      messageDetails: content.kind === 'flowChoice' ? t('agsdl.human030.messageDetails') : content.kind === 'actionApproval' && !mcp ? t('agsdl.human030.actionDetails')
        : view.kind === 'plan' && view.message.length > 480 ? t('agsdl.human030.planDetails')
        : view.kind === 'question' ? t('agsdl.human030.questionDetails') : undefined }}
      open={open} editable={editable} onAnswer={send} draft={draft} onDraftChange={saveDraft} titleInHeader />}
    {state.kind !== 'open' && (draft.choice !== null || draft.text !== '') && <p className="text-muted-foreground">{t('agsdl.human030.draftHint')}</p>}
    {resolution && <p data-human-reason>{t(`agsdl.human030.reason.${resolution.reason}`)}</p>}
    {answer && <AttestedAnswer answer={answer} />}
    {resolution && !answer && <p>{t('agsdl.human030.noAnswer')}</p>}
    {resolution && answer && <p>{t(resolution.accepted ? 'agsdl.human030.answerAccepted' : 'agsdl.human030.answerNotAccepted')}</p>}
    {state.kind === 'uncertain' && <p>{t(state.phase === 'afterResolution' ? 'agsdl.human030.uncertainAfter' : 'agsdl.human030.uncertainBefore')}</p>}
    {outcome?.kind === 'refused' && (state.kind === 'open' || attempt?.request === request) && <div role="alert">
      <p>{t(state.kind === 'open' && (outcome.refusal.code === 'CONFLICT' || outcome.refusal.code === 'REVISION_CONFLICT') ? 'agsdl.human030.conflict' : 'agsdl.human030.refused')}</p>
      <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{outcome.refusal.message}</p>
    </div>}
    {state.kind === 'open' && !storageUnavailable && (blocked || outcome?.kind === 'uncertain') && <p role="alert">{t('agsdl.human030.sendUncertain')}</p>}
    {(storageFailed || storageUnavailable) && <p role="alert">{t('agsdl.human030.storageFailed')}</p>}
    {(!fresh || readFailed || revisionStale) && <p role="alert">{t('agsdl.human030.stale')}</p>}
    <details className="agsdl-run-details border-t border-border pt-2"><DisclosureSummary>{t("agsdl.viewer.technicalDetails")}</DisclosureSummary>
    {!refreshNeeded && refreshButton}
    {request.occurrences.map((occurrence, index) => {
      if (showOccurrence && !showOccurrence(occurrence)) return null;
      const activation = occurrence.activation;
      return <p key={occurrence.workId}>{activation.kind === 'available'
        ? <button type="button" className="underline disabled:opacity-50" disabled={!!showOccurrence && !fresh} onClick={() => onOpenOccurrence(activation)}>{t('agsdl.human030.openOccurrence', { number: index + 1 })}</button>
        : t('agsdl.human030.occurrenceUnavailable', { number: index + 1 })}</p>;
    })}
    {content.kind === 'actionApproval' && <p className="text-muted-foreground">{t('agsdl.human030.askHint')}</p>}
    {content.kind === 'flowChoice' && <p className="text-muted-foreground">{t('agsdl.human030.choiceHint')}</p>}
    {content.kind === 'plan' && <p className="text-muted-foreground">{t('agsdl.human030.planHint')}</p>}
    {content.kind === 'unclassified' && <p role="alert">{t('agsdl.human030.purposeUnavailable')}</p>}
    {content.kind === 'question' && (content.answerContract.kind === 'available' ? <>
      <p>{t('agsdl.human030.questionHint')}</p>
      <details className="min-w-0"><summary>{t('agsdl.human030.answerFormat')}</summary>
        <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{content.answerContract.value.protocol}</p>
        <pre className="whitespace-pre-wrap [overflow-wrap:anywhere]">{content.answerContract.value.schemaJson}</pre>
      </details>
    </> : <p role="alert">{t('agsdl.human030.questionUnavailable')}</p>)}
    <div className="space-y-1 text-muted-foreground" data-human-clock>
      <p>{t('agsdl.human030.clockHint')}</p>
      {!clock ? <p>{t('agsdl.human030.clockUnavailable')}</p> : <>
        <p>{remaining === null ? t('agsdl.human030.noDeadline') : t('agsdl.human030.remaining', { duration: humanDuration030(remaining) })}</p>
        {remaining === '0' && state.kind === 'open' && <p>{t('agsdl.human030.deadlineObserved')}</p>}
        {clock.works.map((work, index) => <p key={work.workId}>
          {t(work.machinePaused ? 'agsdl.human030.machinePaused' : 'agsdl.human030.machineRunning', { number: index + 1 })}{' '}
          {work.machineRemainingMs === null ? t('agsdl.human030.noBudget') : t('agsdl.human030.machineRemaining', { duration: humanDuration030(work.machineRemainingMs) })}
        </p>)}
      </>}
    </div>
    </details>
  </article>;
}

/** Receives only a complete typed read. Retained stale requests remain readable
 * but cannot be answered. The execution store and IPC stay outside this view. */
export function HumanRequests030({ requests, client, captureKey, readOnly, pendingOnly, onOpenRequest, onOpenOccurrence, showRequest, showOccurrence, suppressNotification, onRequestUpdated, conversation }: HumanRequests030Props) {
  const { t } = useAgsdlTranslation();
  useSyncExternalStore(client.subscribeReadbacks, client.readbackVersion, client.readbackVersion);
  const items = requests.kind === 'ready' ? requests.value : requests.kind === 'loading' || requests.kind === 'stale' ? requests.retained : null;
  const visible = items?.map(request => client.currentRequest(request, captureKey)).filter(request =>
    (!pendingOnly || request.state.kind === 'open') && (!showRequest || showRequest(request)));
  if (pendingOnly && !visible?.length) return null;
  const entries = (visible ?? []).map(request => ({ request, content:
    <HumanRequestCard030 key={humanRequestKey030(request)} request={request} client={client} captureKey={captureKey}
      fresh={!readOnly && requests.kind === 'ready'} onOpenRequest={onOpenRequest} onOpenOccurrence={onOpenOccurrence}
      showOccurrence={showOccurrence} suppressNotification={suppressNotification} onRequestUpdated={onRequestUpdated} conversation={conversation} />,
  }));
  const availability = <>
    {requests.kind === 'error' && <p role="alert">{t('agsdl.run030.readFailed')}</p>}
    {requests.kind === 'unavailable' && <p>{t('agsdl.human030.unavailable')}</p>}
    {requests.kind === 'loading' && <p role="status">{t('agsdl.human030.loading')}</p>}
    {(readOnly || requests.kind === 'stale') && <p role="alert">{t('agsdl.human030.stale')}</p>}
  </>;
  if (conversation) return conversation.renderTranscript(entries, availability);
  return <section className="min-w-0 space-y-2 text-xs" aria-label={t('agsdl.human030.title')}>
    <h2 className="font-medium">{t('agsdl.human030.title')}</h2>
    {availability}
    {requests.kind === 'ready' && visible?.length === 0 && <p>{t('agsdl.human030.empty')}</p>}
    {entries.map(entry => entry.content)}
  </section>;
}
