import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChatComposerFrame, ChatSendButton, ChatStopButton } from './ChatLayout';
import { ComposerTextarea } from './composer/ComposerTextarea';
import { isPrimaryComposerSubmitKey } from './composer/composerSubmitKey';

interface ChatTextComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  disabled?: boolean;
  sendDisabled?: boolean;
  readOnly?: boolean;
  busy?: boolean;
  allowEmpty?: boolean;
  autoFocus?: boolean;
  placeholder?: string;
  submitLabel?: string;
  /** A retry with an unknown delivery outcome needs an explicit button press. */
  submitOnEnter?: boolean;
  stopAction?: { stop(): void; stopping: boolean };
  children?: ReactNode;
}

export function ChatTextComposer({
  value, onChange, onSend, disabled, sendDisabled, readOnly, busy, allowEmpty, autoFocus,
  placeholder, submitLabel, submitOnEnter = true, stopAction, children,
}: ChatTextComposerProps) {
  const { t } = useTranslation();
  const canSend = !disabled && !sendDisabled && !busy && !stopAction && (allowEmpty || !!value.trim());
  return <form className="space-y-2" onSubmit={event => { event.preventDefault(); if (canSend) onSend(); }}>
    {children && <div className="text-xs text-muted-foreground">{children}</div>}
    <ChatComposerFrame className="border-border bg-card/80 focus-within:border-primary/50" aria-busy={busy || undefined}>
      <ComposerTextarea aria-label={t('chat.messageComposer')} rows={1} placeholder={placeholder ?? t('chat.typeMessage')}
        className="min-w-0 flex-1 [field-sizing:content] placeholder:text-muted-foreground read-only:opacity-50"
        value={value} readOnly={disabled || busy || readOnly} autoFocus={autoFocus}
        onChange={event => onChange(event.target.value)}
        onKeyDown={event => {
          if (event.key !== 'Enter' || !isPrimaryComposerSubmitKey(event)) return;
          event.preventDefault();
          if (!event.repeat && submitOnEnter && canSend) onSend();
        }} />
      {stopAction ? <ChatStopButton onClick={stopAction.stop} pending={stopAction.stopping} /> :
        <ChatSendButton type="submit" label={submitLabel} aria-label={submitLabel ?? t('chat.send')}
          title={submitLabel ?? t('chat.send')} disabled={!canSend} />}
    </ChatComposerFrame>
  </form>;
}
