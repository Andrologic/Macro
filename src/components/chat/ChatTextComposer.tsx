import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChatComposerFrame, ChatSendButton } from './ChatLayout';
import { ComposerTextarea } from './composer/ComposerTextarea';
import { isPrimaryComposerSubmitKey } from './composer/composerSubmitKey';

export function ChatTextComposer({ value, onChange, onSend, disabled, sendDisabled, busy, allowEmpty, placeholder, submitLabel, children }: {
  value: string; onChange: (value: string) => void; onSend: () => void;
  disabled?: boolean; sendDisabled?: boolean; busy?: boolean; allowEmpty?: boolean; placeholder?: string; submitLabel?: string; children?: ReactNode;
}) {
  const { t } = useTranslation();
  const canSend = !disabled && !sendDisabled && !busy && (allowEmpty || !!value.trim());
  return <form className="space-y-2" onSubmit={event => { event.preventDefault(); if (canSend) onSend(); }}>
    {children && <div className="text-xs text-muted-foreground">{children}</div>}
    <ChatComposerFrame className="border-border bg-card/80" aria-busy={busy || undefined}>
      <ComposerTextarea aria-label={t('chat.messageComposer')} rows={1} placeholder={placeholder ?? t('chat.typeMessage')}
        className="flex-1 [field-sizing:content] placeholder:text-muted-foreground read-only:opacity-50"
        value={value} readOnly={disabled || busy} onChange={event => onChange(event.target.value)}
        onKeyDown={event => {
          if (event.key !== 'Enter' || !isPrimaryComposerSubmitKey(event)) return;
          event.preventDefault();
          if (canSend) onSend();
        }} />
      <ChatSendButton type="submit" label={submitLabel} aria-label={submitLabel ?? t('chat.send')}
        title={submitLabel ?? t('chat.send')} disabled={!canSend} />
    </ChatComposerFrame>
  </form>;
}
