import { Maximize2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { CapturedRunGraph030 } from "./CapturedRunGraph030";
import { ExecutionMonitor030 } from "./ExecutionMonitor030";
import { WorkflowConversation030 } from "./WorkflowConversation030";
import { HumanRequests030, type HumanRequests030Props } from "./HumanRequests030";
import { markOperateRunOpened, useOperateInboxStore } from "../../stores/useOperateInboxStore";
import { isOperateRequestSnoozed, workflowHumanInstances030 } from "../../services/operateInboxModel";
import { useAgsdlTranslation } from "./useAgsdlTranslation";
import { subscribeWorkflowRunAccess030, workflowRunAccessSnapshot030, openWorkflowRun030,
  type WorkflowRunAccess030, type WorkflowRunTarget030 } from "../../services/workflowAgentTasks";
import { retainedRunValue030, type RunInspection030 } from "../../services/agsdl/runtimeProjection030";
import { runCaptureKey030 } from "../../services/agsdl/runGraphProjection030";
import { sameHumanScope030 } from "../../services/agsdl/humanRequests030";
import type { RunHumanOccurrence030, RunHumanRequest030 } from "../../types/agsdlRunUi030";

/** Shared dedicated view. An exact notification target never falls back to another run. */
export function WorkflowRunView030({ bundle, currentSource, target, initialInstanceId, initialRunId, taskStale, onSelection, canvas, controls, projectPicker, onExpand, expanded, conversation, headerActions }: {
  expanded?: boolean; canvas?: ReactNode; controls?: ReactNode; projectPicker?: ReactNode; onExpand?: () => void;
  conversation?: boolean;
  headerActions?: ReactNode;
  bundle: WorkflowRunAccess030; currentSource?: string; target?: WorkflowRunTarget030; initialInstanceId?: string; initialRunId?: string; taskStale?: boolean; onSelection?: (id: string | undefined, active: boolean, viewingRun: boolean) => void;
}) {
  const { t } = useAgsdlTranslation();
  const host = useRef<HTMLDivElement>(null);
  const { access } = bundle;
  const registry = useSyncExternalStore(subscribeWorkflowRunAccess030, workflowRunAccessSnapshot030, workflowRunAccessSnapshot030);
  const focusedTarget = useRef<string>(undefined);
  const snapshot = useSyncExternalStore(access.subscribe.bind(access), access.getSnapshot.bind(access), access.getSnapshot.bind(access));
  const targetRunId = target?.scope.systemStartId;
  const [visibleRunId, setVisibleRunId] = useState<string>();
  const selectRun = useCallback((id: string | undefined, active: boolean, viewingRun: boolean) => {
    setVisibleRunId(viewingRun && !active ? id : undefined);
    onSelection?.(id, active, viewingRun);
  }, [onSelection]);
  const [failedRead, setFailedRead] = useState<string>();
  const pendingRefresh = useRef<string>(undefined);
  const refreshConversation = useCallback(async () => {
    if (!targetRunId || pendingRefresh.current === targetRunId) return;
    pendingRefresh.current = targetRunId;
    const results = await Promise.allSettled([access.refreshHistory(), access.refreshRun(targetRunId)]);
    if (pendingRefresh.current !== targetRunId) return;
    pendingRefresh.current = undefined;
    setFailedRead(results.some(result => result.status === "rejected") ? targetRunId : undefined);
  }, [access, targetRunId]);
  useEffect(() => {
    if (!targetRunId) return;
    if (!conversation) {
      void access.refreshHistory().catch(() => {});
      void access.refreshRun(targetRunId).catch(() => {});
      return;
    }
    void refreshConversation();
    const interval = window.setInterval(refreshConversation, 5000);
    window.addEventListener("focus", refreshConversation);
    return () => { window.clearInterval(interval); window.removeEventListener("focus", refreshConversation); };
  }, [access, conversation, refreshConversation, targetRunId]);
  const read = target && snapshot.runs[target.scope.systemStartId];
  const inspection = read ? retainedRunValue030(read) : null;
  const exact = !target || (inspection && sameHumanScope030(inspection.capture, target.scope) &&
    sameHumanScope030(inspection.state.scope, target.scope) &&
    (!('snapshotId' in target.scope) || target.scope.snapshotId === inspection.state.scope.snapshotId) &&
    (!initialInstanceId || inspection.state.instances.some(instance => instance.id === initialInstanceId)));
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
  const visibleRead = conversation ? read : visibleRunId ? snapshot.runs[visibleRunId] : undefined;
  const finished = exact && visibleRead?.kind === 'ready' && visibleRead.value.inbox?.opened === false &&
    (visibleRead.value.state.verdict === 'interrupted' || (visibleRead.value.state.verdict !== null && visibleRead.value.state.physicalPending === '0')) ? visibleRead.value : null;
  useEffect(() => {
    if (finished) void markOperateRunOpened({ scope: finished.state.scope, conversationId: registration?.scope.conversationId }).catch(() => {});
  }, [finished, registration?.scope.conversationId]);
  const humans = (run: RunInspection030, pendingOnly: boolean, readOnly: boolean,
    openOccurrence: HumanRequests030Props["onOpenOccurrence"], instanceActivationIds?: ReadonlySet<string>,
    chat?: HumanRequests030Props["conversation"]) => {
    const humanClient = bundle.humanClient ?? bundle.humanClientForRun?.(run);
    const requests = run.state.humans;
    const items = retainedRunValue030(requests) ?? [];
    const runScope = run.state.scope;
    const captureKey = runCaptureKey030(runScope);
    const belongsToInstance = ({ activation }: RunHumanOccurrence030) => activation.kind === 'available' &&
      runCaptureKey030(activation.scope) === captureKey && !!instanceActivationIds?.has(activation.activationId);
    const showRequest = (request: RunHumanRequest030) => sameHumanScope030(request.scope, runScope) &&
      (initialInstanceId ? request.occurrences.some(belongsToInstance) : !chat || workflowHumanInstances030(run, request).size === 0);
    const occurrenceRead = run.state.occurrences;
    const knownActivations = initialInstanceId && occurrenceRead.kind === 'ready' && occurrenceRead.revision === run.state.revision
      ? new Set(occurrenceRead.value.filter(item => runCaptureKey030(item.scope) === captureKey).map(item => item.activation.id)) : undefined;
    const missingLinks = initialInstanceId && (!instanceActivationIds || items.some(request =>
      sameHumanScope030(request.scope, runScope) &&
      request.occurrences.some(({ activation }) => activation.kind !== 'available' ||
        runCaptureKey030(activation.scope) !== captureKey || !knownActivations?.has(activation.activationId))));
    return humanClient
      ? <>
        {missingLinks && !chat && <p role="status">{t('agsdl.run030.instanceRequestLinksUnavailable')}</p>}
        <HumanRequests030 key={captureKey} requests={requests} client={humanClient} captureKey={captureKey} readOnly={readOnly} pendingOnly={pendingOnly}
          suppressNotification={request => isOperateRequestSnoozed(run, request)}
          onRequestUpdated={() => { void access.refreshRun(run.state.scope.systemStartId).catch(() => {}); }}
          onOpenRequest={request => {
            if (chat) {
              useOperateInboxStore.setState({ conversation: {
                scope: runScope, conversationId: registration?.scope.conversationId, instanceId: initialInstanceId, requestId: request.requestId,
              } });
            } else openWorkflowRun030({ ...request, conversationId: registration?.scope.conversationId });
          }}
          onOpenOccurrence={activation => openOccurrence?.(activation)} showRequest={showRequest} showOccurrence={initialInstanceId ? belongsToInstance : undefined}
          conversation={chat} />
      </>
      : chat ? chat.renderTranscript([], items.length > 0 && <p role="status">{t('agsdl.shell030.humanUnavailable')}</p>)
      : !pendingOnly && <p role="status">{t('agsdl.shell030.humanUnavailable')}</p>;
  };
  const instance = inspection?.state.instances.find(item => item.id === initialInstanceId);
  const runName = targetRunId ? bundle.archiveRuns?.get(targetRunId)?.runName ?? undefined : undefined;
  const stale = !!taskStale || read?.kind === "stale" || read?.kind === "loading" ||
    snapshot.history.kind === "stale" || snapshot.history.kind === "loading";
  const openRun = target && (conversation || initialInstanceId) ? () =>
    openWorkflowRun030({ scope: target.scope, conversationId: target.conversationId }) : undefined;
  const instanceActivations = conversation && instance && inspection?.state.occurrences.kind === "ready" &&
    inspection.state.occurrences.revision === inspection.state.revision
    ? new Set(inspection.state.occurrences.value.filter(item => item.activation.instanceId === instance.id &&
        runCaptureKey030(item.scope) === runCaptureKey030(inspection.state.scope)).map(item => item.activation.id))
    : undefined;
  return <div ref={host} className="flex h-full min-h-0 min-w-0 flex-col">
    {bundle.catalogError && !conversation && <div role="alert" className="border-b border-border p-3 text-xs">
      <p>{t('agsdl.run030.readFailed')}</p><details><summary>{t('agsdl.run030.captureDetails')}</summary>
        <p>{bundle.catalogError.code}: {bundle.catalogError.message}</p></details>
    </div>}
    {conversation && target && exact && inspection && openRun ? <WorkflowConversation030 key={JSON.stringify([target.scope, initialInstanceId])}
      run={inspection} instanceId={initialInstanceId} requestId={target?.requestId} readFailed={!!bundle.catalogError || failedRead === targetRunId}
      title={instance?.agent || runName || bundle.systemLabel || t("agsdl.run030.monitor")}
      stale={stale || registration?.location?.kind === "remote"} refresh={refreshConversation} openRun={openRun} headerActions={headerActions}
      renderHumans={chat => humans(inspection, false, stale, openRun, instanceActivations, chat)}
    /> : !conversation && exact ? <ExecutionMonitor030 key={target ? JSON.stringify(target) : `${access.scopeKey}:${initialRunId ?? ""}`} access={access}
      taskStale={taskStale}
      systemLabel={bundle.systemLabel}
      runLabel={runName}
      onSelection={selectRun} initialInstanceId={initialInstanceId} initialRunId={targetRunId ?? initialRunId} exactInitialRun={!!target} currentSource={currentSource} canvas={canvas} controls={controls} capturedControls={onExpand && <button className="agsdl-icon-button" aria-label={t(expanded ? "agsdl.shrink" : "agsdl.expand")} title={t(expanded ? "agsdl.shrink" : "agsdl.expand")} onClick={onExpand}>{expanded ? <X size={14} /> : <Maximize2 size={14} />}</button>} projectPicker={projectPicker} renderHumans={humans} renderGraph={value => <CapturedRunGraph030 bridge={value} currentSource={currentSource} onInspect={value.inspect}
        hiddenAgents={value.inspection && hiddenAgents?.(value.inspection.state.scope)}
        onOpenInstance={instanceId => value.inspection && openWorkflowRun030({ scope: value.inspection.state.scope, instanceId, conversationId: registration?.scope.conversationId })} />}
      operate={{ local: registration?.location?.kind !== 'remote', conversationId: registration?.scope.conversationId }}
      openRun={openRun} />
      : <p role="status" className="p-3 text-xs">{t(conversation && (!read || read.kind === 'loading')
        ? 'agsdl.run030.loading' : 'agsdl.shell030.exactUnavailable')}</p>}
    {target?.requestId && exact && !requestVisible &&
      <p role="status" className="p-3 text-xs">{t('agsdl.shell030.requestUnavailable')}</p>}
  </div>;
}
