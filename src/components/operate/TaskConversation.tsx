import { Fragment, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { taskHistory, type History } from '../../services/operateAgent/history';
import { runTaskTurn } from '../../services/operateAgent/turn';
import type { ReadTask, TaskSnapshot } from '../../services/operateAgent/task';
import { desktopRevocationStorage } from '../../services/operateRevocationJournal';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';
import { ChatFooter, ChatTranscript, ChatTranscriptContent, chatComposerWidthClass, chatTranscriptPaddingClass } from '../chat/ChatLayout';
import { ChatTextComposer } from '../chat/ChatTextComposer';
import { ChatTextTurn } from '../chat/ChatTextTurn';

// Mount with the task's identity as key. The only persisted content is the
// user's draft and visible exchanges, never raw tools, prompts or credentials.
export function TaskConversation({ task, read, children }: {
  task: TaskSnapshot; read: ReadTask; children?: ReactNode;
}) {
  const { t, i18n } = useAgsdlTranslation();
  const [history, setHistory] = useState<History>();
  const [error, setError] = useState<'storage' | 'model' | 'desktop'>();
  const [progress, setProgress] = useState<string>();
  const [retry, setRetry] = useState(0);
  const session = useRef<ReturnType<typeof taskHistory> | undefined>(undefined);
  const turn = useRef<AbortController | undefined>(undefined);
  const panel = useRef<HTMLDivElement>(null);
  const scope = task.scope;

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
  }, [history?.turns, progress]);

  async function send() {
    const owner = session.current;
    if (!owner || !history || !history.draft.trim() || turn.current || error === 'storage' || task.offline) return;
    const controller = new AbortController();
    turn.current = controller;
    setError(undefined);
    setProgress('');
    try {
      try { await owner.save(history); }
      catch { if (owner === session.current) setError('storage'); return; }
      if (controller.signal.aborted) return;
      const exchange = await runTaskTurn({
        read, scope, turns: history.turns, question: history.draft.trim(), signal: controller.signal,
        token: text => setProgress(part => (part ?? '') + text),
      });
      const next = { turns: [...history.turns, exchange], draft: '' };
      if (controller.signal.aborted || owner !== session.current) return;
      setHistory(next);
      await owner.save(next).catch(() => { if (owner === session.current) setError('storage'); });
    } catch {
      if (!controller.signal.aborted && owner === session.current) setError('model');
    } finally {
      if (turn.current === controller) { turn.current = undefined; setProgress(undefined); }
    }
  }

  const run = task.focus ? task.runs.find(r => r.id === task.focus) : task.runs[0];
  const pending = progress !== undefined;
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
        {history?.turns.map((exchange, index) => <Fragment key={index}>
          <ChatTextTurn role="user" content={exchange.question} />
          <ChatTextTurn role="assistant" content={exchange.answer} />
        </Fragment>)}
        {pending && history && <ChatTextTurn role="user" content={history.draft} />}
        {progress && <ChatTextTurn role="assistant" content={progress} />}
        {children}
      </ChatTranscriptContent>
    </ChatTranscript>
    <ChatFooter className="shrink-0 px-3">
      <div className={chatComposerWidthClass}>
        {error && <p role="alert" className="mb-2 text-sm">{t(`agsdl.taskAgent.${error}`)}
          {error === 'storage' && <button className="ml-2 underline" onClick={() => setRetry(n => n + 1)}>{t('agsdl.retry')}</button>}
        </p>}
        <ChatTextComposer placeholder={t('agsdl.taskAgent.placeholder')} value={pending ? '' : history?.draft ?? ''} disabled={!history || error === 'storage'}
          busy={pending} sendDisabled={task.offline}
          stopAction={pending ? { stop: () => turn.current?.abort(), stopping: false } : undefined}
          onChange={draft => { if (history && !turn.current) setHistory({ ...history, draft }); }}
          onSend={() => void send()} />
      </div>
    </ChatFooter>
  </>;
}
