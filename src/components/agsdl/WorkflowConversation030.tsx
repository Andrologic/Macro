import { TaskConversation } from '../operate/TaskConversation';
import { taskAgentEnabled } from '../../services/operateAgent/task';
import { localTask } from '../../services/operateAgent/local';
import { localTaskControls } from '../../composition/operateTaskAgent';
import type { VersionKey } from '../../services/ipc/architectLibrary';
import { workflowRunTargetSnapshot030 } from '../../services/operateWorkspace';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChatConversationPanel, ChatFooter, ChatHeader, ChatSurface, ChatTranscript, ChatTranscriptContent, ChatWorkflowBadge, chatComposerWidthClass, chatTranscriptPaddingClass } from '../chat/ChatLayout';
import { Icon } from '../ui/Icon';
import { PanelHeaderIconButton } from '../ui/PanelHeaderIconButton';
import { useAppStore } from '../../stores/useAppStore';
import { useOperateInboxStore } from '../../stores/useOperateInboxStore';
import { ChatTextTurn } from '../chat/ChatTextTurn';
import { createMessageComposerState030, type MessageComposerState030, messageTargets030, runMessages030 } from '../../services/agsdl/messages030';
import { operateMachine, openWorkflowRun030, setOperateGraphOpen, useOperateSelection, type WorkflowRunTarget030 } from '../../services/operateWorkspace';
import { surfacedRequest } from '../../services/operateInboxModel';
import { runCaptureKey030 } from '../../services/agsdl/runGraphProjection030';
import { retainedRunValue030, type RunInspection030, type RunInspectionAccess030 } from '../../services/agsdl/runtimeProjection030';
import { Messages030 } from './Messages030';
import { RunOperatorControls030 } from './RunOperatorControls030';
import type { HumanRequests030Props } from './HumanRequests030';
import { useAgsdlTranslation } from './useAgsdlTranslation';

type ConversationRequests = NonNullable<HumanRequests030Props['conversation']>;

// Keep ordinary message drafts, delivery state and reading positions for this access session.
// Structured answers and private prompts have their own storage and submission paths.
type ReadingState = { composer: MessageComposerState030; top?: number };
const sessions = new WeakMap<RunInspectionAccess030, Map<string, ReadingState>>();
function readingState(access: RunInspectionAccess030, key: string) {
  const entries = sessions.get(access) ?? new Map<string, ReadingState>();
  if (!sessions.has(access)) sessions.set(access, entries);
  const previous = entries.get(key);
  if (previous) return previous;
  const state: ReadingState = { composer: createMessageComposerState030() };
  entries.set(key, state);
  return state;
}

