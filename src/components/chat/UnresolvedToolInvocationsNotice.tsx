import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isTauriAvailable, listUnresolvedToolInvocations } from '../../services/tauriIpc';
import { TOOL_INVOCATIONS_CHANGED_EVENT } from '../../services/ipc/toolInvocations';
import type { ConversationExecutionPhase } from '../../types';
import type { ToolInvocation } from '../../types/generated/ipc';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { ChatComposerNotice } from './ChatComposerNotices';

interface Props {
  conversationId: string | null;
  phase: ConversationExecutionPhase;
  activeTurnId: string | null;
}

const isActiveTurn = (phase: ConversationExecutionPhase): boolean =>
  phase === 'preparing' || phase === 'streaming' || phase === 'overflow_recovery' || phase === 'persisting';

const isVisible = (
  item: ToolInvocation,
  phase: ConversationExecutionPhase,
  activeTurnId: string | null,
): boolean => item.effect_class !== 'read_only' && (item.status === 'unknown' ||
  (item.status === 'pending' && (!isActiveTurn(phase) || item.turn_id !== activeTurnId)));

const invocationReference = (item: ToolInvocation): string => {
  let hash = 0xcbf29ce484222325n;
  for (const character of `${item.turn_id}\0${item.message_id}\0${item.call_id}`) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(character.codePointAt(0) ?? 0)) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
};

const isUnresolvedInvocation = (value: unknown, conversationId: string): value is ToolInvocation => {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<ToolInvocation>;
  return item.conversation_id === conversationId &&
    typeof item.turn_id === 'string' &&
    typeof item.message_id === 'string' &&
    typeof item.call_id === 'string' &&
    typeof item.tool_name === 'string' &&
    (item.status === 'pending' || item.status === 'unknown');
};

export function UnresolvedToolInvocationsNotice({ conversationId, phase, activeTurnId }: Props) {
  const { t } = useTranslation();
  const canReadJournal = isTauriAvailable();
  const detailsId = useId();
  const [expanded, setExpanded] = useState(false);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{
    conversationId: string;
    items: ToolInvocation[] | null;
  } | null>(null);

  useEffect(() => {
    if (!conversationId) return;
    const onChange = (event: Event) => {
      if ((event as CustomEvent<{ conversationId: string }>).detail?.conversationId === conversationId) {
        setRevision((current) => current + 1);
      }
    };
    window.addEventListener(TOOL_INVOCATIONS_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(TOOL_INVOCATIONS_CHANGED_EVENT, onChange);
  }, [conversationId]);

  useEffect(() => {
    setResult(null);
    setExpanded(false);
  }, [conversationId]);

  useEffect(() => {
    let current = true;
    if (!conversationId) return () => { current = false; };

    if (!canReadJournal) {
      return () => { current = false; };
    }

    void listUnresolvedToolInvocations(conversationId)
      .then((items) => {
        if (current) setResult({
          conversationId,
          items: Array.isArray(items) && items.every((item) => isUnresolvedInvocation(item, conversationId))
            ? items : null,
        });
      })
      .catch(() => {
        if (current) setResult({ conversationId, items: null });
      });
    return () => { current = false; };
  }, [conversationId, phase, activeTurnId, revision, canReadJournal]);

  if (!conversationId || !canReadJournal) return null;
  const items = result?.conversationId === conversationId && Array.isArray(result.items)
    ? result.items.filter((item) => isVisible(item, phase, activeTurnId))
    : [];
  if (result?.conversationId === conversationId && result.items === null) {
    return (
      <ChatComposerNotice role="alert" icon="triangle-alert" tone="warning" testId="unresolved-tool-invocations-error">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p>{t('chat.toolJournalUnavailable', 'Unable to check the local tool journal. Inspect recent tool effects before sending another request.')}</p>
          <Button type="button" size="sm" variant="ghost" onClick={() => setRevision((current) => current + 1)}>
            {t('chat.toolJournalRetryRead', 'Retry journal read')}
          </Button>
        </div>
      </ChatComposerNotice>
    );
  }
  if (items.length === 0) return null;

  return (
    <ChatComposerNotice role="alert" icon="triangle-alert" tone="warning" testId="unresolved-tool-invocations">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <p className="font-medium">{t('chat.toolJournalWarning', 'Check recent tool actions')}</p>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="-my-1 h-6 px-2 text-xs"
          rightIcon={<Icon name="chevron-down" size={12} className={expanded ? 'rotate-180' : undefined} />}
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? t('errors.hideDetails', 'Hide details') : t('errors.showDetails', 'Show details')}
        </Button>
      </div>
      <div id={detailsId} hidden={!expanded} className="mt-2 border-t border-amber-500/20 pt-2">
        <p className="text-muted-foreground">
          {t('chat.toolJournalInspectFirst', 'Check what changed before sending another request or running the tool again.')}
        </p>
        <ul className="mt-1 space-y-0.5">
          {items.map((item) => (
            <li key={`${item.turn_id}:${item.message_id}:${item.call_id}`} className="break-words">
              <span className="font-medium">{item.tool_name}</span>
              {' · '}
              {item.status === 'unknown'
                ? t('chat.toolOutcomeUnknown', 'outcome unknown')
                : t('chat.toolJournalPending', 'pending after turn ended')}
              {' '}
              <span className="font-mono text-muted-foreground">#{invocationReference(item)}</span>
            </li>
          ))}
        </ul>
      </div>
    </ChatComposerNotice>
  );
}
