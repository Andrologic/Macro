import type { ComponentProps } from 'react';
import { cn } from '../../utils/cn';
import { Icon, type IconName } from '../ui/Icon';

export const chatUserBubbleClass = 'bg-muted/80 border border-border/50';
export const chatHeaderIconClass = 'h-8 w-8 rounded-xl bg-primary/10 border border-primary/20 flex items-center justify-center shrink-0';
export const chatTranscriptPaddingClass = 'px-4 xl:px-12 pt-8 pb-4';
export const chatTranscriptWidthClass = 'mx-auto max-w-4xl';
export const chatComposerWidthClass = 'mx-auto w-full max-w-3xl';
export function ChatSurface(props: ComponentProps<'main'>) {
  return <main {...props} className="flex h-full min-h-0 min-w-0 overflow-hidden bg-background" data-tour-id="chat-surface" />;
}

export function ChatConversationPanel(props: ComponentProps<'div'>) {
  return <div {...props} className="flex-1 flex min-h-0 min-w-0 flex-col overflow-hidden" data-chat-conversation-panel />;
}

export function ChatWorkflowBadge({ icon, label, onClick, pressed }: { icon: IconName; label: string; onClick: () => void; pressed?: boolean }) {
  return <button type="button" onClick={onClick} aria-pressed={pressed} aria-label={label} title={label}
    className={cn(chatHeaderIconClass, 'transition-colors hover:bg-primary/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50')}>
    <Icon name={icon} size={14} className="text-primary" />
  </button>;
}

export function ChatHeader({ className, ...props }: ComponentProps<'header'>) {
  return <header {...props} className={cn('flex items-center justify-between px-4 bg-card/30', className)}
    data-tour-id="mode-context-header" data-chat-conversation-header />;
}

export function ChatTranscript({ className, ...props }: ComponentProps<'div'>) {
  return <div {...props} className={cn('min-h-0 overflow-y-auto', className)} data-tour-id="chat-transcript" />;
}

/** Shared transcript column; callers may position virtualized rows inside it. */
export function ChatTranscriptContent({ className, ...props }: ComponentProps<'div'>) {
  return <div {...props} className={cn(chatTranscriptWidthClass, className)} />;
}

export function ChatFooter({ className, ...props }: ComponentProps<'footer'>) {
  return <footer {...props} className={cn('bg-card/30 py-3', className)} data-tour-id="chat-footer" />;
}

export function ChatComposerFrame({ className, ...props }: ComponentProps<'div'>) {
  return <div {...props} className={cn(
    'relative flex min-w-0 flex-1 items-center gap-2 rounded-xl border px-2 py-1.5 transition-[border-color,background-color,box-shadow] duration-200',
    className,
  )} data-tour-id="chat-composer" />;
}

export function ChatSendButton({ icon = 'arrow-up', disabled, label, ...props }: Omit<ComponentProps<'button'>, 'children' | 'className'> & {
  icon?: 'check' | 'arrow-up';
  label?: string;
}) {
  return <button type="button" {...props} disabled={disabled} data-tour-id="chat-send-button" className={cn(
    'rounded-lg px-3 h-9 flex items-center transition-colors',
    label && 'text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
    disabled ? 'bg-muted text-muted-foreground cursor-not-allowed' : 'bg-primary hover:bg-primary/90 text-primary-foreground',
  )}>{label ?? <Icon name={icon} size={14} />}</button>;
}

export function ChatMessageBubble({ className, ...props }: ComponentProps<'div'>) {
  return <div {...props} className={cn('relative rounded-lg group', className)} data-chat-message-bubble="true" />;
}
