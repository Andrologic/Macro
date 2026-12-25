import type { ComponentPropsWithoutRef } from 'react';
import { Info, TriangleAlert } from 'lucide-react';
import { cn } from '../../utils/cn';

type SettingsNoticeProps = ComponentPropsWithoutRef<'div'> & {
  pending?: boolean;
  inline?: boolean;
};

export const noticeActionClass = 'border border-border bg-background text-foreground hover:border-primary hover:bg-background/80';

export function SettingsNotice({ pending, inline, className, children, ...props }: SettingsNoticeProps) {
  const Symbol = pending ? Info : TriangleAlert;
  return (
    <div
      className={cn(
        'flex items-baseline gap-2 rounded-lg border border-border bg-secondary/50 px-3 py-2 text-xs leading-normal text-foreground',
        className,
      )}
      {...props}
    >
      <span aria-hidden="true" className="shrink-0">
        <Symbol size={16} className="inline-block align-middle" />
      </span>
      <div className={cn(
        'min-w-0 flex-1 break-words',
        inline ? 'flex flex-wrap items-center justify-between gap-x-3 gap-y-2' : 'space-y-1',
      )}>
        {children}
      </div>
    </div>
  );
}
