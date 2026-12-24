import { useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useConversationPermission } from '../../hooks/useConversationPermission';
import { getToolRiskLevelPresentation } from '../../services/toolApprovalPresentation';
import { TOOL_RISK_LEVELS } from '../../services/toolSecurityPolicy';
import type { ToolRiskLevel } from '../../types';
import { cn } from '../../utils/cn';
import { useDropdownListNavigation } from '../ai/useDropdownListNavigation';
import { ConfirmPromptModal } from '../ui/ConfirmPromptModal';
import { Icon } from '../ui/Icon';

const choices = [null, ...TOOL_RISK_LEVELS] as const;

export function ConversationPermissionDropdown({ conversationId, disabled, onChange }: {
  conversationId: string | null;
  disabled: boolean;
  onChange: (choice: ToolRiskLevel | null) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const { level, defaultLevel, selected, failed, retry } = useConversationPermission(conversationId);
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<'yolo' | null>();
  if (disabled && (open || confirm !== undefined)) {
    setOpen(false);
    setConfirm(undefined);
  }
  const expanded = open && !disabled && selected !== undefined;
  const {
    activeIndex, close, handleListKeyDown, handleTriggerKeyDown, open: openMenu,
    optionRefs, select, setActiveIndex, triggerRef,
  } = useDropdownListNavigation({
    isOpen: expanded, setIsOpen: setOpen, itemCount: choices.length,
    selectedIndex: choices.indexOf(selected ?? null),
    onSelect: index => {
      const next = choices[index];
      if (!expanded || next === selected) return;
      if ((next === 'yolo' || (next === null && defaultLevel === 'yolo')) && level !== 'yolo') {
        setConfirm(next);
      } else onChange(next);
    },
  });
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const popup = panel.current;
    const trigger = triggerRef.current;
    const row = trigger?.parentElement?.parentElement;
    if (!expanded || !popup || !trigger || !row) return;
    // The composer can be much narrower than the window in Architect.
    const place = () => {
      const room = row.getBoundingClientRect().right - trigger.getBoundingClientRect().left;
      popup.style.maxWidth = `${row.clientWidth}px`;
      popup.style.left = `${Math.min(0, room - popup.offsetWidth)}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(row);
    observer.observe(trigger);
    return () => observer.disconnect();
  }, [expanded, triggerRef]);

  const title = t('tools.security.conversation');
  const label = (value: ToolRiskLevel) => t(`tools.security.${value}`);
  const icon = (value: ToolRiskLevel) => getToolRiskLevelPresentation(value, (key, fallback) => t(key, fallback)).riskIcon;
  const current = failed ? t('common.retry') : selected === undefined ? '…' : label(level);

  return (
    <div className="relative" data-tour-id="conversation-permissions"
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) close(); }}>
      <button type="button" ref={triggerRef} aria-haspopup="listbox" aria-expanded={expanded}
        aria-controls={expanded ? id : undefined} aria-label={`${title} · ${current}`} title={title}
        disabled={disabled || (selected === undefined && !failed)}
        onClick={() => failed ? retry() : expanded ? close() : openMenu()}
        onKeyDown={failed ? undefined : handleTriggerKeyDown}
        className={cn('flex items-center gap-2 rounded-lg border border-border bg-muted/80 px-3 py-1.5 text-xs hover:border-primary/50 disabled:opacity-60',
          level === 'yolo' && 'text-red-600 dark:text-red-300')}>
        <Icon name={selected === undefined ? 'shield' : icon(level)} size={13} />
        {current}
        <Icon name="chevron-down" size={10} className="text-muted-foreground" />
      </button>
      {expanded && (
        <div ref={panel} className="absolute bottom-full z-50 mb-1 w-72 overflow-y-auto rounded-lg border border-border bg-card p-1 shadow-xl max-h-[60vh]">
          <div className="px-2 py-1.5 text-xs font-medium text-muted-foreground">{title}</div>
          <div role="listbox" id={id} aria-label={title} onKeyDown={handleListKeyDown}>
            {choices.map((choice, index) => (
              <button key={choice ?? 'default'} type="button" role="option" aria-selected={selected === choice}
                ref={element => { optionRefs.current[index] = element; }}
                tabIndex={activeIndex === index ? 0 : -1}
                onFocus={() => setActiveIndex(index)} onMouseDown={event => event.preventDefault()}
                onClick={() => select(index)}
                className="flex w-full items-start gap-2 rounded-md p-2 text-left text-xs hover:bg-accent focus:bg-accent focus:outline-none">
                <Icon name={choice ? icon(choice) : 'settings'} size={14}
                  className={cn('mt-0.5 shrink-0', choice === 'yolo' && 'text-red-500')} />
                <span className="flex-1">
                  <span className="font-medium">{choice ? label(choice) : t('tools.security.useDefault', { level: label(defaultLevel) })}</span>
                  {choice && <span className="mt-0.5 block text-muted-foreground">{t(`tools.security.${choice}Hint`)}</span>}
                </span>
                {selected === choice && <Icon name="check" size={14} className="shrink-0 text-primary" />}
              </button>
            ))}
          </div>
          <p className="border-t border-border px-2 py-2 text-xs text-muted-foreground">{t('tools.security.conversationHint')}</p>
        </div>
      )}
      <ConfirmPromptModal isOpen={confirm !== undefined && !disabled} title={t('tools.security.yoloConfirmTitle')}
        description={t('tools.security.confirmConversation')} confirmVariant="error"
        confirmLabel={t('tools.security.yoloConfirmCta')} cancelLabel={t('common.cancel')}
        returnFocusRef={triggerRef} onCancel={() => setConfirm(undefined)}
        onConfirm={() => { if (confirm !== undefined && !disabled) onChange(confirm); setConfirm(undefined); }} />
    </div>
  );
}
