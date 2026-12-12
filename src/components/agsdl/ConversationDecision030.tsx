import { useId, useState, type ReactNode } from 'react';
import type { HumanFormDraft030 } from '../../services/agsdl/humanRequests030';
import { ChatComposerFrame } from '../chat/ChatLayout';
import { ComposerTextarea } from '../chat/composer/ComposerTextarea';
import { isPrimaryComposerSubmitKey } from '../chat/composer/composerSubmitKey';
import { Button } from '../ui/Button';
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
  const [commenting, setCommenting] = useState(false);
  const showComment = commenting || draft.text !== '';
  const selected = choices.find(option => option.value === draft.choice);
  return <form className="mt-4 min-w-0 space-y-3" aria-busy={busy || undefined}
    onSubmit={event => { event.preventDefault(); if (canSend && selected) onConfirm(); }}>
    {showComment && <div className="space-y-1.5">
      <label htmlFor={name} className="block text-xs font-medium text-muted-foreground">{t('agsdl.human030.comment')}</label>
      <ChatComposerFrame className="border-border bg-background px-3 focus-within:border-primary">
        <ComposerTextarea id={name} rows={1} readOnly={!editable} autoFocus={commenting}
          className="[field-sizing:content] placeholder:text-muted-foreground" value={draft.text}
          onChange={event => onChange({ ...draft, text: event.target.value })}
          onKeyDown={event => {
            if (event.key === 'Enter' && isPrimaryComposerSubmitKey(event) && canSend && selected) {
              event.preventDefault();
              onConfirm();
            }
          }} />
      </ChatComposerFrame>
    </div>}
    <div className="flex flex-wrap items-center gap-2">
      <fieldset className="flex min-w-0 flex-wrap gap-2" disabled={!editable}>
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
      {!showComment && <Button type="button" size="sm" variant="ghost" leftIcon={<Icon name="message-square" size={14} />}
        disabled={!editable} onClick={() => setCommenting(true)} className="h-9 px-2 text-xs hover:bg-primary/5 focus-visible:ring-2 focus-visible:ring-ring">
        {t('agsdl.human030.addComment')}
      </Button>}
      {selected && <Button type="submit" size="sm" disabled={!canSend} isLoading={busy}
        className="ml-auto min-h-9 max-w-full text-[13px] hover:bg-primary hover:ring-2 hover:ring-primary/25 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background">
        {t(selected.action === 'yes' ? 'agsdl.human030.confirmApproval'
          : selected.action === 'no' ? 'agsdl.human030.confirmRefusal' : 'agsdl.human030.confirmChoice')}
      </Button>}
    </div>
    {children}
  </form>;
}
