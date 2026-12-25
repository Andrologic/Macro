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
        'flex gap-2 rounded-lg border border-border bg-secondary/50 px-3 py-2 text-xs leading-normal text-foreground',
        inline ? 'items-center' : 'items-start',
        className,
      )}
      {...props}
    >
      <Symbol aria-hidden="true" size={15} className="mt-0.5 shrink-0" />
      <div className={cn(
        'min-w-0 flex-1 break-words',
        inline ? 'flex flex-wrap items-center justify-between gap-3' : 'space-y-2',
      )}>
        {children}
      </div>
    </div>
  );
}
