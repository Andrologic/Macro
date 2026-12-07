import { useState, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { cn } from '../../utils/cn';
import { Icon, type IconName } from '../ui/Icon';
import { SidebarMenu, sidebarMenuPosition, type SidebarMenuPosition } from '../ui/SidebarMenu';
import { operateRowActionClass, operateRowFocusClass, UnreadDot } from './OperateColumnParts';
import { operateToneClass, type OperatePresentation, type OperateTone } from './operateColumnModel';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';

export interface OperateRowQuickAction { icon: IconName; label: string; onClick: (event: MouseEvent<HTMLButtonElement>) => void }

type OperateCardStatus = OperatePresentation & { spin?: boolean };

/**
 * The badge sits beside the context and title. Rows with extra details, such
 * as snoozed threads and runs with pending requests, can add a metadata line.
 */
export function OperateCardLines({ status, context, title, titleTip, subtitle, unread, markers, time, timeHidden, meta, end, prominent }: {
  status: OperateCardStatus;
  context?: ReactNode;
  title: string;
  titleTip?: string;
  subtitle?: string;
  unread?: boolean;
  markers?: ReactNode;
  time?: ReactNode;
  /** The row actions take the place of the age while hovered, focused or open. */
  timeHidden?: string;
  meta?: ReactNode;
  end?: ReactNode;
  prominent?: boolean;
}) {
  const titleText = <span data-operate-title title={titleTip ?? title}
    className={cn('min-w-0 text-foreground',
      prominent ? 'line-clamp-2 break-words text-[13px] font-semibold leading-[18px]'
        : cn('block truncate text-xs leading-[18px]', unread ? 'font-semibold' : 'font-medium'))}>{title}</span>;
  const age = time && <span className={cn('max-w-[55%] shrink-0 truncate text-[10px] tabular-nums', timeHidden)}>{time}</span>;
  return <>
    <span className="flex min-w-0 items-center gap-2">
      <span data-operate-status aria-hidden="true" className={cn(
        'grid shrink-0 place-items-center rounded-lg',
        prominent ? 'size-9' : 'size-6',
        statusBackground[status.tone], operateToneClass[status.tone],
      )}>
        <Icon name={status.icon} size={prominent ? 16 : 14} className={cn(status.spin && 'motion-safe:animate-spin')} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-h-4 items-center gap-1.5 text-[11px] leading-4 text-muted-foreground">
          <span className="min-w-0 flex-1">{context ?? titleText}</span>
          {!context && unread && <UnreadDot />}
          {markers}
          {age}
        </span>
        {context && <span className="flex min-h-[18px] items-center gap-1.5">
          <span className="min-w-0 flex-1">{titleText}</span>
          {unread && <UnreadDot />}
        </span>}
        {subtitle && <span className="truncate text-[11px] leading-4 text-muted-foreground" title={subtitle}>{subtitle}</span>}
      </span>
    </span>
    {(meta || end) && <span className="flex min-h-4 items-center gap-2 text-[11px] leading-4">
      <span className="min-w-0 flex-1 text-left">{meta}</span>
      {end}
    </span>}
  </>;
}

/**
 * The whole card opens its main target. The row-wide button is stretched behind the content
 * instead of wrapping it, because buttons cannot nest; everything else on the
 * card is text, and the secondary targets live in its actions menu.
 */
export function OperateRow({ status, context, title, titleTip, subtitle, markers, time, meta, end, selected, dimmed, openLabel, openTitle,
  openRef, onOpen, quickAction, menuLabel, renderMenu, prominent = false }: {
  status: OperateCardStatus;
  context?: ReactNode;
  title: string;
  titleTip?: string;
  subtitle?: string;
  markers?: ReactNode;
  time?: ReactNode;
  meta?: ReactNode;
  end?: ReactNode;
  selected?: boolean;
  dimmed?: boolean;
  prominent?: boolean;
  openLabel: string;
  openTitle?: string;
  openRef?: RefObject<HTMLButtonElement | null>;
  onOpen?: () => void;
  quickAction?: OperateRowQuickAction;
  menuLabel: string;
  /** Content of the row menu; `close` dismisses it and `position` anchors follow-up menus. */
  renderMenu: (close: () => void, position: SidebarMenuPosition) => ReactNode;
}) {
  const { t } = useAgsdlTranslation();
  const [menu, setMenu] = useState<SidebarMenuPosition | null>(null);
  const open = menu !== null;
  const reveal = 'opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100';
  return <div data-operate-row
    className={cn('group/row relative min-w-0 rounded-lg text-muted-foreground transition-colors',
      prominent ? 'border py-2 pl-1.5 pr-2.5' : 'px-2 py-1.5',
      selected ? 'border-primary/30 bg-primary/10 text-foreground'
        : prominent ? 'border-border/80 bg-muted/25 hover:border-ring/40 hover:bg-accent/60'
        : 'hover:bg-accent/60 hover:text-foreground',
      dimmed && 'opacity-70')}
    onContextMenu={event => { event.preventDefault(); event.stopPropagation(); setMenu(sidebarMenuPosition(event)); }}>
    <button ref={openRef} type="button" data-operate-open-thread aria-current={selected ? 'page' : undefined}
      aria-label={openLabel} title={openTitle ?? openLabel} onClick={onOpen} disabled={!onOpen}
      className={cn('absolute inset-0 rounded-lg', operateRowFocusClass)}>
      <span className="sr-only">{title}</span>
    </button>
    <div className="pointer-events-none relative flex min-w-0 flex-col">
      <OperateCardLines status={status} context={context} title={title} titleTip={titleTip} subtitle={subtitle}
        markers={markers} time={time} meta={meta} end={end} prominent={prominent}
        timeHidden={cn('group-hover/row:opacity-0 group-focus-within/row:opacity-0', open && 'opacity-0')} />
    </div>
    <div className={cn('absolute right-1 top-1 z-10 flex items-center gap-0.5 rounded bg-accent', open ? 'opacity-100' : reveal)}>
      {quickAction && <button type="button" onClick={quickAction.onClick} title={quickAction.label} aria-label={quickAction.label}
        className={operateRowActionClass}><Icon name={quickAction.icon} size={11} /></button>}
      <button type="button" aria-haspopup="menu" aria-expanded={open} title={t('agsdl.inbox.rowActions', { name: title })}
        aria-label={t('agsdl.inbox.rowActions', { name: title })} className={operateRowActionClass}
        onClick={event => {
          event.stopPropagation();
          const rect = event.currentTarget.getBoundingClientRect();
          setMenu(current => current ? null : { left: rect.right - 208, top: rect.bottom + 4 });
        }}>
        <Icon name="more-horizontal" size={12} />
      </button>
    </div>
    {menu && <SidebarMenu position={menu} onClose={() => setMenu(null)} aria-label={menuLabel} className="w-52">
      {renderMenu(() => setMenu(null), menu)}
    </SidebarMenu>}
  </div>;
}

export const OperateMenuSeparator = () => <div role="separator" className="my-1 h-px bg-border" />;

/** Fact word at the end of a card, never colour alone. */
export function OperateChip({ label, tone, title }: { label: string; tone: OperateTone; title?: string }) {
  return <span title={title ?? label} className={cn('shrink-0 text-[10px]', operateToneClass[tone])}>{label}</span>;
}

const statusBackground: Record<OperateTone, string> = {
  amber: 'bg-amber-500/10',
  blue: 'bg-blue-500/10',
  orange: 'bg-orange-500/10',
  red: 'bg-red-500/10',
  emerald: 'bg-emerald-500/10',
  primary: 'bg-primary/10',
  muted: 'bg-muted',
};

/** The written status and its supporting details. */
export function OperateMeta({ word, tone = 'muted', parts = [] }: {
  word?: string; tone?: OperateTone; parts?: readonly ReactNode[];
}) {
  const shown = parts.filter(Boolean);
  return <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-muted-foreground">
    {word && <span className={cn('min-w-0 break-words font-medium', operateToneClass[tone])}>{word}</span>}
    {shown.length > 0 && <span className="min-w-0 basis-12 grow truncate">
      {shown.map((part, index) => <span key={index}>{index > 0 ? ' · ' : null}{part}</span>)}
    </span>}
  </span>;
}

/** "système · exécution": two ends that each shrink on their own, so neither hides the other. */
export function OperateContext({ system, run }: { system: string; run?: string }) {
  return <span title={run ? `${system} · ${run}` : system} className="flex min-w-0 items-baseline gap-1">
    <span className={cn('min-w-0 truncate', run && 'max-w-[45%]')}>{system}</span>
    {run && <><span aria-hidden="true" className="shrink-0">·</span><span className="min-w-0 flex-1 truncate">{run}</span></>}
  </span>;
}
