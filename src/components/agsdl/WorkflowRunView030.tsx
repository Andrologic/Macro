import { Maximize2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { CapturedRunGraph030 } from "./CapturedRunGraph030";
import { useRunRefresh030 } from "./useRunRefresh030";
import { ExecutionMonitor030 } from "./ExecutionMonitor030";
import { WorkflowConversation030 } from './WorkflowConversation030';
import { taskAgentEnabled } from '../../services/operateAgent/task';
import { workflowHumanInstances030 } from '../../services/operateInboxModel';
import { HumanRequests030, type HumanRequests030Props } from "./HumanRequests030";
import { markOperateRunOpened, useOperateInboxStore } from "../../stores/useOperateInboxStore";
import { useAgsdlTranslation } from "./useAgsdlTranslation";
import { subscribeWorkflowRunAccess030, workflowRunAccessSnapshot030, openWorkflowRun030,
  type WorkflowRunAccess030, type WorkflowRunTarget030 } from "../../services/workflowRunAccess";
import { retainedRunValue030, type RunInspection030 } from "../../services/agsdl/runtimeProjection030";
import { runCaptureKey030 } from "../../services/agsdl/runGraphProjection030";
import { messageTargets030 } from '../../services/agsdl/messages030';
import { workflowRunTargetSnapshot030 } from '../../services/operateWorkspace';
import { sameHumanScope030 } from "../../services/agsdl/humanRequests030";
import type { RunHumanOccurrence030, RunHumanRequest030 } from "../../types/agsdlRunUi030";
import { matchesOperatePrivateAccess, OperatePrivateAccessCards } from '../operate/OperatePrivateAccessCards';
import { operatePrivateAccess } from '../../services/operatePrivateAccess';

/** Shared dedicated view. An exact notification target never falls back to another run. */
export function WorkflowRunView030({ bundle, currentSource, target, initialInstanceId, initialRunId, taskStale, onSelection, canvas, controls, projectPicker, onExpand, expanded, surface }: {
  surface?: 'chat' | 'details';
  expanded?: boolean; canvas?: ReactNode; controls?: ReactNode; projectPicker?: ReactNode; onExpand?: () => void;
  bundle: WorkflowRunAccess030; currentSource?: string; target?: WorkflowRunTarget030; initialInstanceId?: string; initialRunId?: string; taskStale?: boolean; onSelection?: (id: string | undefined, active: boolean, viewingRun: boolean) => void;
}) {
  const { t } = useAgsdlTranslation();
  const chat = surface === 'chat';
  const details = surface === 'details';
  const host = useRef<HTMLDivElement>(null);
  const { access } = bundle;
  const registry = useSyncExternalStore(subscribeWorkflowRunAccess030, workflowRunAccessSnapshot030, workflowRunAccessSnapshot030);
  const focusedTarget = useRef<string>(undefined);
  const privatePrompts = useSyncExternalStore(operatePrivateAccess.subscribe, operatePrivateAccess.getState);
  const snapshot = useSyncExternalStore(access.subscribe.bind(access), access.getSnapshot.bind(access), access.getSnapshot.bind(access));
  const targetRunId = target?.scope.systemStartId;
  const [visibleRunId, setVisibleRunId] = useState<string>();
  const selectRun = useCallback((id: string | undefined, active: boolean, viewingRun: boolean) => {
    setVisibleRunId(viewingRun && !active ? id : undefined);
    onSelection?.(id, active, viewingRun);
  }, [onSelection]);
  const runRefresh = useRunRefresh030(access, snapshot);
  const { refresh: refreshSelection, cancelPassive } = runRefresh;
  const refresh = useCallback((passive = false) => {
    if (targetRunId) void refreshSelection([targetRunId], { passive });
  }, [refreshSelection, targetRunId]);
  const inCatalog = chat && !!targetRunId && !!bundle.archiveRuns?.has(targetRunId);
  useEffect(() => cancelPassive, [cancelPassive, targetRunId, details, chat, inCatalog]);
  useEffect(() => {
    if (details || !targetRunId) return;
    const current = access.getSnapshot();
    // Archive runs are already polled by the mounted inbox, even with both panels collapsed.
    if (!inCatalog || !current.runs[targetRunId]) refresh(true);
    if (!chat || inCatalog) return;
    const timer = setInterval(() => refresh(true), 5000);
    return () => clearInterval(timer);
  }, [access, inCatalog, chat, details, refresh, targetRunId]);
  const read = target && snapshot.runs[target.scope.systemStartId];
  const loadingTarget = read ? read.kind === 'loading' : snapshot.history.kind === 'loading';
  const inspection = read ? retainedRunValue030(read) : null;
  const exact = !target || (inspection && sameHumanScope030(inspection.capture, target.scope) &&
    sameHumanScope030(inspection.state.scope, target.scope) &&
    (!('snapshotId' in target.scope) || target.scope.snapshotId === inspection.state.scope.snapshotId) &&
    (!initialInstanceId || inspection.state.instances.some(instance => instance.id === initialInstanceId)));
  // Resolve a private notification or a first delivery only inside this capture.
  useEffect(() => {
    if (!chat || !target || initialInstanceId || !exact || !inspection || read?.kind !== 'ready' ||
        workflowRunTargetSnapshot030() !== target) return;
    const { state } = inspection;
    const activation = target.activationId && state.occurrences.kind === 'ready' && state.occurrences.revision === state.revision
      ? state.occurrences.value.find(item => item.activation.id === target.activationId &&
          runCaptureKey030(item.scope) === runCaptureKey030(state.scope))?.activation : undefined;
    const instanceId = activation?.instanceId ?? (target.agentName && state.instances.find(item =>
      item.agent === target.agentName && item.selectorKind === 'shared' && !item.discarded)?.id);
    if (instanceId) openWorkflowRun030({ ...target, agentName: undefined, instanceId });
  }, [chat, exact, initialInstanceId, inspection, read, target]);
  const focusKey = target?.requestId ? JSON.stringify([target.scope, target.requestId]) : undefined;
  const requestVisible = !!target && !!inspection && retainedRunValue030(inspection.state.humans)?.some(request =>
    request.id === target.requestId && sameHumanScope030(request.scope, target.scope));
  useEffect(() => {
    if (!exact || !focusKey || !requestVisible || focusedTarget.current === focusKey) return;
    const card = [...(host.current?.querySelectorAll<HTMLElement>('[data-human-request]') ?? [])].find(item => item.dataset.humanRequest === target?.requestId);
    if (!card) return;
    const frame = window.requestAnimationFrame(() => { focusedTarget.current = focusKey; card.focus(); card?.scrollIntoView?.({ block: 'nearest' }); });
    return () => window.cancelAnimationFrame(frame);
  }, [exact, focusKey, requestVisible, target?.requestId]);
  const registration = registry.find(item => item.access === access);
  const hiddenAgents = useOperateInboxStore(store => store.hiddenAgents);
  const visibleRead = chat ? read : visibleRunId ? snapshot.runs[visibleRunId] : undefined;
  const finished = registration?.location?.kind !== 'remote' && !details && exact && visibleRead?.kind === 'ready' && visibleRead.value.inbox?.opened === false &&
    (visibleRead.value.state.verdict === 'interrupted' || (visibleRead.value.state.verdict !== null && visibleRead.value.state.physicalPending === '0')) ? visibleRead.value : null;
  useEffect(() => {
    if (finished) void markOperateRunOpened({ scope: finished.state.scope, conversationId: registration?.scope.conversationId }).catch(() => {});
  }, [finished, registration?.scope.conversationId]);
  const humans = (run: RunInspection030, pendingOnly: boolean, readOnly: boolean,
    openOccurrence?: HumanRequests030Props['onOpenOccurrence'], instanceActivationIds?: ReadonlySet<string>,
    conversation?: HumanRequests030Props['conversation']) => {
    const humanClient = bundle.humanClient ?? bundle.humanClientForRun?.(run);
    const requests = run.state.humans;
    const items = retainedRunValue030(requests) ?? [];
    const runScope = run.state.scope;
    const captureKey = runCaptureKey030(runScope);
    const belongsToInstance = ({ activation }: RunHumanOccurrence030) => activation.kind === 'available' &&
      runCaptureKey030(activation.scope) === captureKey && !!instanceActivationIds?.has(activation.activationId);
    const showRequest = (request: RunHumanRequest030) => !target?.agentName && sameHumanScope030(request.scope, runScope) &&
      (initialInstanceId ? request.occurrences.some(belongsToInstance)
        : !chat || (taskAgentEnabled && !!conversation && !target?.activationId && registration?.location?.kind !== 'remote')
          || workflowHumanInstances030(run, request).size === 0 || request.id === target?.requestId);
    const occurrenceRead = run.state.occurrences;
    const knownActivations = initialInstanceId && occurrenceRead.kind === 'ready' && occurrenceRead.revision === run.state.revision
      ? new Set(occurrenceRead.value.filter(item => runCaptureKey030(item.scope) === captureKey).map(item => item.activation.id)) : undefined;
    const missingLinks = initialInstanceId && (!instanceActivationIds || items.some(request =>
      sameHumanScope030(request.scope, runScope) &&
      request.occurrences.some(({ activation }) => activation.kind !== 'available' ||
        runCaptureKey030(activation.scope) !== captureKey || !knownActivations?.has(activation.activationId))));
    const hasPrivatePrompt = !target?.agentName && registration?.location?.kind !== 'remote' && (!initialInstanceId || instanceActivationIds) &&
      privatePrompts.some(prompt => matchesOperatePrivateAccess(prompt, runScope, instanceActivationIds));
    return <>
      {hasPrivatePrompt && <OperatePrivateAccessCards scope={runScope} activationIds={instanceActivationIds} />}
      {humanClient
      ? <>
        {missingLinks && <p role="status">{t('agsdl.run030.instanceRequestLinksUnavailable')}</p>}
        <HumanRequests030 key={captureKey} requests={requests} client={humanClient} captureKey={captureKey} readOnly={readOnly} pendingOnly={pendingOnly} hideEmpty={!chat && Boolean(hasPrivatePrompt)} conversation={conversation}
          onRequestUpdated={() => { void access.refreshRun(run.state.scope.systemStartId).catch(() => {}); }}
          onOpenOccurrence={activation => openOccurrence?.(activation)} showRequest={showRequest} showOccurrence={initialInstanceId ? belongsToInstance : undefined} />
      </>
      : conversation ? conversation.renderTranscript([], items.length > 0 && <p role="status">{t('agsdl.shell030.humanUnavailable')}</p>, items.some(showRequest))
      : !pendingOnly && <p role="status">{t('agsdl.shell030.humanUnavailable')}</p>}
    </>;
  };
  const runName = targetRunId ? bundle.archiveRuns?.get(targetRunId)?.runName ?? undefined : undefined;
  const local = registration?.location?.kind !== 'remote';
  const stale = read?.kind !== 'ready' || snapshot.history.kind !== 'ready';
  const instanceActivations = initialInstanceId && inspection && inspection.state.occurrences.kind === 'ready' &&
    inspection.state.occurrences.revision === inspection.state.revision
    ? new Set(inspection.state.occurrences.value.filter(item => item.activation.instanceId === initialInstanceId &&
        runCaptureKey030(item.scope) === runCaptureKey030(inspection.state.scope)).map(item => item.activation.id))
    : undefined;
  const openAgent = (agentName: string) => {
    if (!inspection || !target || !messageTargets030(inspection).includes(agentName)) return;
    openWorkflowRun030({ scope: inspection.state.scope, machineId: target.machineId, conversationId: target.conversationId, agentName });
  };
  const openInstance = (instanceId: string, activationId?: string) => {
    if (inspection) openWorkflowRun030({ scope: inspection.state.scope, machineId: target?.machineId, instanceId, activationId, conversationId: registration?.scope.conversationId });
  };
  return <div ref={host} className="flex h-full min-h-0 min-w-0 flex-col">

    {chat && target && exact && inspection ? <WorkflowConversation030
      key={JSON.stringify([runCaptureKey030(inspection.state.scope), target.machineId, initialInstanceId, target.agentName])}
      access={access} run={inspection} target={target} runName={runName} systemLabel={bundle.systemLabel}
      version={bundle.archiveRuns?.get(inspection.state.scope.systemStartId)?.version}
      privatePrompt={privatePrompts.some(prompt => matchesOperatePrivateAccess(prompt, inspection.state.scope))}
      local={local} stale={stale} refresh={refresh} openInstance={openInstance} openAgent={openAgent}
      hiddenAgents={hiddenAgents?.(inspection.state.scope)}
      renderHumans={conversation => humans(inspection, false, stale || !local, undefined, instanceActivations, conversation)} />
      : !chat && exact ? <ExecutionMonitor030 key={target ? JSON.stringify([target.scope, initialInstanceId]) : `${access.scopeKey}:${initialRunId ?? ""}`} access={access}
      parentRefresh={target ? runRefresh : undefined} taskStale={taskStale}
      systemLabel={bundle.systemLabel}
      runLabel={runName}
      sidePanel={details && target ? {
        openInstance, runNames: bundle.archiveRuns,
        selectRun: (scope, requestId) => openWorkflowRun030({ scope, requestId, machineId: target.machineId, conversationId: target.conversationId }),
      } : undefined}
      refreshIntervalMs={details ? 0 : undefined}
      onSelection={selectRun} initialInstanceId={initialInstanceId} initialRunId={targetRunId ?? initialRunId} exactInitialRun={!!target} currentSource={currentSource} canvas={canvas} controls={controls} capturedControls={onExpand && <button className="agsdl-icon-button" aria-label={t(expanded ? "agsdl.shrink" : "agsdl.expand")} title={t(expanded ? "agsdl.shrink" : "agsdl.expand")} onClick={onExpand}>{expanded ? <X size={14} /> : <Maximize2 size={14} />}</button>} projectPicker={projectPicker} renderHumans={details ? undefined : humans} renderGraph={value => <CapturedRunGraph030 bridge={value} onOpenAgent={details ? openAgent : undefined} activeAgent={target?.agentName} activeInstance={target?.instanceId} activeActivation={target?.activationId} currentSource={currentSource} onInspect={value.inspect}
        agentNames={bundle.archiveRuns?.get(value.capture.systemStartId)?.agentNames}
        hiddenAgents={value.inspection && hiddenAgents?.(value.inspection.state.scope)}
        onOpenInstance={details ? openInstance : instanceId => value.inspection && openWorkflowRun030({ scope: value.inspection.state.scope, instanceId, conversationId: registration?.scope.conversationId })} />}
      operate={{ local: registration?.location?.kind !== 'remote', conversationId: registration?.scope.conversationId }}
      openRun={initialInstanceId && target ? () => openWorkflowRun030({ scope: target.scope, machineId: target.machineId, conversationId: target.conversationId }) : undefined} />
      : <p role="status" className="p-3 text-xs">{t(loadingTarget ? 'agsdl.run030.loading' : 'agsdl.shell030.exactUnavailable')}</p>}
    {!details && target?.requestId && exact && !requestVisible &&
      <p role="status" className="p-3 text-xs">{t('agsdl.shell030.requestUnavailable')}</p>}
  </div>;
}
