import { Fragment, type MouseEventHandler, type ReactNode } from 'react';
import { Monitor } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatDate } from '../../i18n/format';
import { matchesLocalSearchQuery } from '../../services/localModeSearch';
import type { TaskStatusIndicatorState } from '../../services/taskStatusPresentation';
import { cn } from '../../utils/cn';
import { TaskStatusIndicator } from '../tasks/TaskStatusIndicator';
import { Icon } from '../ui/Icon';
import { splitSearchHighlights } from './searchHighlights';

export function SearchHighlight({ text, query }: { text: string; query: string }) {
  if (!query.trim()) return text;
  return splitSearchHighlights(text, query).map((part, index) => part.matched
    ? <mark key={index} className="rounded-sm bg-primary/15 font-medium text-foreground">{part.text}</mark>
    : <Fragment key={index}>{part.text}</Fragment>);
}

interface ConversationRowProps {
  title: string;
  description?: string | null;
  updatedAt: string;
  pinned: boolean;
  unread?: boolean;
  selected: boolean;
  disabled?: boolean;
  status?: { state: TaskStatusIndicatorState | 'unknown'; label: string };
  query?: string;
  matches?: number;
  onActivate: MouseEventHandler<HTMLButtonElement>;
  onContextMenu?: MouseEventHandler<HTMLDivElement>;
  actions?: ReactNode;
}

/** Present the available metadata without giving a remote row a local conversation ID. */
export function ConversationRow({
  title, description, updatedAt, pinned, unread, selected, status, disabled,
  query = '', matches, onActivate, onContextMenu, actions, ...source
}: ConversationRowProps & ({ computer: string } | { messageCount: number })) {
  const { t } = useTranslation();
  const remote = 'computer' in source;
  const showDescription = !disabled && description && query.trim() && matchesLocalSearchQuery(query, [description]);
  const date = new Date(updatedAt);
  return <div className="group relative" onContextMenu={event => {
    event.preventDefault();
    event.stopPropagation();
    if (!disabled) onContextMenu?.(event);
  }}>
    <button type="button" data-conversation-row={remote ? 'remote' : 'local'}
      onClick={onActivate} disabled={disabled} aria-current={selected || undefined}
      title={!disabled && description ? `${title}\n${description}` : title}
      className={cn(
        'flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 text-left [@container(max-width:230px)]:gap-2 [@container(max-width:230px)]:px-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40 disabled:select-none',
        selected ? 'border-primary/30 bg-primary/10' : 'border-transparent enabled:group-hover:bg-accent',
      )}>
      <span className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg [@container(max-width:230px)]:size-7',
        selected ? 'bg-primary/20 text-primary' : 'bg-muted text-muted-foreground')}>
        {remote ? <Monitor size={14} aria-hidden /> : <Icon name="message-circle" size={14} />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span data-conversation-title className={cn('min-w-0 text-sm font-medium leading-5 text-foreground',
            query.trim() ? 'line-clamp-2 break-words' : 'truncate')}>
            <SearchHighlight text={title} query={query} />
          </span>
          {status && <span role="img" aria-label={status.label} title={status.label}
            className={cn('inline-flex shrink-0', status.state === 'failed' ? 'text-destructive' : 'text-amber-500')}>
            {status.state === 'unknown'
              ? <Icon name="message-circle-question" size={12} />
              : <TaskStatusIndicator state={status.state} size={12} />}
          </span>}
          {unread && <span className="size-2 shrink-0 rounded-full bg-primary" role="img" aria-label={t('settings.connectReader.unread')} />}
          {pinned && <Icon name="pin" size={10} className="shrink-0 text-primary" />}
        </span>
        {showDescription && <span className="mt-0.5 line-clamp-2 break-words text-xs text-muted-foreground">
          <SearchHighlight text={description} query={query} />
        </span>}
        <span className={cn('mt-1 flex items-center gap-2 text-xs text-muted-foreground', actions && 'pr-6')}>
          <time className="shrink-0 tabular-nums" dateTime={updatedAt} title={formatDate(date, { dateStyle: 'medium', timeStyle: 'short' })}>
            {formatDate(date, { day: 'numeric', month: 'short', year: date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' })}
          </time>
          {remote ? <span className="truncate" title={source.computer}>
            <SearchHighlight text={source.computer} query={query} />
          </span> : <span className="flex min-w-0 items-center gap-1 tabular-nums"
            aria-label={matches ? t('chat.matchingMessages', '{{count}} matching messages', { count: matches }) : undefined}>
            <Icon name={matches ? 'search' : 'message-square'} size={10} />
            <span className="truncate">{matches || source.messageCount}</span>
          </span>}
        </span>
      </span>
    </button>
    {actions}
  </div>;
}
