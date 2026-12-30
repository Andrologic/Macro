import { useConnectedWorkspace } from '../connect/ConnectedWorkspace';
import { useState, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { cn } from '../../utils/cn';
import { Icon, type IconName } from '../ui/Icon';
import { SidebarMenu, sidebarMenuPosition, type SidebarMenuPosition } from '../ui/SidebarMenu';
import { operateRowActionClass, operateRowFocusClass, UnreadDot } from './OperateColumnParts';
import { operateToneClass, type OperatePresentation, type OperateTone } from './operateColumnModel';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';

export interface OperateRowQuickAction { icon: IconName; label: string; onClick: (event: MouseEvent<HTMLButtonElement>) => void }

type OperateCardStatus = OperatePresentation & { spin?: boolean };

// Concentric corners: rounded-lg (12px) minus the 1px border and 6px padding.
export const operateBadgeClass = 'mr-2 grid size-9 shrink-0 place-items-center rounded-[5px]';

function requestBadgeClass(icon: IconName) {
  return icon === 'shield' ? 'bg-amber-500/10 text-amber-500' : 'bg-blue-500/10 text-blue-500';
}

export function OperateCardLines({ context, title, titleTip, unread, markers, time, meta, end, actionsOpen }: {
  context: ReactNode;
  title: string;
  titleTip?: string;
  unread?: boolean;
  markers?: ReactNode;
  time?: ReactNode;
  meta?: ReactNode;
  end?: ReactNode;
  actionsOpen?: boolean;
}) {
  return <>
    <span className="flex min-h-4 items-center gap-1.5 text-[11px] leading-4 text-muted-foreground group-aria-[current=page]/task:font-medium group-aria-[current=page]/task:text-foreground">
      <span className="min-w-0 flex-1 truncate">{context}</span>
      {markers}
      {time && <span className={cn('max-w-[50%] shrink-0 truncate text-[10px] tabular-nums group-hover/row:hidden group-focus-within/row:hidden', actionsOpen && 'hidden')}>{time}</span>}
    </span>
    <span className="flex min-h-[18px] items-center gap-1.5">
      <span data-operate-title title={titleTip ?? title} className="min-w-0 flex-1 truncate text-[13px] font-semibold leading-[18px] text-foreground">{title}</span>
      {unread && <UnreadDot />}
    </span>
    {(meta || end) && <span className="flex min-h-4 items-center gap-2 text-[11px] leading-4">
      <span className="min-w-0 flex-1 text-left">{meta}</span>
      {end}
    </span>}
  </>;
}

/** Shared task card frame with a separate actions slot. */
export function OperateTaskCard({ badge, children, selected, dimmed, openLabel, openTitle, openRef, onOpen,
  actions, actionsOpen, wideActions, onContextMenu, tourId, describedBy, pressed }: {
  badge: ReactNode;
  children: ReactNode;
  selected?: boolean;
  dimmed?: boolean;
  openLabel: string;
  openTitle?: string;
  openRef?: RefObject<HTMLButtonElement | null>;
  onOpen?: () => void;
  actions?: ReactNode;
  actionsOpen?: boolean;
  wideActions?: boolean;
  tourId?: string;
  describedBy?: string;
  pressed?: boolean;
  onContextMenu?: (event: MouseEvent<HTMLDivElement>) => void;
}) {
  return <div data-operate-row className={cn('readable-controls group/row relative min-w-0', dimmed && 'opacity-70')}
    onContextMenu={onContextMenu}>
    <button ref={openRef} type="button" role="button" tabIndex={0} data-operate-open-thread data-tour-id={tourId}
      aria-current={pressed === undefined && selected ? 'page' : undefined} aria-pressed={pressed}
      aria-label={openLabel} aria-describedby={describedBy} title={openTitle ?? openLabel} onClick={onOpen} disabled={!onOpen}
      className={cn('group/task relative min-w-0 w-full rounded-lg border py-1.5 pl-1.5 pr-2.5 text-left text-muted-foreground transition-colors',
      operateRowFocusClass,
      actions && (wideActions ? 'group-hover/row:pr-16 group-focus-within/row:pr-16 [@media(hover:none)]:pr-16'
        : 'group-hover/row:pr-10 group-focus-within/row:pr-10 [@media(hover:none)]:pr-10'),
      actionsOpen && (wideActions ? 'pr-16' : 'pr-10'),
      selected ? 'border-primary/30 bg-primary/10 text-foreground' : 'border-border/80 bg-muted/25 hover:border-ring/40 hover:bg-primary/5')}>
      <span className="relative flex min-w-0 items-center">
        {badge}
        <span className="flex min-w-0 flex-1 flex-col">{children}</span>
      </span>
    </button>
    {actions}
  </div>;
}

export function OperateRow({ status, context, title, titleTip, markers, time, meta, end, selected, dimmed, openLabel, openTitle,
  openRef, onOpen, quickAction, menuLabel, renderMenu, unread }: {
  status: OperateCardStatus;
  context: ReactNode;
  title: string;
  titleTip?: string;
  markers?: ReactNode;
  time?: ReactNode;
  meta?: ReactNode;
  end?: ReactNode;
  selected?: boolean;
  dimmed?: boolean;
  unread?: boolean;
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
  const workspace = useConnectedWorkspace();
  const [menu, setMenu] = useState<SidebarMenuPosition | null>(null);
  const open = menu !== null;
  const actions = <div className={cn('absolute right-2 top-1/2 z-10 flex -translate-y-1/2 items-center gap-0.5 rounded-md',
    'bg-accent', open ? 'opacity-100' : cn('[@media(hover:hover)]:opacity-0', 'group-hover/row:opacity-100 group-focus-within/row:opacity-100'))}>
    {quickAction && <button type="button" onClick={quickAction.onClick} title={quickAction.label} aria-label={quickAction.label}
      className={operateRowActionClass}><Icon name={quickAction.icon} size={14} /></button>}
    <button type="button" aria-haspopup="menu" aria-expanded={open} title={t('agsdl.inbox.rowActions', { name: title })}
      aria-label={t('agsdl.inbox.rowActions', { name: title })} className={operateRowActionClass}
      onClick={event => {
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        setMenu(current => current ? null : { left: rect.right - 208, top: rect.bottom + 4 });
      }}>
      <Icon name="more-vertical" size={14} />
    </button>
  </div>;
  return <><OperateTaskCard selected={!workspace?.active && selected} dimmed={dimmed} openLabel={openLabel} openTitle={openTitle}
    openRef={openRef} onOpen={onOpen && (() => { workspace?.local(); onOpen(); })} actions={actions} actionsOpen={open} wideActions={!!quickAction}
    onContextMenu={event => { event.preventDefault(); event.stopPropagation(); setMenu(sidebarMenuPosition(event)); }}
    badge={<span data-operate-status aria-hidden="true" className={cn(operateBadgeClass,
      status.icon === 'shield' || status.icon === 'message-circle-question' ? requestBadgeClass(status.icon)
        : cn(operateToneClass[status.tone], status.tone === 'primary' ? 'bg-primary/10'
          : status.tone === 'destructive' ? 'bg-destructive/10' : 'bg-muted'))}>
      <Icon name={status.icon} size={16} className={cn(status.spin && 'motion-safe:animate-spin')} />
    </span>}>
    <OperateCardLines unread={unread} context={context} title={title} titleTip={titleTip}
      markers={markers} time={time} meta={meta} end={end} actionsOpen={open} />
  </OperateTaskCard>
    {menu && <SidebarMenu position={menu} onClose={() => setMenu(null)} aria-label={menuLabel} className="w-52">
      {renderMenu(() => setMenu(null), menu)}
    </SidebarMenu>}
  </>;
}

export const OperateMenuSeparator = () => <div role="separator" className="my-1 h-px bg-border" />;

/** Fact word at the end of a card, never colour alone. */
export function OperateChip({ label, tone, title }: { label: string; tone: OperateTone; title?: string }) {
  return <span title={title ?? label} className={cn('shrink-0 text-[10px]', operateToneClass[tone])}>{label}</span>;
}

/** The written status and its supporting details. */
export function OperateMeta({ word, tone = 'muted', parts = [] }: {
  word?: string; tone?: OperateTone; parts?: readonly ReactNode[];
}) {
  const shown = parts.filter(Boolean);
  return <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-muted-foreground">
    {word && <span className={cn('min-w-0 break-words font-medium', tone === 'destructive' ? 'text-foreground' : 'text-muted-foreground')}>{word}</span>}
    {shown.length > 0 && <span className="min-w-0 basis-12 grow truncate">
      {shown.map((part, index) => <span key={index}>{index > 0 ? ' · ' : null}{part}</span>)}
    </span>}
  </span>;
}

/** "système · exécution": two ends that each shrink on their own, so neither hides the other. */
export function OperateContext({ system, run }: { system: string; run?: string }) {
  return <span title={run ? `${system} · ${run}` : system} className="flex min-w-0 items-baseline gap-1">
    <span className="min-w-0 truncate">{system}</span>
    {run && <><span aria-hidden="true" className="shrink-0">·</span><span className="min-w-0 max-w-[50%] shrink-0 truncate">{run}</span></>}
  </span>;
}
