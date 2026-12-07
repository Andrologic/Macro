import type { ReactNode } from 'react';
import { cn } from '../../utils/cn';
import { MarkdownRenderer } from './MarkdownRenderer';

export const chatUserBubbleClass = 'bg-muted/80 border border-border/50';

/** A plain turn in a conversation whose messages come from another transport. */
export function ChatTurn({ role, content, children }: {
  role: 'user' | 'assistant'; content: string; children?: ReactNode;
}) {
  const user = role === 'user';
  return <div data-chat-message-role={role} className={cn(
    'min-w-0 text-sm leading-relaxed text-foreground [overflow-wrap:anywhere]',
    user ? `ml-auto w-fit max-w-lg rounded-lg px-3 py-2 ${chatUserBubbleClass}` : 'py-1',
  )}>
    {user ? <p className="whitespace-pre-wrap">{content}</p> : <MarkdownRenderer content={content} />}
    {children}
  </div>;
}
