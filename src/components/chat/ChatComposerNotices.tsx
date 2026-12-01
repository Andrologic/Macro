import React from 'react';
import { cn } from '../../utils/cn';
import { Icon, type IconName } from '../ui/Icon';

type ChatComposerNoticeTone = 'info' | 'warning' | 'neutral';

const toneClasses: Record<ChatComposerNoticeTone, string> = {
  info: 'border-sky-500/25 text-foreground',
  warning: 'border-amber-500/30 text-amber-700 dark:text-amber-300',
  neutral: 'border-border text-muted-foreground',
};

const iconClasses: Record<ChatComposerNoticeTone, string> = {
  info: 'text-sky-400',
  warning: 'text-amber-500 dark:text-amber-300',
  neutral: 'text-muted-foreground',
};

export const ChatComposerNoticeStack: React.FC<React.PropsWithChildren> = ({ children }) => (
  <div className="mx-auto flex max-h-[30vh] w-full max-w-3xl flex-col gap-2 overflow-y-auto px-3 py-2 empty:hidden" data-chat-composer-notices="true">
    {children}
  </div>
);

interface ChatComposerNoticeProps extends React.PropsWithChildren {
  icon: IconName;
  tone?: ChatComposerNoticeTone;
  testId?: string;
  role?: 'alert' | 'status';
}

export const ChatComposerNotice: React.FC<ChatComposerNoticeProps> = ({
  children,
  icon,
  tone = 'info',
  testId,
  role = 'status',
}) => (
  <div
    data-testid={testId}
    data-chat-composer-notice="true"
    data-chat-composer-notice-tone={tone}
    role={role}
    className={cn(
      'flex w-full shrink-0 items-start gap-2 rounded-lg border px-3 py-2 text-xs',
      toneClasses[tone],
    )}
  >
    <Icon name={icon} size={14} className={cn('mt-0.5 shrink-0', iconClasses[tone])} />
    <div className="min-w-0 flex-1">{children}</div>
  </div>
);
