import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../ui/Icon';
import { isPrimaryComposerSubmitKey } from './composer/composerSubmitKey';

export function ChatTextComposer({ value, onChange, onSend, disabled, sendDisabled, busy, children }: {
  value: string; onChange: (value: string) => void; onSend: () => void;
  disabled?: boolean; sendDisabled?: boolean; busy?: boolean; children?: ReactNode;
}) {
  const { t } = useTranslation();
  const canSend = !disabled && !sendDisabled && !busy && !!value.trim();
  return <form data-tour-id="chat-composer" className="rounded-xl border border-border bg-card p-2 focus-within:border-ring/60"
    onSubmit={event => { event.preventDefault(); if (canSend) onSend(); }}>
    <textarea aria-label={t('chat.messageComposer')} rows={2} placeholder={t('chat.messageComposer')}
      className="block min-h-12 w-full resize-y bg-transparent px-2 py-1 text-sm text-foreground outline-none placeholder:text-muted-foreground"
      value={value} readOnly={disabled || busy} onChange={event => onChange(event.target.value)}
      onKeyDown={event => {
        if (event.key !== 'Enter' || !isPrimaryComposerSubmitKey(event)) return;
        event.preventDefault();
        if (canSend) onSend();
      }} />
    <div className="flex items-center justify-between gap-2">
      <div className="min-w-0 text-xs text-muted-foreground">{children}</div>
      <button type="submit" aria-label={t('chat.send')} title={t('chat.send')} disabled={!canSend}
        className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 disabled:bg-muted disabled:text-muted-foreground">
        <Icon name={busy ? 'loader' : 'arrow-up'} size={15} className={busy ? 'motion-safe:animate-spin' : undefined} />
      </button>
    </div>
  </form>;
}
