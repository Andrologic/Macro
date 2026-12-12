import { useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChatTextTurn } from '../chat/ChatTurn';
import { ConversationDecision030, decisionLabels } from './ConversationDecision030';
import { ChatTextComposer } from '../chat/ChatTextComposer';
import type { RunAttestedHumanAnswer030, RunHumanOccurrence030, RunHumanRequest030, RunRead030 } from '../../types/agsdlRunUi030';
import {
  humanDuration030, humanRemainingMs030, humanRequestKey030, mcpApprovalLabel030, nativeCommandSummary030, nativeMcpSummary030, runHumanView030,
  type HumanFormDraft030, type HumanRequestClient030, type HumanSendOutcome030,
} from '../../services/agsdl/humanRequests030';
import { DisclosureSummary } from './DisclosureSummary';
import { ExecutionHumanRequest, type ExecutionHumanAnswer } from './ExecutionHumanRequest';
import { useAgsdlTranslation } from './useAgsdlTranslation';
import { PrivateAccessCard } from '../ui/PrivateAccessCard';
import { demoPrivateAccess } from '../../demo/privateAccess';

export interface ConversationRequestEntry030 {
  request: RunHumanRequest030;
  content: ReactNode;
}

export interface HumanRequests030Props {
  requests: RunRead030<readonly RunHumanRequest030[]>;
  client: HumanRequestClient030;
  captureKey?: string;
  readOnly?: boolean;
  inspectOnly?: boolean;
  pendingOnly?: boolean;
  hideEmpty?: boolean;
  onOpenOccurrence?: (activation: Extract<RunHumanOccurrence030['activation'], { kind: 'available' }>) => void;
  conversation?: {
    composer: HTMLDivElement | null;
    requestId?: string;
    title?: string;
    onRequestSelect: (id: string) => void;
    renderTranscript: (entries: readonly ConversationRequestEntry030[], notice?: ReactNode, replying?: boolean) => ReactNode;
  };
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

function approvalMessage(raw: string) {
  try {
    const value = JSON.parse(raw);
    if (typeof value === 'string') return value;
    if (value && typeof value.text === 'string' && Object.keys(value).length === 1) return value.text;
    return raw === '{}' ? '' : raw;
  } catch { return raw; }
}

function HumanRequestCard030({ request, client, captureKey, fresh, inspectOnly, onOpenOccurrence, showOccurrence, onRequestUpdated, conversation }: {
  request: RunHumanRequest030; client: HumanRequestClient030; captureKey?: string; fresh: boolean; inspectOnly?: boolean;
  onOpenOccurrence: HumanRequests030Props['onOpenOccurrence'];
  showOccurrence: HumanRequests030Props['showOccurrence'];
  onRequestUpdated: HumanRequests030Props['onRequestUpdated'];
  conversation?: HumanRequests030Props['conversation'];
}) {
  const { t } = useAgsdlTranslation();
  const headingId = useId();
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
  const editable = !inspectOnly && request.state.kind === 'open' && fresh && !readFailed && !revisionStale && !blocked && !storageUnavailable && qualified && !busy;
  const open = editable && !storageFailed;
  const view = mcp && content.kind === 'actionApproval'
    ? { kind: 'actionApproval' as const, title: mcpApprovalLabel030(content.title), message: '' }
    : runHumanView030(request, { plan: t('agsdl.human030.plan'), question: t('agsdl.human030.question'), unknown: t('agsdl.human030.unknown') });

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
  if (import.meta.env.DEV && import.meta.env.VITE_MACRO_DEMO === 'architect' && request.state.kind === 'open' &&
      request.scope.systemStartId === demoPrivateAccess.runId && request.id === demoPrivateAccess.requestId) {
    return <article tabIndex={-1} data-human-request={request.id} className="max-w-[37rem] rounded-lg focus:outline-none focus:ring-1 focus:ring-ring">
      {!open && <p role="status">{t('agsdl.human030.stale')}</p>}
      <fieldset disabled={!open}>
        <PrivateAccessCard request={demoPrivateAccess.request} simulation onReply={async value => {
          if (!open) throw new Error(t('agsdl.human030.stale'));
          const reply = await client.send(request, {
            kind: 'approval', choice: value === null ? demoPrivateAccess.decline : demoPrivateAccess.allow, comment: '',
          }, captureKey);
          if (reply.result?.kind !== 'received') throw new Error(t('agsdl.human030.sendUncertain'));
          onRequestUpdated?.();
        }} />
      </fieldset>
    </article>;
  }
  const sendNotice = storageFailed || storageUnavailable ? t('agsdl.human030.storageFailed')
    : blocked || outcome?.kind === 'uncertain' ? t('agsdl.human030.sendUncertain')
    : outcome?.kind === 'refused' ? outcome.refusal.message : undefined;
  const actionDetails = <>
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
  </>;
  if (conversation) {
    const active = request.state.kind === 'open' && request.id === conversation.requestId;
    const isQuestion = view.kind === 'question';
    const approve = t('agsdl.human030.approve');
    const reject = t('agsdl.human030.reject');
    const choices = decisionLabels(view.kind === 'approval' ? view.choices : isQuestion ? [] : [
      { value: 'yes', label: approve }, { value: 'no', label: reject },
    ], approve, reject);
    const choice = choices.find(option => option.value === draft.choice);
    const submit = () => {
      if (isQuestion) { void send({ kind: 'question', answer: draft.text }); return; }
      if (!choice) return;
      if (view.kind === 'approval') void send({ kind: 'approval', choice: choice.value, comment: draft.text });
      else if (view.kind === 'plan') void send({ kind: 'plan', approve: choice.value === 'yes', comment: draft.text });
      else void send({ kind: 'decision', decision: choice.value === 'yes' ? 'yes' : 'no', comment: draft.text });
    };
    const message = view.kind === 'approval' ? approvalMessage(view.message) : undefined;
    const recorded = answer?.answer;
    const decision = recorded?.kind === 'approval' ? choices.find(option => option.value === recorded.choice)?.action
      : recorded?.kind === 'decision' ? recorded.decision : undefined;
    const consumed = state.kind === 'consumed' && resolution?.accepted && resolution.reason === 'person';
    const answerLabel = consumed && decision ? t('agsdl.human030.decision.' + decision)
      : recorded?.kind === 'approval' ? recorded.choice : decision === 'yes' ? approve : reject;
    const reply = recorded?.kind === 'question' ? recorded.answerJson
      : recorded && [answerLabel, recorded.comment].filter(Boolean).join('\n\n');
    const deciding = active && !isQuestion && qualified;
    const description = view.description || (deciding && view.kind === 'approval' && choices.some(option => option.action)
      ? t('agsdl.human030.finalChoice') : undefined);
    const showTitle = view.title !== conversation.title || (!view.description && (!message || message === view.title));
    const feedback = <>
      {refreshNeeded && refreshButton}
      {sendNotice && <p role="alert" className="text-sm text-foreground">{sendNotice}</p>}
    </>;
    return <article tabIndex={-1} data-human-request={request.id}
      className="readable-controls min-w-0 space-y-3 rounded-lg focus-visible:ring-1 focus-visible:ring-ring">
      <p className={deciding || consumed ? 'sr-only' : 'text-xs font-medium text-muted-foreground'}
        role="status">{t('agsdl.human030.state.' + state.kind)}</p>
      <ChatTextTurn role="assistant" content={isQuestion ? view.message : ''}
        copyText={view.kind === 'approval'
          ? [...new Set([showTitle && view.title, message, view.description].filter(Boolean))].join('\n\n') : undefined}>
        {!isQuestion && showTitle && <h3 className={consumed ? 'text-xs font-medium text-muted-foreground' : 'font-semibold'}>{view.title}</h3>}
        {message && message !== view.title && message !== view.description &&
          <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{message}</p>}
        {description && <p className="mt-1 whitespace-pre-wrap text-muted-foreground">{description}</p>}
        {view.kind === 'plan' && <p className="whitespace-pre-wrap">{view.message}</p>}
        {view.kind === 'actionApproval' && <div className="mt-2 text-xs">
          {actionDetails}
          {!command && !mcp && <details>
            <DisclosureSummary>{t('agsdl.human030.actionDetails')}</DisclosureSummary>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{view.message}</pre>
          </details>}
        </div>}
        {!active && qualified && request.state.kind === 'open' && <button type="button" className="mt-2 text-xs text-primary hover:underline"
          aria-label={[t('agsdl.inbox.action.answer'), view.title, view.message].filter(Boolean).join(' · ')}
          onClick={() => conversation.onRequestSelect(request.id)}>{t('agsdl.inbox.action.answer')}</button>}
        {!qualified && <p role="status" className="text-xs text-muted-foreground">
          {t(isQuestion ? 'agsdl.human030.questionUnavailable' : 'agsdl.human030.purposeUnavailable')}
        </p>}
      </ChatTextTurn>
      {deciding && conversation.composer && createPortal(
        <ConversationDecision030 choices={choices} draft={draft} onChange={saveDraft} onConfirm={submit}
          editable={editable} canSend={open} busy={busy}>{feedback}</ConversationDecision030>, conversation.composer)}
      {reply !== undefined && <ChatTextTurn role="user" content={reply} />}
      {active && isQuestion && conversation.composer && createPortal(
        <ChatTextComposer value={draft.text} onChange={text => saveDraft({ ...draft, text })} onSend={submit}
          disabled={!editable} sendDisabled={!open} busy={busy} placeholder={t('agsdl.human030.answer')}>
          {feedback}
        </ChatTextComposer>, conversation.composer)}
      {active && !isQuestion && !qualified && feedback}
    </article>;
  }
  return <article tabIndex={-1} aria-labelledby={headingId} className="min-w-0 space-y-3 rounded-lg border border-border bg-card p-3 text-xs focus:outline focus:outline-1 focus:outline-ring" data-human-request={request.id}>
    <header className="flex flex-wrap items-center justify-between gap-2">
      <h3 id={headingId} className="break-words text-sm font-semibold">{view.title}</h3>
      <div className="flex flex-wrap items-center gap-2">
        <p role="status" className={state.kind === 'open' ? 'rounded bg-primary/10 px-2 py-0.5 font-medium text-foreground' : 'text-muted-foreground'}>{t(`agsdl.human030.state.${state.kind}`)}</p>
        {refreshNeeded && refreshButton}
      </div>
    </header>
    {actionDetails}
    {inspectOnly && (view.kind === 'actionApproval' && !command && !mcp
      ? <details><DisclosureSummary>{t('agsdl.human030.actionDetails')}</DisclosureSummary><pre className="max-h-64 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{view.message}</pre></details>
      : view.kind !== 'actionApproval' && <p className="whitespace-pre-wrap">{view.description || view.message}</p>)}
    {!inspectOnly && state.kind !== "open" && <details><summary>{t("agsdl.human030.draftHint")}</summary>
      <ExecutionHumanRequest request={view} labels={{ choice: t("agsdl.human030.choice"), comment: t("agsdl.human030.comment"), answer: t("agsdl.human030.answer"), submit: t("agsdl.human030.submit"), approve: t("agsdl.human030.approve"), reject: t("agsdl.human030.reject"), failed: t("agsdl.human030.sendUncertain") }} open={false} onAnswer={send} draft={draft} titleInHeader />
    </details>}
    {!inspectOnly && state.kind === "open" && <ExecutionHumanRequest request={view} labels={{ choice: t('agsdl.human030.choice'), comment: t('agsdl.human030.comment'), answer: t('agsdl.human030.answer'),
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
    {!conversation && <details className="agsdl-run-details border-t border-border pt-2"><DisclosureSummary>{t("agsdl.viewer.technicalDetails")}</DisclosureSummary>
    {!refreshNeeded && refreshButton}
    {onOpenOccurrence && request.occurrences.map((occurrence, index) => {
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
    </details>}
  </article>;
}

/** Receives only a complete typed read. Retained stale requests remain readable
 * but cannot be answered. The execution store and IPC stay outside this view. */
export function HumanRequests030({ requests, client, captureKey, readOnly, inspectOnly, pendingOnly, hideEmpty, onOpenOccurrence, showRequest, showOccurrence, onRequestUpdated, conversation }: HumanRequests030Props) {
  const { t } = useAgsdlTranslation();
  useSyncExternalStore(client.subscribeReadbacks, client.readbackVersion, client.readbackVersion);
  const items = requests.kind === 'ready' ? requests.value : requests.kind === 'loading' || requests.kind === 'stale' ? requests.retained : null;
  const visible = items?.map(request => client.currentRequest(request, captureKey)).filter(request =>
    (!pendingOnly || request.state.kind === 'open') && (!showRequest || showRequest(request)));
  if (pendingOnly && !visible?.length) return null;
  if (!conversation && hideEmpty && !readOnly && requests.kind === 'ready' && !visible?.length) return null;
  const pending = visible?.filter(request => request.state.kind === 'open');
  const replyTo = conversation?.requestId
    ? pending?.find(request => request.id === conversation.requestId)
    : pending?.length === 1 ? pending[0] : undefined;
  const chat = conversation && { ...conversation, requestId: replyTo?.id };
  const entries = (visible ?? []).map(request => ({ request, content:
    <HumanRequestCard030 key={humanRequestKey030(request)} request={request} client={client} captureKey={captureKey}
      fresh={!readOnly && requests.kind === 'ready'} inspectOnly={inspectOnly} onOpenOccurrence={onOpenOccurrence}
      showOccurrence={showOccurrence} onRequestUpdated={onRequestUpdated} conversation={chat} />,
  }));
  const availability = <>
    {requests.kind === 'error' && <p role="alert">{t('agsdl.run030.readFailed')}</p>}
    {requests.kind === 'unavailable' && <p>{t('agsdl.human030.unavailable')}</p>}
    {requests.kind === 'loading' && <p role="status">{t('agsdl.human030.loading')}</p>}
    {(readOnly || requests.kind === 'stale') && <p role="alert">{t('agsdl.human030.stale')}</p>}
  </>;
  if (conversation) return conversation.renderTranscript(entries, availability, !!pending?.length);
  return <section className="min-w-0 space-y-2 text-xs" aria-label={t('agsdl.human030.title')}>
    <h2 className="font-medium">{t('agsdl.human030.title')}</h2>
    {availability}
    {!hideEmpty && requests.kind === 'ready' && visible?.length === 0 && <p>{t('agsdl.human030.empty')}</p>}
    {entries.map(entry => entry.content)}
  </section>;
}
