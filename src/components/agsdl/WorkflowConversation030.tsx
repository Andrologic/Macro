import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChatConversationPanel, ChatFooter, ChatHeader, ChatSurface, ChatTranscript, ChatWorkflowBadge } from '../chat/ChatLayout';
import { Icon } from '../ui/Icon';
import { PanelHeaderIconButton } from '../ui/PanelHeaderIconButton';
import { useAppStore } from '../../stores/useAppStore';
import { useOperateInboxStore } from '../../stores/useOperateInboxStore';
import { messageTargets030 } from '../../services/agsdl/messages030';
import { operateMachine, openWorkflowRun030, operatePanelBreakpoint, type WorkflowRunTarget030 } from '../../services/operateWorkspace';
import { runCaptureKey030 } from '../../services/agsdl/runGraphProjection030';
import type { RunInspection030, RunInspectionAccess030 } from '../../services/agsdl/runtimeProjection030';
import { Messages030 } from './Messages030';
import { RunOperatorControls030 } from './RunOperatorControls030';
import type { HumanRequests030Props } from './HumanRequests030';
import { useAgsdlTranslation } from './useAgsdlTranslation';

type ConversationRequests = NonNullable<HumanRequests030Props['conversation']>;

// Retain only ordinary, unsent text and reading positions during this access session.
// Structured answers and private prompts have their own storage and submission paths.
type ReadingState = { getDraft: () => string; setDraft: (value: string) => void; top?: number };
const sessions = new WeakMap<RunInspectionAccess030, Map<string, ReadingState>>();
function readingState(access: RunInspectionAccess030, key: string) {
  const entries = sessions.get(access) ?? new Map<string, ReadingState>();
  if (!sessions.has(access)) sessions.set(access, entries);
  const previous = entries.get(key);
  if (previous) return previous;
  let draft = '';
  const state: ReadingState = { getDraft: () => draft, setDraft: value => { draft = value; } };
  entries.set(key, state);
  return state;
}

export function WorkflowConversation030({ access, run, target, runName, systemLabel, local, stale, refresh, openInstance, openAgent, hiddenAgents, renderHumans }: {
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
  const title = thread?.taskLabel || thread?.agentLabel || instance?.agent || agentName || name;
  const context = [thread?.taskLabel && thread.agentLabel, current?.location.kind === 'remote' && current.location.label, current?.projectLabel, systemLabel || current?.systemLabel, (instance || agentName) && name]
    .filter((part, index, parts) => part && part !== title && parts.indexOf(part) === index).join(' · ');
  const agents = state.instances.filter(item => showHidden || !hiddenAgents?.has(item.agent) ||
    current?.threads.some(row => row.instanceId === item.id && row.requests.length));
  const unstarted = !instance && !agentName && local && !state.verdict ? messageTargets030(run).filter(agent =>
    (showHidden || !hiddenAgents?.has(agent)) && !state.instances.some(item => item.agent === agent && item.selectorKind === 'shared')) : [];
  const rightOpen = useAppStore(store => store.isRightPanelOpen);
  const toggleGraph = () => {
    const app = useAppStore.getState();
    if (!rightOpen && window.innerWidth < operatePanelBreakpoint(app.leftPanelWidth, app.rightPanelWidth) && app.isLeftPanelOpen) app.setLeftPanelOpen(false);
    app.setRightPanelOpen(!rightOpen);
  };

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
  }, [reading]);
  useLayoutEffect(() => {
    if (!activationId) return;
    const row = Array.from(transcript.current?.querySelectorAll<HTMLElement>('[data-activation]') ?? [])
      .find(element => element.dataset.activation === activationId);
    row?.scrollIntoView?.({ block: 'center' });
  }, [activationId, target]);

  return <ChatSurface>
    <ChatConversationPanel role="region" aria-label={t(instance || agentName ? 'agsdl.run030.instance' : 'agsdl.run030.monitor')}>
      <ChatHeader className="min-h-14 shrink-0 gap-2 border-b border-border/50 py-1.5">
        <div className="flex min-w-0 items-center gap-3">
          <ChatWorkflowBadge icon="workflow" label={t('agsdl.graph')} onClick={toggleGraph} />
          <div className="min-w-0">
            <h1 className="truncate text-sm font-medium" title={title}>{title}</h1>
            {context && <button type="button" className="block max-w-full truncate text-left text-xs text-muted-foreground hover:text-foreground"
              title={context} onClick={() => instance || agentName ? openWorkflowRun030({ scope: state.scope, machineId: target.machineId, conversationId: target.conversationId }) : toggleGraph()}>{context}</button>}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1 text-xs">
          {instance && <RunOperatorControls030 run={run} local={local} stale={stale} instance={instance} conversationId={target.conversationId} />}
          <PanelHeaderIconButton icon="x" label={t('common.close', { ns: 'translation', defaultValue: 'Close' })} onClick={() => openWorkflowRun030(null)} />
        </div>
      </ChatHeader>
      <ChatTranscript ref={transcript} className="flex-1 px-[clamp(1rem,4vw,3rem)] pt-6 pb-4">
        <div className="mx-auto max-w-4xl space-y-4">
          {!instance && !agentName && <section className="space-y-2" aria-label={t('agsdl.run030.instances')}>
            <h2 className="text-xs font-medium text-muted-foreground">{t('agsdl.run030.instances')}</h2>
            {agents.map(item => {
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
          {renderHumans({
            composer, requestId: preferred,
            onRequestSelect: selected => setSelection({ requested: requestId, selected }),
            renderTranscript: (requests = [], notice, replying) => <Messages030 instanceId={instanceId} agentName={agentName}
              run={run} stale={stale || !local} refresh={refresh} conversation reading={reading}
              composer={composer} replying={replying} requests={requests} notice={notice} />,
          })}
        </div>
      </ChatTranscript>
      <ChatFooter className="shrink-0 px-3 empty:hidden">
        <div ref={setComposer} className="mx-auto w-full max-w-3xl space-y-2" />
      </ChatFooter>
    </ChatConversationPanel>
  </ChatSurface>;
}
