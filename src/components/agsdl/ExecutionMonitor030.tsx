import { ChatFooter, ChatHeader, ChatTranscript, chatHeaderIconClass } from '../chat/ChatLayout';
import { Icon } from '../ui/Icon';
import { cn } from '../../utils/cn';
import { Messages030 } from './Messages030';
import { RunOperatorControls030 } from './RunOperatorControls030';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { RunHumanOccurrence030 } from '../../types/agsdlRunUi030';
import type { RunInspection030, RunInspectionAccess030 } from '../../services/agsdl/runtimeProjection030';
import { initialRunSelection030, retainedRunValue030 } from '../../services/agsdl/runtimeProjection030';
import { runOccurrenceKey030, runCaptureKey030 } from '../../services/agsdl/runGraphProjection030';
import { RunHistory030, RunCaptureComparison030 } from './RunHistory030';
import { RunInspector030, ExactContent, knownPhase, type RunGraphBridge030 } from './RunInspector030';
import { RuntimeProjectionView030, type RuntimeSelection030 } from './RuntimeProjectionView030';
import { useAgsdlTranslation } from './useAgsdlTranslation';
import { DisclosureSummary } from './DisclosureSummary';
import type { ConversationRequestEntry030, HumanRequests030Props } from './HumanRequests030';
import { sameHumanScope030 } from '../../services/agsdl/humanRequests030';
import { workflowHumanInstances030 } from '../../services/operateInboxModel';

export interface ExecutionMonitorProps030 {
  readonly canvas?: ReactNode;
  readonly controls?: ReactNode;
  readonly capturedControls?: ReactNode;
  readonly projectPicker?: ReactNode;
  readonly access: RunInspectionAccess030;
  readonly initialRunId?: string;
  /** Keep the requested run selected even when it is absent from history. */
  readonly exactInitialRun?: boolean;
  readonly initialInstanceId?: string;
  readonly conversation?: boolean;
  readonly requestId?: string;
  readonly taskStale?: boolean;
  readonly onSelection?: (id: string | undefined, active: boolean, viewingRun: boolean) => void;
  readonly currentSource?: string;
  readonly renderGraph?: (bridge: RunGraphBridge030) => ReactNode;
  /** Observation only, never a scheduler. Zero disables periodic readback. */
  readonly refreshIntervalMs?: number;
  readonly renderHumans?: (inspection: RunInspection030, pendingOnly: boolean, readOnly: boolean, openOccurrence: (activation: Extract<RunHumanOccurrence030['activation'], { kind: 'available' }>) => void, instanceActivationIds?: ReadonlySet<string>, chat?: HumanRequests030Props['conversation']) => ReactNode;
  readonly openRun?: () => void;
  readonly systemLabel?: string;
  readonly runLabel?: string;
  readonly operate?: { readonly local: boolean; readonly conversationId?: string };
}
function retainedInspection(read: ReturnType<RunInspectionAccess030['getSnapshot']>['runs'][string]) { return retainedRunValue030(read); }

