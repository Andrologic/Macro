import type { ReactNode } from 'react';
import { ChatPlainText, ChatTurn, useMessageCopyFeedback } from './ChatTurn';
import { MarkdownRenderer } from './MarkdownRenderer';

/** Workflow messages have no editable conversation record. */
export function ChatTextTurn({ role, content, children, preview, copyText = content }: {
  role: 'user' | 'assistant'; content: string; children?: ReactNode; preview?: boolean; copyText?: string;
}) {
  const { copiedMessageId, copy } = useMessageCopyFeedback();
  return <div data-chat-message-role={role} className="min-w-0">
    <ChatTurn role={role} copied={copiedMessageId === copyText} padding={preview ? 'p-2' : undefined}
      onCopy={!copyText || preview ? undefined : () => void copy(copyText, copyText)}>
      <div className="text-sm leading-relaxed text-foreground [overflow-wrap:anywhere]">
        {role === 'user' ? <ChatPlainText role={role}>{content}</ChatPlainText> : <MarkdownRenderer content={content} />}
        {children}
      </div>
    </ChatTurn>
  </div>;
}
