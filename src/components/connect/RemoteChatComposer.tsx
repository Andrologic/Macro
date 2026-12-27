import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ComposerTextarea } from '../chat/composer/ComposerTextarea';
import { Monitor, Square, X } from 'lucide-react';
import { SpinnerIcon } from '../ui/SpinnerIcon';
import { notify } from '../ui/toastService';
import { Button } from '../ui/Button';
import { useTranslation } from 'react-i18next';
import type { ConsumerReader, GenerationControl, ReaderPanel, ReaderReply } from '../../services/macroPilot/consumerReader';
import { remoteMessageLimit, type RemoteChatOutbox } from '../../services/macroPilot/remoteChat';
import { ChatComposerFrame, ChatFooter, ChatSendButton, chatComposerWidthClass } from '../chat/ChatLayout';

export function RemoteChatHeader({ title, computer, close, children }: {
  title: string; computer: string; close(): void; children?: React.ReactNode;
}) {
  const { t } = useTranslation();
  return <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border/50 px-4">
    <Monitor className="shrink-0 text-primary" size={16} aria-hidden />
    <div className="min-w-0 flex-1">
      <h1 className="truncate text-sm font-medium">{title}</h1>
      {computer && <p className="truncate text-xs text-muted-foreground">{computer}</p>}
    </div>
    {children}
    <Button size="sm" variant="ghost" aria-label={t('common.close')} onClick={close}><X size={15}/></Button>
  </header>;
}

export const remoteUserBubble = 'ml-auto w-fit max-w-[82%] rounded-xl bg-muted/80 px-3 py-2';

export function OutgoingMessage({ text }: { text: string }) {
  const { t } = useTranslation();
  const bubble = useRef<HTMLElement>(null);
  useLayoutEffect(() => { bubble.current?.scrollIntoView?.({ block: 'nearest' }); }, []);
  return <article ref={bubble} aria-label={t('settings.connectReader.role.user')}
    className={remoteUserBubble + ' relative whitespace-pre-wrap break-words text-sm leading-relaxed'}>
    {text.trim()}
    <span className="absolute right-full top-3 mr-2 flex text-muted-foreground">
      <SpinnerIcon size={13} label={t('settings.connectReader.sendState.pending')} />
    </span>
  </article>;
}

export function SendingFooter() {
  return <ChatFooter className="shrink-0 px-3">
    <div className={chatComposerWidthClass}>
      <ChatComposerFrame className="border-border bg-card/80">
        <RemoteMessageField text="" readOnly disabled edit={() => {}} send={() => {}} />
      </ChatComposerFrame>
    </div>
  </ChatFooter>;
}

export function RemoteChatComposer({ reader, outbox, panelKey, reply, stopAction }: {
  stopAction?: ReturnType<typeof useRemoteStop>; reader: ConsumerReader; outbox: RemoteChatOutbox; panelKey: string; reply: ReaderReply;
}) {
  const { t } = useTranslation();
  const { text, status } = useSyncExternalStore(outbox.subscribe, () => outbox.get(reply.ref));
  const pending = status === 'pending';
  const uncertain = status === 'uncertain';
  const length = Array.from(text).length;
  const tooLong = length > remoteMessageLimit;
  const disabled = pending || Boolean(reply.blocked) || !text.trim() || tooLong;
  const send = () => { if (!disabled) void reader.sendMessage(panelKey, reply); };
  const notice = tooLong ? t('settings.connectReader.limitMessage', { count: remoteMessageLimit })
    : status !== 'idle' ? t(`settings.connectReader.sendState.${status}`)
    : reply.blocked && reply.blocked !== 'generating' ? t(`settings.connectReader.attention.${reply.blocked}`) : null;
  return <ChatFooter className="shrink-0 px-3">
    <div className={chatComposerWidthClass}>
      {notice && <p role="status" className="mb-2 px-1 text-xs text-muted-foreground">{notice}</p>}
      <ChatComposerFrame className="border-border bg-card/80 focus-within:border-primary/50">
        <RemoteMessageField text={text} readOnly={pending || uncertain} disabled={disabled} send={send}
          action={stopAction && !uncertain ? <StopAction {...stopAction} /> : undefined}
          edit={value => outbox.edit(reply.ref, value)} retry={uncertain} />
      </ChatComposerFrame>
    </div>
  </ChatFooter>;
}

// The visible button and the global shortcut share one generation-bound operation.
export function useRemoteStop(reader: ConsumerReader | null, panel?: ReaderPanel) {
  const { t } = useTranslation();
  const key = panel?.key;
  const revision = !panel?.outgoing && panel?.reply?.interactionRevision !== undefined
    ? JSON.stringify(panel.reply) : undefined;
  const [capture, setCapture] = useState<{ reader: ConsumerReader; revision: string; control: GenerationControl }>();
  const [pending, setPending] = useState<GenerationControl>();
  useEffect(() => {
    if (!reader || !key || !revision) return;
    const displayed = reader.getSnapshot().panels.find(p => p.key === key)?.reply;
    if (!displayed || JSON.stringify(displayed) !== revision) return;
    const unsubscribe = reader.watchGeneration(key, displayed, control => setCapture(control ? { reader, revision, control } : undefined));
    return () => {
      unsubscribe();
      setCapture(undefined);
    };
  }, [reader, key, revision]);
  if (!capture || capture.reader !== reader || capture.revision !== revision) return;
  const { control } = capture;
  const stop = async () => {
    setPending(control);
    try { await control.stop(); }
    catch { notify.error(t('settings.connectReader.stopUnconfirmed')); }
    finally { setPending(current => current === control ? undefined : current); }
  };
  return { stop, stopping: pending === control };
}

function StopAction({ stop, stopping }: { stop(): void; stopping: boolean }) {
  const { t } = useTranslation();
  return <button type="button" data-tour-id="chat-stop-button" aria-label={t('chat.stop')} disabled={stopping}
    onClick={stop} className="flex h-9 shrink-0 items-center gap-2 rounded-lg bg-red-500 px-3 text-xs text-white hover:bg-red-600 disabled:opacity-70">
    {stopping ? <SpinnerIcon size={14} /> : <Square size={14} aria-hidden />}
    {t('chat.stop')}
  </button>;
}

export function RemoteMessageField({ text, readOnly, disabled, edit, send, retry, focus, action }: {
  action?: React.ReactNode;
  text: string; readOnly: boolean; disabled: boolean; edit(value: string): void; send(): void; retry?: boolean; focus?: boolean;
}) {
  const { t } = useTranslation();
  const label = retry ? t('common.retry') : t('chat.send');
  const input = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => { if (focus) input.current?.focus(); }, [focus]);
  useLayoutEffect(() => {
    const field = input.current;
    if (!field) return;
    field.style.height = 'auto';
    field.style.height = field.scrollHeight + 'px';
  }, [text]);
  return <>
    <ComposerTextarea ref={input} rows={1} value={text} readOnly={readOnly}
      placeholder={t('settings.connectReader.write')} aria-label={t('settings.connectReader.write')}
      className="max-h-40 min-h-9 min-w-0 flex-1 resize-none bg-transparent px-2 py-2 text-sm leading-5 outline-none placeholder:text-muted-foreground"
      onChange={event => edit(event.currentTarget.value)}
      onKeyDown={event => {
        if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        if (!event.repeat && !retry) send();
      }} />
    {action ?? <ChatSendButton aria-label={label} title={label} disabled={disabled} onClick={send}
      label={retry ? label : undefined} />}
  </>;
}
