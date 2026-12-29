import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { RestartSafetySnapshot } from '../../services/restartSafety';
import { readRestartExecutionTitle } from '../../services/restartExecutionTitles';
import { Icon } from '../ui/Icon';

export const UpdateImpactList = ({ snapshot }: { snapshot: RestartSafetySnapshot }) => {
  const { t } = useTranslation();
  const [titles, setTitles] = useState<ReadonlyMap<string, string>>(new Map());
  const { activeAgents, activeExecutions } = snapshot;

  useEffect(() => {
    let cancelled = false;
    // Resolve one capture at a time without delaying the warning or the safe action.
    const resolveTitles = async () => {
      for (const run of activeExecutions ?? []) {
        if (run.title) continue;
        const title = await readRestartExecutionTitle(run.id);
        if (cancelled) return;
        if (title) setTitles(previous => new Map(previous).set(run.id, title));
      }
    };
    void resolveTitles();
    return () => { cancelled = true; };
  }, [activeExecutions]);

  const counts = new Map<string, number>();
  const items = [...activeAgents, ...(activeExecutions ?? [])].map(activity => {
    const execution = activity.kind === 'execution';
    const title = execution ? activity.title ?? titles.get(activity.id) : activity.title;
    const name = title && title !== activity.id ? title : null;
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
    const summary = ['compacting', 'safety_compacting', 'model_switch_compacting', 'recovering_overflow', 'overflow_recovery']
      .includes(activity.phase);
    const consequence = execution
      ? t('updates.executionRisk', 'You may not be able to resume this run.')
      : summary
        ? t('updates.compactionRisk', 'The conversation summary may be interrupted.')
        : activity.phase === 'persisting'
          ? t('updates.savingRisk', 'The latest messages may not be saved.')
          : t('updates.responseRisk', 'The current reply may be incomplete.');
    return { ...activity, name, consequence, execution, summary };
  });

  return (
    <ul className="divide-y divide-border/70 rounded-lg border border-border bg-muted/20">
      {items.map(({ kind, id, name, consequence, execution, summary }) => (
        <li key={`${kind}:${id}`} className="flex items-start gap-3 px-3.5 py-3">
          <span className="mt-0.5 shrink-0 rounded-md bg-primary/10 p-2 text-primary">
            <Icon name={execution ? 'workflow' : summary ? 'file-text' : 'message-square'} size={16} />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span title={name ?? undefined} className="line-clamp-2 min-w-0 text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                {name ?? (execution ? t('updates.implementActivity', 'Run') : t('updates.agentActivity', 'Chat'))}
              </span>
              {(!name || counts.get(name) !== 1) && (
                <code className="text-xs text-muted-foreground [overflow-wrap:anywhere]" title={id} aria-label={id}>
                  {id.length > 20 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id}
                </code>
              )}
            </div>
            <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{consequence}</p>
          </div>
        </li>
      ))}
    </ul>
  );
};
