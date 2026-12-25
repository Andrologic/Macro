import type { ComponentPropsWithoutRef } from 'react';
import { Info, TriangleAlert } from 'lucide-react';
import { cn } from '../../utils/cn';

type SettingsNoticeProps = ComponentPropsWithoutRef<'div'> & {
  pending?: boolean;
};

export function SettingsNotice({ pending, className, children, ...props }: SettingsNoticeProps) {
  const Symbol = pending ? Info : TriangleAlert;
  return (
    <div
      className={cn('flex items-start gap-2 rounded-lg border border-border bg-secondary px-3 py-2 text-xs leading-relaxed text-secondary-foreground', className)}
      {...props}
    >
      <Symbol aria-hidden="true" size={15} className="mt-0.5 shrink-0" />
      <div className="min-w-0 flex-1 space-y-2 break-words">{children}</div>
    </div>
  );
}
