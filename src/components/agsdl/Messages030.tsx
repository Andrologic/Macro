import { useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChatTurn } from '../chat/ChatTurn';
import { ChatTextComposer } from '../chat/ChatTextComposer';
import type { ConversationRequestEntry030 } from './HumanRequests030';
import { runCaptureKey030 } from '../../services/agsdl/runGraphProjection030';
import { useAgsdlTranslation } from './useAgsdlTranslation';
import type { RunInspection030 } from '../../services/agsdl/runtimeProjection030';
import { messagePrompt030, messageTargets030, runMessages030, sendRunMessage030 } from '../../services/agsdl/messages030';

export function Messages030({ run, stale, refresh, instanceId, conversation, requests = [], notice, composer, replying }: {
  instanceId?: string; run: RunInspection030; stale: boolean; refresh: () => void; conversation?: boolean;
  requests?: readonly ConversationRequestEntry030[]; notice?: ReactNode;
  composer?: HTMLDivElement | null; replying?: boolean;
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
  if (conversation) {
    const activationIds = new Set(messages.map(row => row.id));
    const captureKey = runCaptureKey030(run.state.scope);
    const byActivation = new Map<string | undefined, ReactNode[]>();
    for (const { request, content } of requests) {
      const link = request.occurrences.find(({ activation }) => activation.kind === 'available' &&
        activationIds.has(activation.activationId) && runCaptureKey030(activation.scope) === captureKey)?.activation;
      const id = link?.kind === 'available' ? link.activationId : undefined;
      const entries = byActivation.get(id) ?? [];
      entries.push(content);
      byActivation.set(id, entries);
    }
    return <section aria-label={title} className="min-w-0 space-y-5" data-tour-id="chat-transcript">
      {notice}
      {instanceView && !requests.length && !messages.some(row => row.message || row.workText) &&
        <p role="status" className="text-muted-foreground">{tr('traceUnavailable')}</p>}
      {messages.map(row => {
        const entries = byActivation.get(row.id);
        if (!row.message && !row.workText && !entries) return null;
        const work = row.workText && <ChatTurn role="assistant" content={row.workText} />;
        const waiting = row.phase === 'waiting';
        return <div key={row.id} className="space-y-4">
          {row.message && <ChatTurn role={row.message.sender === 'host' ? 'user' : 'assistant'} content={messagePrompt030(row.message.messageJson)} />}
          {waiting && work}
          {entries}
          {!waiting && work}
        </div>;
      })}
      {byActivation.get(undefined)}
      {canSend && !replying && composer && createPortal(<>
        <ChatTextComposer value={prompt} onChange={setPrompt} onSend={() => void send()} disabled={stale} busy={busy}>
          {!instanceView && targets.length > 1 && <label>{tr('agent')}<select className="ml-2 rounded bg-background p-1" value={target} disabled={stale}
            onChange={event => setAgent(event.target.value)}>{targets.map(name => <option key={name}>{name}</option>)}</select></label>}
          <select aria-label={tr('delivery')} className="rounded bg-background p-1" value={mode} disabled={stale}
            onChange={event => setMode(event.target.value as 'queue' | 'steer')}><option value="steer">{tr('steer')}</option><option value="queue">{tr('queue')}</option></select>
        </ChatTextComposer>
        {error && <p role="alert" className="pt-2 text-xs">{tr('error')}</p>}
      </>, composer)}
    </section>;
  }
  if (!instanceView && !targets.length && !messages.length) return null;
  return <section aria-label={title} className="space-y-2 rounded border border-border p-2">
    <h3 className="font-medium">{title}</h3>
    {instanceView && (messages.length ? <p className="text-muted-foreground">{tr('traceLimit')}</p>
      : <p role="status">{tr('traceUnavailable')}</p>)}
    {canSend && <div className="space-y-1">
      {!instanceView && <label className="block">{tr('agent')}<select className="ml-2 max-w-full rounded border border-border bg-background p-1" value={target} onChange={event => setAgent(event.target.value)}>{targets.map(name => <option key={name}>{name}</option>)}</select></label>}
      <label className="block">{tr('delivery')}<select className="ml-2 max-w-full rounded border border-border bg-background p-1" value={mode} disabled={readOnly} onChange={event => setMode(event.target.value as 'queue' | 'steer')}><option value="steer">{tr('steer')}</option><option value="queue">{tr('queue')}</option></select></label>
      <textarea className="w-full rounded border border-border bg-background p-2" aria-label={tr('prompt')} value={prompt} readOnly={readOnly} onChange={event => setPrompt(event.target.value)} />
      <button type="button" disabled={sendDisabled} className="rounded border border-border px-2 py-1 disabled:opacity-50" onClick={() => void send()}>{tr(busy ? 'sending' : 'send')}</button>
      {error && <p role="alert">{tr('error')}</p>}
    </div>}
    <ol className="space-y-2">{messages.map(row => {
      const destination = row.step?.join(' / ') || row.agent;
      const message = row.message;
      const prompt = message && messagePrompt030(message.messageJson);
      return <li key={row.id} className="min-w-0 break-words border-t border-border pt-1">
        {message && <>
          <p>{!instanceView && message.sender === 'host' ? tr('you') : message.sender} → {destination}</p>
          <p>{message.statuses.map(status => ['sent', 'queued', 'delivered', 'consumed', 'fallback'].includes(status) ? tr(status) : status).join(' · ')}</p>
          <p className="whitespace-pre-wrap">{prompt}</p>
          {instanceView && prompt !== message.messageJson && <details>
            <summary>{t('agsdl.human030.messageDetails')}</summary>
            <pre className="whitespace-pre-wrap break-all">{message.messageJson}</pre>
          </details>}
        </>}
        {row.workText && <>
          {instanceView && <p className="text-muted-foreground">{destination} · {tr('workText')}</p>}
          <p className="whitespace-pre-wrap">{row.workText}</p>
        </>}
      </li>;
    })}</ol>
  </section>;
}