export function WorkflowConversation030({ access, version, privatePrompt, run, target, runName, systemLabel, local, stale, refresh, openInstance, openAgent, hiddenAgents, renderHumans }: {
  version?: VersionKey;
  privatePrompt?: boolean;
  access: RunInspectionAccess030;
  run: RunInspection030;
  target: WorkflowRunTarget030;
  runName?: string;
  systemLabel?: string;
  local: boolean;
  stale: boolean;
  refresh: () => void;
  openInstance: (id: string) => void;
  openAgent: (name: string) => void;
  hiddenAgents?: ReadonlySet<string>;
  renderHumans: (chat: ConversationRequests) => ReactNode;
}) {
  const { t } = useAgsdlTranslation();
  const { instanceId, agentName, requestId, activationId } = target;
  const { state } = run;
  const key = runCaptureKey030(state.scope);
  const [reading] = useState(() => readingState(access, JSON.stringify([key, instanceId, agentName])));
  const transcript = useRef<HTMLDivElement>(null);
  const [composer, setComposer] = useState<HTMLDivElement | null>(null);
  const [selection, setSelection] = useState<{ requested?: string; selected: string }>();
  const preferred = selection && selection.requested === requestId ? selection.selected : requestId;
  const current = useOperateInboxStore(store => store.runs.find(item => operateMachine(item.location) === target.machineId && runCaptureKey030(item.scope) === key && item.conversationId === target.conversationId));
  const showHidden = useOperateInboxStore(store => store.filter.showHidden);
  const instance = state.instances.find(item => item.id === instanceId);
  const thread = current?.threads.find(item => item.instanceId === instanceId);
  const name = runName || current?.runName || systemLabel || current?.systemLabel || t('agsdl.run030.monitor');
  const requestTitle = preferred && current?.requestTaskLabels?.get(preferred);
  const title = thread?.taskLabel || requestTitle || thread?.agentLabel || instance?.agent || agentName || name;
  const system = systemLabel || current?.systemLabel;
  const project = current?.projectLabel;
  const context = [thread?.taskLabel && thread.agentLabel, current?.location.kind === 'remote' && current.location.label,
    instance || agentName || requestTitle ? name : system && !name.startsWith(system + ' · ') && system,
    !instance && !agentName && !requestTitle && project]
    .filter((part, index, parts) => part && part !== title && parts.indexOf(part) === index).join(' · ');
  const agents = state.instances.filter(item => showHidden || !hiddenAgents?.has(item.agent) ||
    current?.threads.some(row => row.instanceId === item.id && row.requests.length));
  const unstarted = !instance && !agentName && local && !state.verdict ? messageTargets030(run).filter(agent =>
    (showHidden || !hiddenAgents?.has(agent)) && !state.instances.some(item => item.agent === agent && item.selectorKind === 'shared')) : [];
  const overview = !instanceId && !agentName;
  const [details, setDetails] = useState(false);
  // A directed activation or human request must always reach its own responder.
  const accessible = taskAgentEnabled && local && !privatePrompt && overview && !activationId;
  const context030 = { label: name, version, conversationId: target.conversationId, controls: localTaskControls };
  const task = accessible ? localTask(access, state.scope, context030) : undefined;
  const questions = retainedRunValue030(state.humans)?.filter(item => item.state.kind === 'open') ?? [];
  // The run shows one update. The full transcript stays in the corresponding agent's chat.
  const visible = new Set(agents.map(item => item.id));
  const waiting = overview && !state.verdict && current && !current.unlinkedRequests.length
    ? surfacedRequest(current.threads.flatMap(thread => thread.requests)) : undefined;
  const pending = waiting && current?.threads.find(thread => thread.requests.includes(waiting));
  // A finished thread can lead to a single run-level decision. Never pick
  // between multiple requests or move the decision into the agent's chat.
  const nextRequest = thread?.idle === 'done' && !thread.reason && !state.verdict && !stale && current?.status === 'active'
    && !current.stale && current.unlinkedRequests.length === 1 && !current.threads.some(item => item.requests.length)
    ? current.unlinkedRequests[0] : undefined;
  const nextDecision = nextRequest?.content.kind === 'flowChoice' && state.humans.kind === 'ready'
    && state.humans.value.some(item => item.id === nextRequest.id && item.state.kind === 'open')
    ? { id: nextRequest.id, title: current?.requestTaskLabels?.get(nextRequest.id) || nextRequest.content.title } : undefined;
  const selectedRequestOpen = requestId && (state.humans.kind !== 'ready'
    || state.humans.value.some(request => request.id === requestId && request.state.kind === 'open'));
  const showProgress = overview && !pending && !current?.unlinkedRequests.length && !selectedRequestOpen;
  const showUpdate = showProgress && (!state.verdict || !retainedRunValue030(state.humans)?.length);
  const update = showUpdate
    ? runMessages030(run, undefined, true).reverse().find(row =>
      !!row.instanceId && visible.has(row.instanceId) && !!row.workText?.trim()) : undefined;
  const author = current?.threads.find(item => item.instanceId === update?.instanceId);
  const active = showProgress && !state.verdict && !current?.stale && current?.status === 'active'
    ? agents.filter(item => item.currentActivationId).map(item => {
      const row = current.threads.find(thread => thread.instanceId === item.id);
      return { id: item.id, label: row?.taskLabel || row?.agentLabel || item.agent };
    }) : [];
  const decided = retainedRunValue030(state.humans)?.some(request =>
    request.state.kind === 'consumed' && request.state.resolution.answer?.answer.kind === 'approval');
  const rightOpen = useOperateSelection().graphOpen;
  const leftOpen = useAppStore(store => store.isLeftPanelOpen);
  const showPicker = overview && (!leftOpen || !current || unstarted.length > 0);
  const toggleGraph = () => setOperateGraphOpen(!rightOpen);

  useLayoutEffect(() => {
    const panel = transcript.current;
    if (!panel) return;
    panel.scrollTop = reading.top ?? panel.scrollHeight;
    const atBottom = () => panel.scrollHeight - panel.clientHeight - panel.scrollTop < 24;
    let follow = atBottom();
    const onScroll = () => { follow = atBottom(); };
    panel.addEventListener('scroll', onScroll);
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
      if (follow) panel.scrollTop = panel.scrollHeight;
    });
    if (panel.firstElementChild) observer?.observe(panel.firstElementChild);
    return () => {
      observer?.disconnect();
      panel.removeEventListener('scroll', onScroll);
      reading.top = atBottom() ? undefined : panel.scrollTop;
    };
  }, [reading, task?.scope, details]);
  useLayoutEffect(() => {
    if (!activationId) return;
    const row = Array.from(transcript.current?.querySelectorAll<HTMLElement>('[data-activation]') ?? [])
      .find(element => element.dataset.activation === activationId);
    row?.scrollIntoView?.({ block: 'center' });
  }, [activationId, target]);

  return <ChatSurface>
    <ChatConversationPanel role="region" aria-label={t(instance || agentName ? 'agsdl.run030.instance' : 'agsdl.run030.monitor')}>
      <ChatHeader className="h-14 shrink-0 gap-2 border-b border-border/50">
        <div className="flex min-w-0 items-center gap-3">
          <ChatWorkflowBadge icon="workflow" label={t('agsdl.graph')} onClick={toggleGraph} pressed={!!rightOpen} />
          <div className="min-w-0">
            <h1 className="truncate text-sm font-medium" title={title}>{title}</h1>
            {context && !instance && !agentName && <span className="block truncate text-xs text-muted-foreground" title={context}>{context}</span>}
            {context && (instance || agentName) && <button type="button" className="block max-w-full truncate text-left text-xs text-muted-foreground hover:text-foreground"
              title={context} onClick={() => openWorkflowRun030({ scope: state.scope, machineId: target.machineId, conversationId: target.conversationId })}>{context}</button>}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1 text-xs">
          {task && <PanelHeaderIconButton icon={details ? 'message-circle' : 'list-todo'}
            label={t(details ? 'agsdl.taskAgent.chat' : 'agsdl.taskAgent.controls')} onClick={() => setDetails(!details)} />}
          {instance && <RunOperatorControls030 run={run} local={local} stale={stale} instance={instance} conversationId={target.conversationId} />}
          <PanelHeaderIconButton icon="x" label={t('common.close', { ns: 'translation', defaultValue: 'Close' })} onClick={() => {
            if (!leftOpen) useAppStore.getState().setLeftPanelOpen(true);
            openWorkflowRun030(null);
          }} />
        </div>
      </ChatHeader>
      {task && !details ? <TaskConversation key={task.scope} task={task} responding={!!questions.length}
        responderRef={setComposer} read={() => workflowRunTargetSnapshot030() === target ? localTask(access, state.scope, context030) : undefined}>
        {!!questions.length && renderHumans({
          composer, title, requestId: questions.some(item => item.id === preferred) ? preferred : undefined,
          onRequestSelect: selected => setSelection({ requested: requestId, selected }),
          renderTranscript: (entries, notice) => <>{notice}{entries.filter(item => item.request.state.kind === 'open').map(item => item.content)}</>,
        })}
      </TaskConversation> : <>
      <ChatTranscript ref={transcript} className={`flex-1 ${chatTranscriptPaddingClass}`}>
        <ChatTranscriptContent className="space-y-4">
          {showPicker && <section className="space-y-2" aria-label={t('agsdl.run030.instances')}>
            <h2 className="text-xs font-medium text-muted-foreground">{t('agsdl.run030.instances')}</h2>
            {(!leftOpen || !current) && agents.map(item => {
              const row = current?.threads.find(candidate => candidate.instanceId === item.id);
              return <button key={item.id} type="button" onClick={() => openInstance(item.id)}
                className="flex w-full items-center gap-3 rounded-lg border border-border bg-card/60 px-3 py-2.5 text-left text-sm hover:bg-accent focus-visible:ring-1 focus-visible:ring-ring">
                <Icon name="message-circle" size={15} className="shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{row?.taskLabel || row?.agentLabel || item.agent}</span>
                <span className="text-xs text-muted-foreground">{row?.requests.length ? t('agsdl.run030.waitingHuman')
                  : item.currentActivationId ? t('agsdl.run030.phase.running') : t('agsdl.inbox.action.open')}</span>
                <Icon name="chevron-right" size={14} />
              </button>;
            })}
            {unstarted.map(agent => <button key={agent} type="button" onClick={() => openAgent(agent)}
              className="flex w-full items-center gap-3 rounded-lg border border-border bg-card/60 px-3 py-2.5 text-left text-sm hover:bg-accent">
              <Icon name="message-circle" size={15} />{agent}
            </button>)}
            {!agents.length && !unstarted.length && <p className="text-sm text-muted-foreground">{t('agsdl.messages030.noAgent')}</p>}
          </section>}
          {update?.workText && update.instanceId && <div data-activation={update.id}>
            <button type="button" className="flex max-w-full items-center gap-1 rounded px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => openInstance(update.instanceId!)}>
              <span className="truncate">{author?.agentLabel || update.agent || t('agsdl.run030.instance')}</span>
              <Icon name="chevron-right" size={12} />
            </button>
            <div className="line-clamp-5"><ChatTextTurn role="assistant" preview content={update.workText} /></div>
          </div>}
          {overview && !state.verdict && !showPicker && !current?.unlinkedRequests.length && (
            pending ? <button type="button" onClick={() => openWorkflowRun030({
              scope: state.scope, machineId: target.machineId, conversationId: target.conversationId,
              instanceId: pending.instanceId, requestId: waiting?.id,
            })}
              className="flex max-w-full items-center gap-2 rounded-md p-2 text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring">
              <Icon name="message-circle-question" size={15} className="shrink-0 text-primary" />
              <span className="truncate">{pending.taskLabel || pending.agentLabel}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{t('agsdl.run030.waitingHuman')}</span>
            </button> : active.length > 0 ? <div role="status" className="readable-controls max-w-xl space-y-2 text-foreground">
              {active.map(item => <button key={item.id} type="button" onClick={() => openInstance(item.id)}
                className="flex w-full items-center gap-3 rounded-lg border border-border bg-muted/20 px-3 py-3 text-left hover:bg-primary/5 focus-visible:ring-2 focus-visible:ring-ring">
                <Icon name="loader" size={16} className="shrink-0 text-primary motion-safe:animate-spin" />
                <span className="min-w-0 flex-1 truncate text-sm font-medium">{item.label}</span>
                <span className="shrink-0 text-xs text-muted-foreground">{t('agsdl.run030.phase.running')}</span>
                <Icon name="chevron-right" size={14} className="shrink-0 text-muted-foreground" />
              </button>)}
            </div> : <p role="status" className="px-2 text-sm text-muted-foreground">
              {current?.stale ? t('agsdl.run030.staleShort') : current?.status === 'paused' || current?.status === 'stopping'
                ? t(`agsdl.inbox.status.${current.status}`) : !update && agents.length
                ? t('agsdl.messages030.selectTask') : t('agsdl.run030.verdict.pending')}
            </p>
          )}
          {renderHumans({
            composer, title, requestId: preferred,
            onRequestSelect: selected => setSelection({ requested: requestId, selected }),
            renderTranscript: (requests = [], notice, replying) => <Messages030 instanceId={instanceId} agentName={agentName}
              run={run} stale={stale || !local} refresh={refresh} conversation messageComposer={reading.composer}
              composer={composer} replying={replying} requests={requests} notice={notice} />,
          })}
          {nextDecision && <button type="button" className="readable-controls inline-flex max-w-full items-center gap-2 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-sm font-medium hover:bg-primary/10 focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => openWorkflowRun030({ scope: state.scope, machineId: target.machineId,
              conversationId: target.conversationId, requestId: nextDecision.id })}>
            <Icon name="shield" size={15} className="shrink-0 text-primary" />
            <span className="truncate">{nextDecision.title || t('agsdl.run030.waitingHuman')}</span>
            <Icon name="chevron-right" size={14} className="shrink-0 text-muted-foreground" />
          </button>}
          {overview && state.verdict && <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-2 pt-3">
            <p role="status" className="flex items-center gap-2 text-sm font-medium">
              <Icon name={state.verdict === 'succeeded' ? 'check-circle' : 'triangle-alert'} size={16}
                className={state.verdict === 'succeeded' ? 'text-primary' : 'text-muted-foreground'} />
              {state.verdict === 'succeeded' && decided ? t('agsdl.run030.finished')
                : state.verdict === 'interrupted' ? t('agsdl.execution.interrupted030') : t(`agsdl.run030.verdict.${state.verdict}`)}
            </p>
          </div>}
        </ChatTranscriptContent>
      </ChatTranscript>
      <ChatFooter className="shrink-0 px-3 empty:hidden">
        <div ref={setComposer} className={`${chatComposerWidthClass} space-y-2`} />
      </ChatFooter>
      </>}
    </ChatConversationPanel>
  </ChatSurface>;
}
