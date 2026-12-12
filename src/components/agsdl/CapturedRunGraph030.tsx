import { EyeOff } from 'lucide-react';
import { useMemo, useState } from 'react';
import { displayWithAgentNames, projectViewer } from '../../services/agsdl/viewer';
import { projectSystemOverview } from '../../services/agsdl/systemOverview';
import type { NativeCardState } from '../../services/agsdl/executionView';
import { WorkflowGraph } from './WorkflowGraph';
import type { WorkflowOccurrenceBadge030 } from './WorkflowStatusBadge';
import type { RunGraphBridge030 } from './RunInspector030';
import { useAgsdlTranslation } from './useAgsdlTranslation';

export function CapturedRunGraph030({ bridge, currentSource, onInspect, hiddenAgents, agentNames, onOpenInstance, onOpenAgent, activeAgent, activeInstance, activeActivation }: {
  agentNames?: Readonly<Record<string, string>>;
  onOpenAgent?: (name: string) => void; activeAgent?: string;
  activeInstance?: string; activeActivation?: string;
  bridge: RunGraphBridge030; currentSource?: string; onInspect?: () => void;
  hiddenAgents?: ReadonlySet<string>; onOpenInstance?: (id: string) => void;
}) {
  const { t } = useAgsdlTranslation();
  const document = useMemo(() => {
    try { return projectViewer(bridge.capture.authoredSource, { display: displayWithAgentNames(agentNames) }, [], true); } catch { return null; }
  }, [bridge.capture.authoredSource, agentNames]);
  const graph = document?.graphs[0];
  const system = useMemo(() => projectSystemOverview(graph, document?.declarations ?? []), [graph, document]);
  const cards = useMemo(() => system.cards.map(card => typeof card.details.agentName === 'string' && hiddenAgents?.has(card.details.agentName)
    ? { ...card, hiddenInOperate: true } : card), [system.cards, hiddenAgents]);
  const hiddenInstances = bridge.inspection?.state.instances.filter(instance => hiddenAgents?.has(instance.agent) && !instance.discarded);
  const badges: Record<string, WorkflowOccurrenceBadge030[]> = {};
  const stateFor = (phase: string, stop: boolean): NativeCardState => stop || phase === 'withdrawingSteer' ? 'stopRequested'
    : ['done', 'completed', 'succeeded', 'ended'].includes(phase) ? 'completed'
    : phase === 'failed' ? 'failed' : ['cancelled', 'withdrawn'].includes(phase) ? 'stopped'
    : phase === 'waiting' ? 'approval' : ['running', 'steering', 'live', 'body', 'group', 'barrier'].includes(phase) ? 'active'
    : ['queued', 'ready', 'pending', 'preparing'].includes(phase) ? 'queued' : 'uncertain';
  for (const visit of bridge.occurrences) {
    if (!visit.staticOccurrenceId) continue;
    const activation = visit.occurrence.activation;
    (badges[visit.staticOccurrenceId] ??= []).push({ activationId: visit.activationId,
      state: stateFor(activation.phase, activation.stopRequested), partial: bridge.occurrenceRead.stale || !bridge.occurrenceRead.complete });
  }
  const [choices, setChoices] = useState<string>();
  const visits = choices ? bridge.occurrences.filter(visit => visit.staticOccurrenceId === choices) : [];
  const active = activeInstance && [...bridge.occurrences].reverse().find(visit => visit.occurrence.activation.instanceId === activeInstance &&
    (!activeActivation || visit.activationId === activeActivation));
  const selectedStep = choices ?? (active && active.staticOccurrenceId) ?? bridge.selectedStepId;
  const agent = activeAgent ?? bridge.inspection?.state.instances.find(item => item.id === activeInstance)?.agent;
  const selected = system.cards.find(card => graph ? selectedStep && card.static030?.occurrenceId === selectedStep
    : agent && card.kind === 'Agent' && card.id === agent)?.path ?? '';
  return <div className="agsdl-captured-graph" data-captured-run={bridge.capture.systemStartId}>
    {document ? <WorkflowGraph selectionMode="select" cards={cards} edges={system.edges} entry={system.entry} compositions={document.graphs} declarations={document.declarations}
      source={bridge.capture.authoredSource} selected={selected} occurrenceBadges={badges} title={card => card.title || t('agsdl.viewer.unnamed')}
      select={path => {
        const card = system.cards.find(card => card.path === path);
        if (!graph && card?.kind === 'Agent' && onOpenAgent) {
          const shared = bridge.inspection?.state.instances.find(item => item.agent === card.id && item.selectorKind === 'shared');
          if (shared) onOpenInstance?.(shared.id);
          else onOpenAgent(card.id);
          return;
        }
        bridge.selectStep(card?.static030?.occurrenceId);
        const step = card?.static030?.occurrenceId;
        const matches = step ? bridge.occurrences.filter(visit => visit.staticOccurrenceId === step) : [];
        setChoices(matches.length > 1 || (step && !matches.length) ? step : undefined);
        if (matches.length === 1) bridge.selectOccurrence(matches[0].key);
        if (path) onInspect?.();
      }} /> : <p role="status">{t('agsdl.viewer.unreadable')}</p>}
    {choices && <div className="absolute inset-x-2 bottom-10 z-10 max-h-40 overflow-auto rounded-md border border-border bg-card p-2 text-xs shadow-lg">
      <div className="flex items-center justify-between gap-2">
        <span>{t('agsdl.run030.occurrenceCount', { count: visits.length })}</span>
        <button type="button" className="p-1" onClick={() => setChoices(undefined)}>{t('agsdl.shell030.close')}</button>
      </div>
      {visits.map((visit, index) => <button key={visit.key} type="button" className="block w-full rounded p-1 text-left hover:bg-accent"
        onClick={() => { setChoices(undefined); bridge.selectOccurrence(visit.key); }}>
        {index + 1} · {visit.occurrence.activation.agent || t('agsdl.run030.externalWork')}
      </button>)}
    </div>}
    {!!hiddenInstances?.length && onOpenInstance && <details className="absolute bottom-8 left-2 z-10 rounded border border-border bg-background px-2 py-1 text-xs">
      <summary className="cursor-pointer">{t('agsdl.inbox.chipHidden')}</summary>
      <ul className="max-h-48 overflow-auto">{hiddenInstances.map(instance => <li key={instance.id}>
        <button type="button" className="flex items-center gap-1 rounded px-1 py-0.5 hover:bg-accent" onClick={() => onOpenInstance(instance.id)}>
          <EyeOff size={11} aria-hidden="true" />{instance.agent}{instance.selectorName && ` · ${instance.selectorName}`}
        </button>
      </li>)}</ul>
    </details>}
    <span className="agsdl-capture-label" role="status">{t(currentSource !== undefined && currentSource !== bridge.capture.authoredSource ? 'agsdl.canvas030.capturedDifferent' : 'agsdl.canvas030.captured')}
      {' · '}{t('agsdl.run030.sourceRevision')} {bridge.capture.source.revision}
      {bridge.occurrenceRead.stale && ` · ${t('agsdl.run030.staleShort')}`}</span>
  </div>;
}
