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
import { useRunRefresh030 } from './useRunRefresh030';
import { DisclosureSummary } from './DisclosureSummary';

export interface ExecutionMonitorProps030 {
  readonly sidePanel?: {
    openInstance: (instanceId: string, activationId?: string) => void;
    selectRun: (scope: RunInspection030['state']['scope'], requestId?: string) => void;
    runNames?: ReadonlyMap<string, { runName?: string | null }>;
  };
  readonly canvas?: ReactNode;
  readonly controls?: ReactNode;
  readonly capturedControls?: ReactNode;
  readonly projectPicker?: ReactNode;
  readonly access: RunInspectionAccess030;
  readonly initialRunId?: string;
  /** An exact target was already requested by the containing view. */
  readonly parentRefresh?: ReturnType<typeof useRunRefresh030>;
  /** Keep the requested run selected even when it is absent from history. */
  readonly exactInitialRun?: boolean;
  readonly initialInstanceId?: string;
  readonly taskStale?: boolean;
  readonly onSelection?: (id: string | undefined, active: boolean, viewingRun: boolean) => void;
  readonly currentSource?: string;
  readonly renderGraph?: (bridge: RunGraphBridge030) => ReactNode;
  /** Observation only, never a scheduler. Zero disables periodic readback. */
  readonly refreshIntervalMs?: number;
  readonly renderHumans?: (inspection: RunInspection030, pendingOnly: boolean, readOnly: boolean, openOccurrence: (activation: Extract<RunHumanOccurrence030['activation'], { kind: 'available' }>) => void, instanceActivationIds?: ReadonlySet<string>) => ReactNode;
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
function ScopedMonitor030({ sidePanel, canvas, controls, capturedControls, projectPicker, access, initialRunId, parentRefresh, exactInitialRun, initialInstanceId, taskStale, onSelection, currentSource, renderGraph, refreshIntervalMs = 5000, renderHumans, openRun, operate, systemLabel, runLabel }: ExecutionMonitorProps030) {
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
  const failedSelection = preferred && Object.hasOwn(snapshot.runFailures, preferred) && snapshot.historyOrder.includes(preferred);
  const selected = initialInstanceId || (exactInitialRun && preferred === initialRunId) ? initialRunId
    : failedSelection ? preferred
    : snapshot.history.kind === 'ready' ? initialRunSelection030(snapshot, preferred) : preferred ?? initialRunSelection030(snapshot);
  useEffect(() => { if (initialRunId) { setExplicit(initialRunId); setDesign(false); } }, [initialRunId]);
  const [comparison, setComparison] = useState<string>();
  const [selections, setSelections] = useState<Record<string, { step?: string; occurrence?: string; runtime?: RuntimeSelection030 }>>({});
  const localRefresh = useRunRefresh030(access, snapshot);
  const { refresh: refreshSelection, cancelPassive, errors } = parentRefresh ?? localRefresh;
  const initialReadByParent = !!parentRefresh;
  const readFailed = errors.has(null) || (selected !== undefined &&
    (errors.has(selected) || Object.hasOwn(snapshot.runFailures, selected) || Object.hasOwn(snapshot.excludedRuns ?? {}, selected)));
  const refresh = useCallback((passive = false) => {
    const ids = [selected, comparison].filter(id => id !== undefined);
    void refreshSelection(ids, { passive, selectInitial: !selected });
  }, [refreshSelection, selected, comparison]);
  const previous = useRef<{ access: RunInspectionAccess030; selected?: string; comparison?: string; explicit?: string }>(undefined);
  const followsChat = !!sidePanel;
  useEffect(() => cancelPassive, [cancelPassive]);
  useEffect(() => {
    const last = previous.current;
    previous.current = { access, selected, comparison, explicit };
    if (selected && !followsChat) setAutomatic(selected);
    if (last?.access !== access) {
      if (!followsChat && !initialReadByParent) refresh(true);
      return;
    }
    if (comparison === last.comparison && selected === last.selected) return;
    let needsRead = !!comparison && comparison !== last.comparison;
    if (selected && selected !== last.selected && !followsChat) {
      // A cold monitor can qualify and inspect its automatic selection in
      // the same publication. Explicit switches still request fresh facts.
      const current = access.getSnapshot();
      const entry = retainedRunValue030(current.history)?.find(item => item.scope.systemStartId === selected);
      const run = current.runs[selected];
      const observed = entry?.observation && run?.kind === 'ready' && run.value.observation?.order === entry.observation.order;
      needsRead ||= explicit !== last.explicit || (!observed && !Object.hasOwn(current.runFailures, selected));
    }
    // Clearing a comparison can narrow a queued read without starting a new one.
    const ids = [selected, comparison].filter(id => id !== undefined);
    void refreshSelection(ids, { passive: true, selectInitial: !selected, runsOnly: true, pendingOnly: !needsRead });
  }, [access, selected, comparison, explicit, refreshSelection, refresh, followsChat, initialReadByParent]);
  useEffect(() => {
    const poll = () => refresh(true);
    const interval = refreshIntervalMs > 0 ? window.setInterval(poll, refreshIntervalMs) : undefined;
    window.addEventListener('focus', poll);
    return () => { if (interval !== undefined) window.clearInterval(interval); window.removeEventListener('focus', poll); };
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
  const [instanceDetailsOpen, setInstanceDetailsOpen] = useState(true);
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
    choose({ occurrence: runOccurrenceKey030(occurrence), step: undefined });
    setDesign(false);
    setDrawerOpen(true);
  };
  const runtimeLabels = { instances: tr('instances'), activations: tr('occurrences'), groups: tr('groups'), paths: tr('paths'), queue: tr('queue'),
    physicalWait: tr('physicalWait'), branchPaths: tr('branchPaths'), physicalEvidenceRequired: tr('physicalActive'), unnamed: tr('unknown'),
    phase: (value: string) => tr(`phase.${knownPhase(value)}`), selector: (value: string) => tr(`selector.${['shared', 'named', 'new'].includes(value) ? value : 'unknown'}`) };
  const inspectorProps = inspection ? { inspection, stale, refreshing: readState?.kind === 'loading', selectedStepId: selection.step, selectedOccurrenceKey: selection.occurrence,
    selectStep: (step: string | undefined) => { choose({ step, occurrence: undefined }); },
    selectOccurrence: (occurrence: string) => {
      choose({ occurrence });
      const visit = occurrences?.find(item => runOccurrenceKey030(item) === occurrence);
      if (!sidePanel || !visit || runCaptureKey030(visit.scope) !== identity) return;
      if (visit.activation.instanceId) sidePanel.openInstance(visit.activation.instanceId, visit.activation.id);
      else {
        const request = retainedRunValue030(inspection.state.humans)?.find(item => item.occurrences.some(({ activation }) =>
          activation.kind === 'available' && runCaptureKey030(activation.scope) === identity && activation.activationId === visit.activation.id));
        if (request) sidePanel.selectRun(inspection.state.scope, request.id);
      }
    } } : undefined;
  const canvasMode = canvas !== undefined;
  const awaitingHuman = state?.humans.kind === 'ready' && state.humans.value.some(request => request.state.kind === 'open');
  const contextLabel = [systemLabel, selected === initialRunId ? runLabel : undefined].filter(Boolean).join(' · ');
  const historyPanel = <RunHistory030 compact={exactInitialRun} runNames={sidePanel?.runNames} history={snapshot.history} historyOrder={snapshot.historyOrder} runFailures={snapshot.runFailures} selected={selected} comparison={comparison} select={id => {
    if (sidePanel) {
      const row = history.find(item => item.scope.systemStartId === id);
      if (row) sidePanel.selectRun(row.scope);
      return;
    }
    setExplicit(id); setDesign(false); if (comparison === id) setComparison(undefined); }} compare={setComparison} />;
  const runControls = operate && inspection && !design ? <RunOperatorControls030 key={identity} run={inspection} stale={stale}
    local={operate.local} conversationId={operate.conversationId} runLabel={contextLabel} /> : undefined;
  if (initialInstanceId) return <section aria-label={tr('instance')} className="min-h-0 min-w-0 flex-1 space-y-3 overflow-auto p-3 text-xs text-foreground">
    <header className="flex flex-wrap items-start justify-between gap-2">
      <div className="min-w-0">
        {contextLabel && <p className="break-words text-muted-foreground">{contextLabel}</p>}
        <h2 className="break-words text-sm font-semibold">{initialInstance?.agent ?? tr('instance')}</h2>
        {initialInstance?.selectorName && <p className="break-words text-muted-foreground">{initialInstance.selectorName}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {operate && inspection && initialInstance && <RunOperatorControls030 key={identity} run={inspection} instance={initialInstance} stale={stale}
          local={operate.local} conversationId={operate.conversationId} />}
        <button type="button" className="rounded border border-border px-2 py-1 hover:bg-accent" onClick={() => refresh()}>{tr('refresh')}</button>
        {openRun && <button type="button" className="rounded border border-border px-2 py-1 hover:bg-accent" onClick={openRun}>{tr('openRunInspector')}</button>}
      </div>
    </header>
    {readFailed && <p role="alert">{tr('readFailed')}</p>}
    {stale && <p role="status">{tr('stale')}</p>}
    {inspection && state && initialInstance ? <>
      {renderHumans?.(inspection, false, stale, openOccurrence, instanceOccurrences && new Set(instanceOccurrences.map(item => item.activation.id)))}
      <Messages030 key={JSON.stringify([identity, initialInstanceId])} instanceId={initialInstanceId} run={inspection} stale={stale || operate?.local === false} refresh={refresh} />
      <details open={instanceDetailsOpen} onToggle={event => {
        if (event.target === event.currentTarget) setInstanceDetailsOpen(event.currentTarget.open);
      }}><summary>{tr('instanceActivity')}</summary>
        {instanceOccurrences ? <RuntimeProjectionView030
          page={{ scope: state.scope, revision: state.revision, flowInvocationId: state.flowInvocationId, stopping: state.stopping, verdict: state.verdict,
            total: String(1 + instanceOccurrences.length), nextPage: null,
            items: [{ kind: 'instance', value: initialInstance }, ...instanceOccurrences.map(item => ({ kind: 'activation' as const, value: item.activation }))] }}
          labels={runtimeLabels} selected={selection.runtime} select={runtime => choose({ runtime })} /> : <p>{tr('incomplete')}</p>}
      </details>
    </> : <p role="status">{tr(readState?.kind === 'loading' ? 'loading' : 'unavailable')}</p>}
  </section>;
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
        <button type="button" className="rounded-md border border-border px-2.5 py-1.5 hover:bg-accent" onClick={() => refresh()}>{tr('refresh')}</button>
        {!canvasMode && runControls}
      </div>
    </header>
    {readFailed && <p role="alert">{tr('readFailed')}</p>}
    {sidePanel && inspectorProps && <div className="agsdl-operate-graph h-[clamp(260px,48vh,640px)] min-w-0 overflow-hidden rounded-lg border border-border">
      <RunInspector030 {...inspectorProps} graphOnly renderGraph={renderGraph} />
    </div>}
    {inspection && renderHumans?.(inspection, false, stale, openOccurrence)}
    {exactInitialRun ? <details className="agsdl-run-details rounded-md border border-border px-3 py-2">
      <DisclosureSummary>{tr('history')}</DisclosureSummary>
      <div className="pt-2">{historyPanel}</div>
    </details> : historyPanel}
    {!selected && history.length > 0 && <p role="status">{tr('selectionPending')}</p>}
    {left && right && <RunCaptureComparison030 left={left} right={right} />}
    {selected && !inspection && !readFailed && <p role="status">{tr(readState?.kind === 'error' ? 'readFailed' : readState?.kind === 'unavailable' ? 'unavailable' : 'loading')}</p>}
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
      {!sidePanel && <Messages030 key={identity} run={inspection} stale={stale || operate?.local === false} refresh={refresh} />}
      {inspectorProps && (sidePanel
        ? <details className="agsdl-run-details rounded-md border border-border px-3 py-2">
          <DisclosureSummary>{t('agsdl.viewer.technicalDetails')}</DisclosureSummary>
          <RunInspector030 {...inspectorProps} />
        </details>
        : exactInitialRun && awaitingHuman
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
            if (sidePanel && runtime.kind === 'instance') sidePanel.openInstance(runtime.id);
            if (sidePanel && occurrence?.activation.instanceId) sidePanel.openInstance(occurrence.activation.instanceId, occurrence.activation.id);
            choose({ runtime, ...(occurrence ? { occurrence: runOccurrenceKey030(occurrence), step: undefined } : {}) });
          }} />}
      </details>
    </>}
    </div>
  </section>;
}
