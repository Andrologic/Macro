import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ChatTextComposer } from '../chat/ChatTextComposer';
import { ChatPlainText, ChatTurn } from '../chat/ChatTurn';
import { ChatComposerNotice, ChatComposerNoticeStack } from '../chat/ChatComposerNotices';
import { Monitor, X } from 'lucide-react';
import { SpinnerIcon } from '../ui/SpinnerIcon';
import { notify } from '../ui/toastService';
import { Button } from '../ui/Button';
import { useTranslation } from 'react-i18next';
import type { ConsumerReader, GenerationControl, ReaderPanel, ReaderReply } from '../../services/macroPilot/consumerReader';
import { remoteMessageLimit, type RemoteChatOutbox } from '../../services/macroPilot/remoteChat';
import { ChatConversationHeader, ChatFooter, chatComposerWidthClass } from '../chat/ChatLayout';

export function RemoteChatHeader({ title, computer, close, children }: {
  title: string; computer: string; close(): void; children?: React.ReactNode;
}) {
  const { t } = useTranslation();
  return <ChatConversationHeader title={title} subtitle={computer}
    icon={<Monitor className="text-primary" size={14} aria-hidden />}>
    {children}
    <Button size="sm" variant="ghost" aria-label={t('common.close')} onClick={close}><X size={15}/></Button>
  </ChatConversationHeader>;
}

export function OutgoingMessage({ text }: { text: string }) {
  const { t } = useTranslation();
  const bubble = useRef<HTMLElement>(null);
  useLayoutEffect(() => { bubble.current?.scrollIntoView?.({ block: 'nearest' }); }, []);
  return <article ref={bubble} aria-label={t('settings.connectReader.role.user')} data-chat-message-role="user">
    <ChatTurn role="user">
      <ChatPlainText role="user">{text.trim()}</ChatPlainText>
      <span className="absolute bottom-2 right-2 flex size-7 items-center justify-center">
        <SpinnerIcon size={13} className="text-muted-foreground" label={t('settings.connectReader.sendState.pending')} />
      </span>
    </ChatTurn>
  </article>;
}

export function SendingFooter() {
  const { t } = useTranslation();
  return <ChatFooter className="shrink-0 px-3">
    <div className={chatComposerWidthClass}>
      <ChatTextComposer value="" busy placeholder={t('settings.connectReader.write')} onChange={() => {}} onSend={() => {}} />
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
  return <>
    {notice && <ChatComposerNoticeStack>
      <ChatComposerNotice tone="neutral" icon="alert-circle">{notice}</ChatComposerNotice>
    </ChatComposerNoticeStack>}
    <ChatFooter className="shrink-0 px-3">
      <div className={chatComposerWidthClass}>
        <ChatTextComposer value={text} onChange={value => outbox.edit(reply.ref, value)} onSend={send}
          placeholder={t('settings.connectReader.write')} sendDisabled={disabled} busy={pending} readOnly={uncertain}
          stopAction={uncertain ? undefined : stopAction} submitOnEnter={!uncertain}
          submitLabel={uncertain ? t('common.retry') : undefined} />
      </div>
    </ChatFooter>
  </>;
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
