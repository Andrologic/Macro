import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import type { ConsumerReader, ReaderReply } from '../../services/macroPilot/consumerReader';
import { remoteMessageLimit, type RemoteChatOutbox } from '../../services/macroPilot/remoteChat';
import { ChatComposerFrame, ChatFooter, ChatSendButton, chatComposerWidthClass } from '../chat/ChatLayout';

export function RemoteChatComposer({ reader, outbox, panelKey, reply }: {
  reader: ConsumerReader; outbox: RemoteChatOutbox; panelKey: string; reply: ReaderReply;
}) {
  const { t } = useTranslation();
  const input = useRef<HTMLTextAreaElement>(null);
  const { text, status } = useSyncExternalStore(outbox.subscribe, () => outbox.get(reply.ref));
  const pending = status === 'pending';
  const uncertain = status === 'uncertain';
  const length = Array.from(text).length;
  const tooLong = length > remoteMessageLimit;
  const disabled = pending || Boolean(reply.blocked) || !text.trim() || tooLong;
  const send = () => { if (!disabled) void reader.sendMessage(panelKey, reply); };
  useLayoutEffect(() => {
    const field = input.current;
    if (!field) return;
    field.style.height = 'auto';
    field.style.height = field.scrollHeight + 'px';
  }, [text]);
  const notice = tooLong ? t('settings.connectReader.limitMessage', { count: remoteMessageLimit })
    : status !== 'idle' ? t(`settings.connectReader.sendState.${status}`)
    : reply.blocked ? t(`settings.connectReader.attention.${reply.blocked}`) : null;
  const label = uncertain ? t('common.retry') : t('chat.send');
  return <ChatFooter className="shrink-0 px-3">
    <div className={chatComposerWidthClass}>
      {notice && <p role="status" className="mb-2 px-1 text-xs text-muted-foreground">{notice}</p>}
      <ChatComposerFrame className="border-border bg-card/80 focus-within:border-primary/50">
        <textarea ref={input} rows={1} value={text} readOnly={pending || uncertain}
          placeholder={t('settings.connectReader.write')} aria-label={t('settings.connectReader.write')}
          className="max-h-40 min-h-9 min-w-0 flex-1 resize-none bg-transparent px-2 py-2 text-sm leading-5 outline-none placeholder:text-muted-foreground"
          onChange={event => outbox.edit(reply.ref, event.currentTarget.value)}
          onKeyDown={event => {
            if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            if (!event.repeat && !uncertain) send();
          }} />
        <ChatSendButton aria-label={label} title={label} disabled={disabled} onClick={send}
          label={uncertain ? label : undefined} />
      </ChatComposerFrame>
    </div>
  </ChatFooter>;
}
