import { Fragment, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { taskHistory, type History } from '../../services/operateAgent/history';
import { runTaskTurn, UnverifiedReportsError } from '../../services/operateAgent/turn';
import { selectedTaskModel } from '../../composition/operateTaskAgent';
import type { ReadTask, TaskSnapshot } from '../../services/operateAgent/task';
import { desktopRevocationStorage } from '../../services/operateRevocationJournal';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';
import { ChatFooter, ChatTranscript, ChatTranscriptContent, chatComposerWidthClass, chatTranscriptPaddingClass } from '../chat/ChatLayout';
import { ChatTextComposer } from '../chat/ChatTextComposer';
import { ChatTextTurn } from '../chat/ChatTextTurn';
import { decision, type Proposal } from '../../services/operateAgent/actions';
import { Button } from '../ui/Button';
import { serverScheduleStamp } from './operateColumnModel';
import { LaunchPermissions } from './LaunchPermissions';

const labels = {
  schedule: 'agsdl.schedule.action', reschedule: 'agsdl.taskAgent.reschedule', clear_schedule: 'agsdl.inbox.server.lifecycle.clear',
  launch: 'agsdl.inbox.server.launchNow', prepare: 'agsdl.taskAgent.prepare', stop: 'agsdl.inbox.server.control.stop',
  revoke: 'agsdl.inbox.server.confirmRevoke', suspend: 'agsdl.inbox.server.lifecycle.suspend',
  resume: 'agsdl.inbox.server.lifecycle.resume', pauseRun: 'agsdl.operator.pauseRun', resumeRun: 'agsdl.operator.resumeRun',
};
const effects = {
  schedule: 'agsdl.inbox.server.consent.warning', reschedule: 'agsdl.inbox.server.consent.warning',
  clear_schedule: 'agsdl.inbox.server.lifecycle.clearEffect',
  launch: 'agsdl.inbox.server.consent.warning', prepare: 'agsdl.taskAgent.prepared', stop: 'agsdl.taskAgent.stopEffect',
  revoke: 'agsdl.inbox.server.revokeEffect', suspend: 'agsdl.inbox.server.lifecycle.suspendEffect',
  resume: 'agsdl.inbox.server.lifecycle.resumeEffect', pauseRun: 'agsdl.operator.approvalsExpiring', resumeRun: '',
};
type Review = { proposal: Proposal; decide: ReturnType<typeof decision> };

// Mount with the task's identity as key. The only persisted content is the
// user's draft and visible exchanges, never raw tools, prompts or credentials.
export function TaskConversation({ task, read, children, responding, responderRef }: {
  task: TaskSnapshot; read: ReadTask; children?: ReactNode; responding?: boolean; responderRef?: Ref<HTMLDivElement>;
}) {
  const { t, i18n } = useAgsdlTranslation();
  const [history, setHistory] = useState<History>();
  const [error, setError] = useState<'storage' | 'model' | 'desktop' | 'unverifiedReports'>();
  const [progress, setProgress] = useState<string | null>();
  const [review, setReview] = useState<Review>();
  const deciding = useRef(false);
  const [retry, setRetry] = useState(0);
  const session = useRef<ReturnType<typeof taskHistory> | undefined>(undefined);
  const turn = useRef<AbortController | undefined>(undefined);
  const panel = useRef<HTMLDivElement>(null);
  const scope = task.scope;

  function scheduleText({ previous, timing }: Proposal) {
    const language = i18n.resolvedLanguage;
    const describe = (item: NonNullable<Proposal['previous']>) => {
      const { repeat } = item;
      const weekday = (day: number) => new Date(Date.UTC(2024, 0, 1 + day))
        .toLocaleDateString(language, { weekday: 'short', timeZone: 'UTC' });
      const recurrence = repeat?.kind === 'weekly' ? repeat.weekdays.map(weekday).join(', ')
        : repeat?.kind === 'hourly' ? t('agsdl.taskAgent.interval', {
          duration: new Intl.NumberFormat(language, { style: 'unit', unit: 'hour', unitDisplay: 'long' }).format(repeat.hours),
        }) : repeat ? t(`agsdl.schedule.${repeat.kind}`) : '';
      return [recurrence, serverScheduleStamp(item, language, 'full')].filter(Boolean).join(' · ');
    };
    return [previous && describe(previous), timing && describe({ ...timing, nextAtMs: timing.firstAtMs })]
      .filter(Boolean).join(' → ');
  }

  useLayoutEffect(() => {
    const storage = desktopRevocationStorage();
    if (!storage) { setError('desktop'); return; }
    const current = taskHistory(storage, scope);
    session.current = current;
    void current.read().then(value => {
      if (current === session.current) { setHistory(value); setError(undefined); }
    }, () => { if (current === session.current) setError('storage'); });
    return () => {
      session.current = undefined;
      turn.current?.abort();
      turn.current = undefined;
    };
  }, [scope, retry]);

  useLayoutEffect(() => {
    if (!history || error === 'storage' || !session.current) return;
    const owner = session.current;
    let saved = false;
    const save = () => {
      if (saved) return;
      saved = true;
      void owner.save(history).catch(() => { if (owner === session.current) setError('storage'); });
    };
    const timer = setTimeout(save, 350);
    return () => { clearTimeout(timer); if (session.current !== owner) save(); };
  }, [history, error]);

  useLayoutEffect(() => {
    const view = panel.current;
    if (view) view.scrollTop = view.scrollHeight;
  }, [history?.turns, progress, responding, review]);

  useLayoutEffect(() => {
    if (!responding) return;
    turn.current?.abort();
    setReview(undefined);
  }, [responding]);

  async function send() {
    const owner = session.current;
    if (!owner || !history || !history.draft.trim() || turn.current || deciding.current || review || responding || error === 'storage' || task.offline) return;
    const controller = new AbortController();
    turn.current = controller;
    setError(undefined);
    setProgress('');
    try {
      try { await owner.save(history); }
      catch { if (owner === session.current) setError('storage'); return; }
      if (controller.signal.aborted) return;
      const exchange = await runTaskTurn({
        allowProposals: true,
        read, scope, turns: history.turns, question: history.draft.trim(), signal: controller.signal,
        token: text => setProgress(part => (part ?? '') + text),
      }, selectedTaskModel);
      if (controller.signal.aborted || owner !== session.current) return;
      if (exchange.proposal) {
        setReview({ proposal: exchange.proposal, decide: decision(read, scope, exchange.proposal) });
        return;
      }
      const next = { turns: [...history.turns, exchange], draft: '' };
      setHistory(next);
      await owner.save(next).catch(() => { if (owner === session.current) setError('storage'); });
    } catch (cause) {
      if (!controller.signal.aborted && owner === session.current)
        setError(cause instanceof UnverifiedReportsError ? 'unverifiedReports' : 'model');
    } finally {
      if (turn.current === controller) { turn.current = undefined; setProgress(undefined); }
    }
  }

  async function resolve(accept: boolean) {
    const owner = session.current;
    if (!review || !history || !owner || deciding.current || responding) return;
    deciding.current = true;
    const { proposal } = review;
    try {
      setReview(undefined);
      setProgress(null);
      const outcome = await review.decide(accept);
      const answer = [t(labels[proposal.kind]), proposal.label, proposal.version && 'v' + proposal.version,
        proposal.server, scheduleText(proposal), t(`agsdl.taskAgent.${outcome}`)].filter(Boolean).join(' · ');
      const next = { turns: [...history.turns, { question: history.draft, answer, runId: proposal.runId }], draft: '' };
      if (session.current === owner) setHistory(next);
      await owner.save(next).catch(() => { if (owner === session.current) setError('storage'); });
    } finally {
      deciding.current = false;
      if (session.current === owner) setProgress(undefined);
    }
  }

  const run = task.focus ? task.runs.find(r => r.id === task.focus) : task.runs[0];
  const pending = progress !== undefined;
  const change = review?.proposal;
  const valid = change && !task.offline && !task.stale && task.commands?.some(c => c.kind === change.kind && c.key === change.key);
  return <>
    <ChatTranscript ref={panel} className={`flex-1 ${chatTranscriptPaddingClass}`}>
      <ChatTranscriptContent className="space-y-4">
        <div className="text-xs text-muted-foreground" role="status">
          {[task.offline && t('agsdl.inbox.server.offline'),
            run ? t(`agsdl.inbox.status.${run.status}`) : t('agsdl.taskAgent.noRun'),
            run?.version !== undefined && 'v' + run.version,
            run?.startedAtMs !== undefined && new Date(run.startedAtMs).toLocaleString(i18n.resolvedLanguage),
            (task.offline || task.stale) && task.observedAtMs && t('agsdl.inbox.server.panel.synced', { time: new Date(task.observedAtMs).toLocaleString(i18n.resolvedLanguage) }),
          ].filter(Boolean).join(' · ')}
        </div>
        {run?.summary && <p className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{run.summary}</p>}
        {task.launch && <p role="status" className="text-xs text-muted-foreground">
          {t(`agsdl.inbox.server.launchStatus.${task.launch.state}`)}
        </p>}
        {history?.turns.map((exchange, index) => <Fragment key={index}>
          <ChatTextTurn role="user" content={exchange.question} />
          <ChatTextTurn role="assistant" content={exchange.answer} />
        </Fragment>)}
        {(pending || change) && history && <ChatTextTurn role="user" content={history.draft} />}
        {progress && <ChatTextTurn role="assistant" content={progress} />}
        {children}
      </ChatTranscriptContent>
    </ChatTranscript>
    <ChatFooter className="shrink-0 px-3">
      <div className={chatComposerWidthClass}>
        {error && <p role="alert" className="mb-2 text-sm">{t(`agsdl.taskAgent.${error}`)}
          {error === 'storage' && <button className="ml-2 underline" onClick={() => setRetry(n => n + 1)}>{t('agsdl.retry')}</button>}
        </p>}
        {responding ? <div ref={responderRef} /> : change ? <div className="space-y-2 pb-2 text-sm [overflow-wrap:anywhere]">
          <p className="font-medium">{[t(labels[change.kind]), change.label, change.version && 'v' + change.version, change.server, change.runId].filter(Boolean).join(' · ')}</p>
          {!valid ? <p role="status">{t('agsdl.taskAgent.changed')}</p> : <>
            {effects[change.kind] && <p>{t(effects[change.kind])}</p>}
            {(change.timing || change.previous) && <p>{scheduleText(change)}</p>}
            {(change.kind === 'launch' || change.timing) && <LaunchPermissions context={change.launchContext} />}
          </>}
          <div className="flex gap-2">
            <Button size="sm" variant="ghost" onClick={() => void resolve(false)}>{t('agsdl.cancel')}</Button>
            <Button size="sm" disabled={!valid || error === 'storage'} onClick={() => void resolve(true)}>{t(labels[change.kind])}</Button>
          </div>
        </div> : <ChatTextComposer placeholder={t('agsdl.taskAgent.placeholder')} value={pending ? '' : history?.draft ?? ''} disabled={!history || error === 'storage'}
          busy={pending} sendDisabled={task.offline}
          stopAction={typeof progress === 'string' ? { stop: () => turn.current?.abort(), stopping: false } : undefined}
          onChange={draft => { if (history && !turn.current) setHistory({ ...history, draft }); }}
          onSend={() => void send()} />}
      </div>
    </ChatFooter>
  </>;
}
