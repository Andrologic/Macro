import { useRef, useState, type ReactNode } from 'react';
import { useAgsdlTranslation } from './useAgsdlTranslation';
import type { RunInspection030 } from '../../services/agsdl/runtimeProjection030';
import { messagePrompt030, messageTargets030, runMessages030, sendRunMessage030 } from '../../services/agsdl/messages030';

export function Messages030({ run, stale, refresh, instanceId, conversation, requests }: {
  instanceId?: string; run: RunInspection030; stale: boolean; refresh: () => void; conversation?: boolean; requests?: ReactNode;
}) {
  const { t } = useAgsdlTranslation();
  const tr = (key: string) => t(`agsdl.messages030.${key}`);
  const targets = messageTargets030(run, instanceId);
  const [agent, setAgent] = useState('');
  const [mode, setMode] = useState<'queue' | 'steer'>('steer');
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const pending = useRef<{ key: string; id: string }>(null);
  const messages = runMessages030(run, instanceId, conversation);
  const instanceView = instanceId !== undefined;
  const readOnly = instanceView && stale;
  const title = tr(instanceView ? 'instanceTrace' : 'title');
  const target = targets.includes(agent) ? agent : targets[0];
  const canSend = target && run.state.verdict === null && !run.state.stopping && run.state.ownerStatus === 'live';
  const sendDisabled = stale || busy || !prompt.trim();
  const send = async () => {
    if (!canSend || sendDisabled) return;
    setBusy(true); setError(false);
    const key = JSON.stringify([target, mode, prompt]);
    if (pending.current?.key !== key) pending.current = { key, id: crypto.randomUUID() };
    try {
      await sendRunMessage030(run, target, mode, prompt, instanceId, pending.current.id);
      pending.current = null;
      setPrompt('');
      refresh();
    } catch { setError(true); refresh(); }
    finally { setBusy(false); }
  };
  if (!conversation && !instanceView && !targets.length && !messages.length) return null;
  const composer = canSend && <div className={conversation ? 'sticky bottom-0 mt-auto space-y-2 rounded-xl border border-border bg-card p-3' : 'space-y-1'}>
      {!instanceView && <label className="block">{tr('agent')}<select className="ml-2 max-w-full rounded border border-border bg-background p-1" value={target} onChange={event => setAgent(event.target.value)}>{targets.map(name => <option key={name}>{name}</option>)}</select></label>}
      <label className="block">{tr('delivery')}<select className="ml-2 max-w-full rounded border border-border bg-background p-1" value={mode} disabled={readOnly} onChange={event => setMode(event.target.value as 'queue' | 'steer')}><option value="steer">{tr('steer')}</option><option value="queue">{tr('queue')}</option></select></label>
      <textarea className="w-full rounded border border-border bg-background p-2" aria-label={tr('prompt')} value={prompt} readOnly={readOnly} onChange={event => setPrompt(event.target.value)}
        onKeyDown={event => { if (conversation && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void send(); } }} />
      <button type="button" disabled={sendDisabled} className={conversation ? 'rounded bg-primary px-3 py-1.5 text-primary-foreground disabled:opacity-50' : 'rounded border border-border px-2 py-1 disabled:opacity-50'} onClick={() => void send()}>{tr(busy ? 'sending' : 'send')}</button>
      {error && <p role="alert">{tr('error')}</p>}
    </div>;
  const transcript = <ol className={conversation ? 'space-y-4' : 'space-y-2'}>{messages.map(row => {
      const destination = row.step?.join(' / ') || row.agent;
      const message = row.message;
      const prompt = message && messagePrompt030(message.messageJson);
      return <li key={row.id} className={conversation ? 'flex min-w-0 flex-col gap-3 text-sm [overflow-wrap:anywhere]' : 'min-w-0 break-words border-t border-border pt-1'}>
        {message && <div className={conversation ? 'max-w-[85%] self-end rounded-xl bg-primary/10 px-3 py-2' : undefined}>
          <p className={conversation ? 'text-xs text-muted-foreground' : undefined}>{(conversation || !instanceView) && message.sender === 'host' ? tr('you') : message.sender} → {destination}</p>
          {!conversation && <p>{message.statuses.map(status => ['sent', 'queued', 'delivered', 'consumed', 'fallback'].includes(status) ? tr(status) : status).join(' · ')}</p>}
          <p className="whitespace-pre-wrap">{prompt}</p>
          {instanceView && prompt !== message.messageJson && <details>
            <summary>{t('agsdl.human030.messageDetails')}</summary>
            <pre className="whitespace-pre-wrap break-all">{message.messageJson}</pre>
          </details>}
        </div>}
        {row.workText && <div className={conversation ? 'max-w-[90%] self-start rounded-xl bg-muted/45 px-3 py-2' : undefined}>
          {(conversation || instanceView) && <p className={conversation ? 'text-xs text-muted-foreground' : 'text-muted-foreground'}>{conversation ? row.agent ?? destination : `${destination} · ${tr('workText')}`}</p>}
          <p className="whitespace-pre-wrap">{row.workText}</p>
        </div>}
      </li>;
    })}</ol>;
  return <section aria-label={title} className={conversation ? 'flex min-w-0 flex-1 flex-col gap-4' : 'space-y-2 rounded border border-border p-2'}>
    {!conversation && <h3 className="font-medium">{title}</h3>}
    {instanceView && (
      messages.length ? !conversation && <p className="text-muted-foreground">{tr('traceLimit')}</p>
        : <p role="status" className="text-muted-foreground">{tr('traceUnavailable')}</p>
    )}
    {!conversation && composer}
    {transcript}
    {requests}
    {conversation && composer}
  </section>;
}
