import type { ReactNode } from 'react';
import { cn } from '../../utils/cn';
import { ChatMessageBubble, chatUserBubbleClass } from './ChatLayout';
import { MarkdownRenderer } from './MarkdownRenderer';

/** A plain turn in a conversation whose messages come from another transport. */
export function ChatTurn({ role, content, children }: {
  role: 'user' | 'assistant'; content: string; children?: ReactNode;
}) {
  const user = role === 'user';
  return <div data-chat-message-role={role} className="min-w-0">
    <div className={user ? 'ml-auto mr-0 max-w-lg' : 'mr-auto ml-0 max-w-none'}>
      <ChatMessageBubble className={cn('p-2 text-sm leading-relaxed text-foreground [overflow-wrap:anywhere]', user && chatUserBubbleClass)}>
        {user ? <p className="whitespace-pre-wrap">{content}</p> : <MarkdownRenderer content={content} />}
        {children}
      </ChatMessageBubble>
    </div>
  </div>;
}
