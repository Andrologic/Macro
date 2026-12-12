import { useId, type ReactNode } from 'react';
import type { HumanFormDraft030 } from '../../services/agsdl/humanRequests030';
import { ChatComposerFrame, ChatSendButton } from '../chat/ChatLayout';
import { ComposerTextarea } from '../chat/composer/ComposerTextarea';
import { Icon } from '../ui/Icon';
import { useAgsdlTranslation } from './useAgsdlTranslation';

type Choice = { value: string; label: string };

/** Only give the standard pair a localized presentation. Authored routes are opaque, including their case and order. */
export function decisionLabels(choices: readonly Choice[], approve: string, reject: string) {
  const matches = (label: string, action: string) => label === action || label === action.toLowerCase();
  const yes = choices.find(option => matches(option.label, approve));
  const no = choices.find(option => matches(option.label, reject));
  return choices.map(option => {
    if (choices.length === 2 && yes && no) {
      if (option === yes) return { ...option, label: approve, action: 'yes' as const };
      if (option === no) return { ...option, label: reject, action: 'no' as const };
    }
    return { ...option, action: undefined };
  });
}

export function ConversationDecision030({ choices, draft, onChange, onConfirm, editable, canSend, busy, children }: {
  choices: ReturnType<typeof decisionLabels>;
  draft: HumanFormDraft030;
  onChange: (draft: HumanFormDraft030) => void;
  onConfirm: () => void;
  editable: boolean;
  canSend: boolean;
  busy: boolean;
  children?: ReactNode;
}) {
  const { t } = useAgsdlTranslation();
  const name = useId();
  const selected = choices.find(option => option.value === draft.choice);
  return <form className="readable-controls min-w-0 space-y-2" aria-busy={busy || undefined}
    onSubmit={event => { event.preventDefault(); if (canSend && selected) onConfirm(); }}>
    {children}
    <ChatComposerFrame className="flex-col items-stretch border-border bg-card/80 focus-within:border-primary/60">
      <ComposerTextarea rows={1} readOnly={!editable} aria-label={t('agsdl.human030.comment')}
        placeholder={t('agsdl.human030.comment')} className="px-1 [field-sizing:content] placeholder:text-muted-foreground"
        value={draft.text} onChange={event => onChange({ ...draft, text: event.target.value })} />
      <div className="flex flex-wrap items-end gap-2">
        <fieldset className="flex max-h-36 min-w-0 flex-wrap gap-2 overflow-y-auto p-1 -m-1" disabled={!editable}>
          <legend className="sr-only">{t('agsdl.human030.choice')}</legend>
          {choices.map(option => <label key={option.value}
            className="flex min-h-9 min-w-0 cursor-pointer items-center gap-2 rounded-lg border border-border bg-background px-3 py-1.5 text-sm font-medium leading-5 transition-colors hover:bg-primary/5
              has-[:checked]:border-primary has-[:checked]:bg-primary/10 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring
              has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-background has-[:disabled]:cursor-default has-[:disabled]:opacity-60">
            <input type="radio" name={name} value={option.value} checked={selected === option} className="peer sr-only"
              onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }}
              onChange={() => onChange({ ...draft, choice: option.value })} />
            <Icon name={selected === option ? 'check-circle' : 'circle'} size={16}
              className="shrink-0 text-muted-foreground peer-checked:text-primary" />
            <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{option.label}</span>
          </label>)}
        </fieldset>
        {selected && <div className="ml-auto">
          <ChatSendButton type="submit" disabled={!canSend || busy}
            label={t(selected.action === 'yes' ? 'agsdl.human030.confirmApproval'
              : selected.action === 'no' ? 'agsdl.human030.confirmRefusal' : 'agsdl.human030.confirmChoice')} />
        </div>}
      </div>
    </ChatComposerFrame>
  </form>;
}