/** Scope changes detach all local selections. Opening only performs readback. */
export function ExecutionMonitor030(props: ExecutionMonitorProps030) {
  return <ScopedMonitor030 key={props.access.scopeKey} {...props} />;
}
function ScopedMonitor030({ canvas, controls, capturedControls, projectPicker, access, initialRunId, exactInitialRun, initialInstanceId, conversation, requestId, taskStale, onSelection, currentSource, renderGraph, refreshIntervalMs = 5000, renderHumans, openRun, operate, systemLabel, runLabel }: ExecutionMonitorProps030) {
  const { t } = useAgsdlTranslation();
  const tr = (key: string) => t(`agsdl.run030.${key}`);
  const subscribe = useCallback((listener: () => void) => access.subscribe(listener), [access]);
  const getSnapshot = useCallback(() => access.getSnapshot(), [access]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [design, setDesign] = useState(!initialRunId);
  const [explicit, setExplicit] = useState(initialRunId);
  const [automatic, setAutomatic] = useState<string>();
  const preferred = explicit ?? automatic;
  const selected = initialInstanceId || (exactInitialRun && preferred === initialRunId) ? initialRunId : snapshot.history.kind === 'ready' ? initialRunSelection030(snapshot, preferred)
    : preferred ?? initialRunSelection030(snapshot);
  useEffect(() => { if (initialRunId) { setExplicit(initialRunId); setDesign(false); } }, [initialRunId]);
  const [comparison, setComparison] = useState<string>();
  const [selections, setSelections] = useState<Record<string, { step?: string; occurrence?: string; runtime?: RuntimeSelection030 }>>({});
  const [readErrors, setReadErrors] = useState<ReadonlySet<string>>(new Set());
  const readFailed = readErrors.has('history') || (selected !== undefined && readErrors.has(selected));
  const pending = useRef(new Set<string>());
  const mounted = useRef(false);
  const read = useCallback(async (key: string, operation: () => Promise<void>) => {
    if (pending.current.has(key)) return;
    pending.current.add(key);
    try { await operation(); if (mounted.current) setReadErrors(previous => { const next = new Set(previous); next.delete(key); return next; }); }
    catch { if (mounted.current) setReadErrors(previous => new Set(previous).add(key)); }
    finally { pending.current.delete(key); }
  }, []);
  const refresh = useCallback(() => {
    void read('history', () => access.refreshHistory());
    if (selected) void read(selected, () => access.refreshRun(selected));
    if (comparison && comparison !== selected) void read(comparison, () => access.refreshRun(comparison));
  }, [access, read, selected, comparison]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { void read('history', () => access.refreshHistory()); }, [access, read]);
  useEffect(() => {
    if (selected) { setAutomatic(selected); void read(selected, () => access.refreshRun(selected)); }
  }, [selected, access, read]);
  useEffect(() => {
    if (comparison) void read(comparison, () => access.refreshRun(comparison));
  }, [comparison, access, read]);
  useEffect(() => {
    const interval = refreshIntervalMs > 0 ? window.setInterval(refresh, refreshIntervalMs) : undefined;
    window.addEventListener('focus', refresh);
    return () => { if (interval !== undefined) window.clearInterval(interval); window.removeEventListener('focus', refresh); };
  }, [refresh, refreshIntervalMs]);
  const history = retainedRunValue030(snapshot.history) ?? [];
  const readState = selected ? snapshot.runs[selected] : undefined;
  const inspection = readState ? retainedInspection(readState) : null;
  const identity = inspection ? runCaptureKey030(inspection.state.scope) : '';
  const initialInstance = selected === initialRunId ? inspection?.state.instances.find(item => item.id === initialInstanceId) : undefined;
  const selection = selections[identity] ?? { runtime: initialInstance ? { kind: 'instance' as const, id: initialInstance.id } : undefined };
  const choose = (value: Partial<typeof selection>) => setSelections(previous => ({ ...previous, [identity]: { ...previous[identity], ...value } }));
  const left = history.find(run => run.scope.systemStartId === selected);
  const right = history.find(run => run.scope.systemStartId === comparison);
  // An intent read can fail after a fresh inspection or history is published.
  // Action availability follows the published facts, independently of that alert.
  const stale = !!taskStale || readState?.kind === 'stale' || readState?.kind === 'loading' ||
    snapshot.history.kind === 'stale' || snapshot.history.kind === 'loading';
  const state = inspection?.state;
  const interrupted = !!left?.interruptedAt || state?.verdict === 'interrupted';
  const active = !!state && state.verdict !== 'interrupted' && (state.verdict === null || state.physicalPending !== '0');
  useEffect(() => { onSelection?.(selected, active, !design); }, [onSelection, selected, active, design]);
  const occurrences = state ? retainedRunValue030(state.occurrences) : null;
  const instanceOccurrences = initialInstance && state?.occurrences.kind === 'ready' && state.occurrences.revision === state.revision
    ? state.occurrences.value.filter(item => item.activation.instanceId === initialInstance.id && runCaptureKey030(item.scope) === identity)
    : undefined;
  const [instanceDetailsOpen, setInstanceDetailsOpen] = useState(!conversation);
  const [composer, setComposer] = useState<HTMLDivElement | null>(null);
  const [questionSelection, setQuestionSelection] = useState<{ requested?: string; selected: string }>();
  const openOccurrence = (activation: Extract<RunHumanOccurrence030['activation'], { kind: 'available' }>) => {
    if (!inspection || runCaptureKey030(activation.scope) !== identity) return;
    const candidates = initialInstanceId ? instanceOccurrences : occurrences;
    const occurrence = candidates?.find(item => item.activation.id === activation.activationId && runCaptureKey030(item.scope) === identity);
    if (!occurrence) return;
    if (initialInstanceId) {
      if (stale) return;
      choose({ runtime: { kind: 'activation', id: occurrence.activation.id } });
      setInstanceDetailsOpen(true);
      return;
    }
    if (conversation) { openRun?.(); return; }
    choose({ occurrence: runOccurrenceKey030(occurrence), step: undefined });
    setDesign(false);
    setDrawerOpen(true);
  };
  const runtimeLabels = { instances: tr('instances'), activations: tr('occurrences'), groups: tr('groups'), paths: tr('paths'), queue: tr('queue'),
    physicalWait: tr('physicalWait'), branchPaths: tr('branchPaths'), physicalEvidenceRequired: tr('physicalActive'), unnamed: tr('unknown'),
    phase: (value: string) => tr(`phase.${knownPhase(value)}`), selector: (value: string) => tr(`selector.${['shared', 'named', 'new'].includes(value) ? value : 'unknown'}`) };
  const inspectorProps = inspection ? { inspection, stale, refreshing: readState?.kind === 'loading', selectedStepId: selection.step, selectedOccurrenceKey: selection.occurrence,
    selectStep: (step: string | undefined) => { choose({ step, occurrence: undefined }); }, selectOccurrence: (occurrence: string) => choose({ occurrence }) } : undefined;
  const canvasMode = canvas !== undefined;
  const awaitingHuman = state?.humans.kind === 'ready' && state.humans.value.some(request => request.state.kind === 'open');
  const contextLabel = [systemLabel, selected === initialRunId ? runLabel : undefined].filter(Boolean).join(' · ');
  const historyPanel = <RunHistory030 history={snapshot.history} historyOrder={snapshot.historyOrder} runFailures={snapshot.runFailures} selected={selected} comparison={comparison} select={id => { setExplicit(id); setDesign(false); if (comparison === id) setComparison(undefined); }} compare={setComparison} />;
  const runControls = operate && inspection && !design ? <RunOperatorControls030 key={identity} run={inspection} stale={stale}
    local={operate.local} conversationId={operate.conversationId} /> : undefined;
  const instanceActivationIds = instanceOccurrences && new Set(instanceOccurrences.map(item => item.activation.id));
  const questions = conversation && inspection && state ? (retainedRunValue030(state.humans) ?? []).filter(request =>
    request.state.kind === 'open' && request.content.kind === 'question' && sameHumanScope030(request.scope, state.scope) &&
    (initialInstanceId ? workflowHumanInstances030(inspection, request).has(initialInstanceId)
      : workflowHumanInstances030(inspection, request).size === 0)) : [];
  const preferredQuestion = questionSelection?.requested === requestId ? questionSelection?.selected ?? requestId : requestId;
  const questionId = questions.find(question => question.id === preferredQuestion)?.id ?? questions[0]?.id;
  const renderTranscript = (entries: readonly ConversationRequestEntry030[] = [], notice?: ReactNode) =>
    inspection && <Messages030 key={JSON.stringify([identity, initialInstanceId])} instanceId={initialInstanceId}
      run={inspection} stale={stale || operate?.local === false} refresh={refresh} conversation
      composer={composer} replying={!!questionId} requests={entries} notice={notice} />;
  const chat = conversation ? { composer, questionId, renderTranscript, onQuestionSelect: (id: string) => {
    setQuestionSelection({ requested: requestId, selected: id });
  } } : undefined;
  if (initialInstanceId || conversation) {
    const operatorControls = initialInstance ? operate && inspection && <RunOperatorControls030 key={identity}
      run={inspection} instance={initialInstance} stale={stale} local={operate.local} conversationId={operate.conversationId} /> : runControls;
    const instanceActivity = initialInstance && state && (instanceOccurrences ? <RuntimeProjectionView030
      page={{ scope: state.scope, revision: state.revision, flowInvocationId: state.flowInvocationId, stopping: state.stopping, verdict: state.verdict,
        total: String(1 + instanceOccurrences.length), nextPage: null,
        items: [{ kind: 'instance', value: initialInstance }, ...instanceOccurrences.map(item => ({ kind: 'activation' as const, value: item.activation }))] }}
      labels={runtimeLabels} selected={selection.runtime} select={runtime => choose({ runtime })} /> : <p>{tr('incomplete')}</p>);
    const content = <>
      {readFailed && <p role="alert" className={conversation ? 'mb-3 text-xs text-muted-foreground' : undefined}>{tr('readFailed')}</p>}
      {stale && <p role="status" className={conversation ? 'mb-3 text-xs text-muted-foreground' : undefined}>{tr('stale')}</p>}
      {inspection && state && (!initialInstanceId || initialInstance) ? <>
        {chat ? renderHumans?.(inspection, false, stale, openOccurrence, instanceActivationIds, chat) ?? renderTranscript() : <>
          {renderHumans?.(inspection, false, stale, openOccurrence, instanceActivationIds)}
          <Messages030 key={JSON.stringify([identity, initialInstanceId])} instanceId={initialInstanceId}
            run={inspection} stale={stale || operate?.local === false} refresh={refresh} />
        </>}
        {conversation ? instanceDetailsOpen && initialInstance && <section aria-label={tr('instanceActivity')} className="mt-4 border-t border-border pt-3 text-xs">
          {instanceActivity}
        </section> : initialInstance && <details open={instanceDetailsOpen} onToggle={event => {
          if (event.target === event.currentTarget) setInstanceDetailsOpen(event.currentTarget.open);
        }}><summary>{tr('instanceActivity')}</summary>{instanceActivity}</details>}
      </> : <p role="status" className={conversation ? 'text-sm text-muted-foreground' : undefined}>{tr(readState?.kind === 'loading' ? 'loading' : 'unavailable')}</p>}
    </>;
    const label = tr(initialInstanceId ? 'instance' : 'monitor');
    if (conversation) {
      const title = initialInstanceId ? initialInstance?.agent ?? label : runLabel || systemLabel || label;
      const subtitle = initialInstanceId ? [runLabel, systemLabel].filter(Boolean).join(' · ') : runLabel && systemLabel;
      const actionClass = 'shrink-0 rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground';
      return <section aria-label={label} data-tour-id="chat-surface" data-chat-conversation-panel
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
        <ChatHeader className="h-14 shrink-0 gap-2 border-b border-border/50">
          <div className="flex min-w-0 items-center gap-3">
            {openRun ? <button type="button" aria-label={tr('openRunInspector')} title={tr('openRunInspector')} aria-haspopup="dialog"
              className={cn(chatHeaderIconClass, 'transition-colors hover:bg-primary/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50')} onClick={openRun}>
              <Icon name="workflow" size={14} className="text-primary" />
            </button> : <div className={chatHeaderIconClass}><Icon name="workflow" size={14} className="text-primary" /></div>}
            <div className="min-w-0">
              <h1 className="truncate text-sm font-medium text-foreground" title={title}>{title}</h1>
              {subtitle && <div className="mt-0.5 truncate text-xs text-muted-foreground" title={subtitle}>{subtitle}</div>}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2 text-xs">
            {operatorControls}
            {initialInstance && <button type="button" className={actionClass} aria-label={tr('instanceActivity')} title={tr('instanceActivity')}
              aria-expanded={instanceDetailsOpen} onClick={() => setInstanceDetailsOpen(open => !open)}>
              <Icon name="list-todo" size={14} />
            </button>}
            <button type="button" className={actionClass} aria-label={tr('refresh')} title={tr('refresh')} onClick={refresh}>
              <Icon name="refresh-cw" size={14} />
            </button>
          </div>
        </ChatHeader>
        <ChatTranscript className="flex-1 px-4 pb-4 pt-8 md:px-12">
          <div className="mx-auto max-w-4xl">{content}</div>
        </ChatTranscript>
        <ChatFooter className="shrink-0 px-4 [&:has(>div:empty)]:hidden md:px-12">
          <div ref={setComposer} className="mx-auto flex w-full max-w-4xl flex-col gap-3 px-2" />
        </ChatFooter>
      </section>;
    }
    return <section aria-label={label} className="min-h-0 min-w-0 flex-1 space-y-3 overflow-auto p-3 text-xs text-foreground">
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          {initialInstanceId && contextLabel && <p className="break-words text-muted-foreground">{contextLabel}</p>}
          <h2 className="break-words text-sm font-semibold">{initialInstanceId ? initialInstance?.agent ?? tr('instance') : contextLabel || tr('monitor')}</h2>
          {initialInstance?.selectorName && <p className="break-words text-muted-foreground">{initialInstance.selectorName}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {operatorControls}
          <button type="button" className="rounded border border-border px-2 py-1 hover:bg-accent" onClick={refresh}>{tr('refresh')}</button>
          {openRun && <button type="button" className="rounded border border-border px-2 py-1 hover:bg-accent" onClick={openRun}>{tr('openRunInspector')}</button>}
        </div>
      </header>
      {content}
    </section>;
  }
  return <section aria-label={tr('monitor')} className={canvasMode ? 'agsdl-canvas-shell' : 'min-h-0 min-w-0 flex-1 overflow-auto text-xs text-foreground'}>
    {canvasMode && <>
      {design || !inspectorProps ? canvas : <RunInspector030 {...inspectorProps} graphOnly renderGraph={value => <div className="agsdl-captured-graph" onDoubleClick={() => setDrawerOpen(true)}>{renderGraph?.({ ...value, inspect: () => setDrawerOpen(true) })}</div>} />}
      <div className="agsdl-launch-tools">{controls}{runControls}{!design && capturedControls}{!design && <button className="agsdl-icon-button" title={t('agsdl.shell030.design')} aria-label={t('agsdl.shell030.design')} onClick={() => setDesign(true)}>↩</button>}</div>
      {inspection && <div className="agsdl-human-overlay">{renderHumans?.(inspection, true, stale, openOccurrence)}</div>}
      <button className="agsdl-runs-toggle" aria-expanded={drawerOpen} onClick={() => setDrawerOpen(open => !open)}>{t('agsdl.canvas030.runs', { count: history.length })}</button>
    </>}
    <div hidden={canvasMode && !drawerOpen} className={canvasMode ? 'agsdl-runs-drawer' : 'mx-auto max-w-4xl space-y-4 p-4'}>
    {projectPicker}
    <header className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3">
      <div className="min-w-0">
        <h2 className="break-words text-sm font-semibold">{contextLabel || tr('monitor')}</h2>
        {state && !awaitingHuman && <p className="mt-0.5 text-muted-foreground">{interrupted ? t('agsdl.execution.interrupted030') : tr(`verdict.${state.verdict ?? 'pending'}`)}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="rounded-md border border-border px-2.5 py-1.5 hover:bg-accent" onClick={refresh}>{tr('refresh')}</button>
        {!canvasMode && runControls}
      </div>
    </header>
    {readFailed && <p role="alert">{tr('readFailed')}</p>}
    {inspection && renderHumans?.(inspection, false, stale, openOccurrence)}
    {exactInitialRun ? <details className="agsdl-run-details rounded-md border border-border px-3 py-2">
      <DisclosureSummary>{tr('history')}</DisclosureSummary>
      <div className="pt-2">{historyPanel}</div>
    </details> : historyPanel}
    {!selected && history.length > 0 && <p role="status">{tr('selectionPending')}</p>}
    {left && right && <RunCaptureComparison030 left={left} right={right} />}
    {selected && !inspection && <p role="status">{tr(readState?.kind === 'error' ? 'readFailed' : readState?.kind === 'unavailable' ? 'unavailable' : 'loading')}</p>}
    {inspection && state && <>
      {stale && <p role="status" className="rounded border border-border p-2">{tr('stale')}</p>}
      <details className="agsdl-run-details space-y-2 rounded-md border border-border px-3 py-2" aria-label={tr('summary')}>
        <DisclosureSummary>{tr('summary')}</DisclosureSummary>
        <p>{interrupted ? t('agsdl.execution.interrupted030') : [tr(`summarySentence.${state.verdict ?? 'pending'}`),
          ...(/^[1-9][0-9]*$/.test(state.physicalPending) ? [tr(state.stopping ? 'summarySentence.stopping' : 'summarySentence.active')] : []),
          ...(state.stop.kind === 'available' && state.stop.value.kind === 'uncertain' ? [tr('summarySentence.uncertain')] : []),
          ...(state.humans.kind === 'ready' && state.humans.value.some(request => request.state.kind === 'open') ? [tr('summarySentence.human')] : []),
        ].join(' ')}</p>
        {state.terminationUncertain && <p role="status">{tr('terminationUncertain')}</p>}
        <p>{tr('stopLabel')}: {state.stop.kind === 'available' ? tr(`stop.${state.stop.value.kind}`) : tr('unavailable')}</p>
        <p title={tr('physicalHelp')}>{tr('physicalPending')}: {state.physicalPending}</p>
        {state.modelOverrides && Object.entries(state.modelOverrides).map(([agent, model]) =>
          <p key={agent}>{t('agsdl.launch.replacementModel', { agent })} · {model.name}{model.effort && ' · ' + model.effort}</p>)}
        <p title={tr('ownerHelp')}>{tr('owner')}: {tr(`ownerState.${state.ownerStatus}`)}</p>
        <details><summary>{tr('termsHelp')}</summary><p>{tr('physicalHelp')}</p><p>{tr('ownerHelp')}</p><p>{tr('occurrenceHelp')}</p></details>
        {state.humans.kind !== 'ready' && <p>{tr('humanUnknown')}</p>}
        {state.uncertainties.kind === 'available' ? state.uncertainties.value.map(item => <details key={item.id}><summary>{tr(`uncertainty.${item.state}`)}</summary><pre className="whitespace-pre-wrap break-all">{JSON.stringify(item, null, 2)}</pre></details>) : <p>{tr('uncertaintyUnavailable')}</p>}
        <details><summary>{tr('captureDetails')}</summary><pre className="whitespace-pre-wrap break-all">{JSON.stringify({ systemStartId: state.scope.systemStartId, snapshotId: state.scope.snapshotId, source: inspection.capture.source, versions: inspection.capture.versions, chronology: state.chronology, stop: state.stop }, null, 2)}</pre></details>
        <ExactContent label={tr('capturedSource')} value={inspection.capture.authoredSource} />
        {currentSource !== undefined && <ExactContent label={tr('currentDocument')} value={currentSource} />}
      </details>
      <Messages030 key={identity} run={inspection} stale={stale || operate?.local === false} refresh={refresh} />
      {inspectorProps && (exactInitialRun && awaitingHuman
        ? <details open={selection.occurrence ? true : undefined} className="agsdl-run-details rounded-md border border-border px-3 py-2">
          <DisclosureSummary>{t('agsdl.graph')}</DisclosureSummary>
          <RunInspector030 {...inspectorProps} renderGraph={canvasMode ? undefined : renderGraph} />
        </details>
        : <RunInspector030 {...inspectorProps} renderGraph={canvasMode ? undefined : renderGraph} />)}
      <details className="agsdl-run-details rounded-md border border-border px-3 py-2"><DisclosureSummary>{tr('runtimeDetails')}</DisclosureSummary>
        {occurrences === null || state.occurrences.kind !== 'ready' || state.occurrences.revision !== state.revision ? <p>{tr('incomplete')}</p> : <RuntimeProjectionView030
          page={{ scope: state.scope, revision: state.revision, flowInvocationId: state.flowInvocationId, stopping: state.stopping, verdict: state.verdict,
            total: String(state.instances.length + occurrences.length + state.groups.length + state.paths.length), nextPage: null,
            items: [...state.instances.map(value => ({ kind: 'instance' as const, value })), ...occurrences.map(item => ({ kind: 'activation' as const, value: item.activation })),
              ...state.groups.map(value => ({ kind: 'group' as const, value })), ...state.paths.map(value => ({ kind: 'path' as const, value }))] }}
          labels={runtimeLabels} selected={selection.runtime} select={runtime => {
            const occurrence = runtime.kind === 'activation' ? occurrences.find(item => item.activation.id === runtime.id) : undefined;
            choose({ runtime, ...(occurrence ? { occurrence: runOccurrenceKey030(occurrence), step: undefined } : {}) });
          }} />}
      </details>
    </>}
    </div>
  </section>;
}
