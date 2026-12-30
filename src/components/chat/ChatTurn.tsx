import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../utils/cn';
import { Icon } from '../ui/Icon';
import { ChatMessageBubble, chatUserBubbleClass } from './ChatLayout';

export function useMessageCopyFeedback() {
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);
  const timeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timeout.current !== null) clearTimeout(timeout.current);
  }, []);
  const copy = async (content: string, id: string) => {
    await navigator.clipboard.writeText(content);
    if (timeout.current !== null) clearTimeout(timeout.current);
    setCopiedMessageId(id);
    timeout.current = setTimeout(() => {
      timeout.current = null;
      setCopiedMessageId(null);
    }, 2000);
  };
  return { copiedMessageId, copy };
}

interface ChatTurnProps {
  role: 'user' | 'assistant';
  children: ReactNode;
  onCopy?: () => void;
  copied?: boolean;
  actions?: ReactNode;
  centered?: boolean;
  transparent?: boolean;
  padding?: string;
}

/** Literal transcript content cannot activate links, references or tool markup. */
export function ChatPlainText({ role, children }: { role: ChatTurnProps['role']; children: string }) {
  return <p className={cn('whitespace-pre-wrap text-sm text-foreground [overflow-wrap:anywhere]',
    role === 'user' ? 'leading-[1.35]' : 'leading-relaxed')}>{children}</p>;
}

/** All chat modes share placement, bubble, spacing and the message action bar. */
export function ChatTurn({ role, children, onCopy, copied, actions, centered, transparent, padding }: ChatTurnProps) {
  const { t } = useTranslation();
  const user = role === 'user';
  return <div className={cn('relative transition-all duration-200',
    centered ? 'mx-auto max-w-2xl' : user ? 'ml-auto mr-0 max-w-lg' : 'mr-auto ml-0 max-w-none')}>
    <ChatMessageBubble className={cn(
      user && !transparent ? chatUserBubbleClass : 'bg-transparent border-0',
      padding ?? (user ? 'p-2 pb-9' : 'p-2 pb-6'),
    )}>
      {children}
      {onCopy && <div className={cn('absolute right-2 flex items-center gap-1', user ? 'bottom-2' : 'bottom-1')}>
        <button type="button" onClick={onCopy}
          className="w-7 h-7 flex items-center justify-center rounded-md hover:bg-accent transition-colors"
          title={t('common.copy')} aria-label={t('common.copy')}>
          <Icon name="copy" size={12} className={cn('transition-colors',
            copied ? 'text-green-500' : 'text-muted-foreground hover:text-foreground')} />
        </button>
        {actions}
      </div>}
    </ChatMessageBubble>
  </div>;
}
