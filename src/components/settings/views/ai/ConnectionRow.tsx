import { CircleCheck, LoaderCircle, Server, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '../../../../utils/cn';

type ConnectionIdentityProps = {
  logo?: string;
  icon?: LucideIcon;
  name: string;
  status?: ReactNode;
  children?: ReactNode;
};

export function ConnectionIdentity({ logo, icon: Icon = Server, name, status, children }: ConnectionIdentityProps) {
  const mask = logo && `url(${logo}) center / contain no-repeat`;
  return (
    <div className="flex min-w-0 flex-1 basis-40 items-center gap-3">
      <span aria-hidden="true" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted/60">
        {mask
          ? <span className="h-[18px] w-[18px] bg-current" style={{ mask, WebkitMask: mask }} />
          : <Icon size={17} />}
      </span>
      <div className="min-w-0 space-y-0.5">
        <h4 className="break-words text-sm font-medium">{name}</h4>
        {status ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
            {status}
            {children}
          </div>
        ) : children}
      </div>
    </div>
  );
}

export function ConnectionStatus({ Icon, label }: { Icon: LucideIcon; label: string }) {
  return (
    <span className={cn(
      'inline-flex items-center gap-1.5 text-xs',
      Icon === CircleCheck ? 'text-foreground' : 'text-muted-foreground',
    )}>
      <Icon aria-hidden="true" size={14} className={cn(
        'shrink-0',
        Icon === CircleCheck && 'text-[color:rgb(var(--control-heading))]',
        Icon === LoaderCircle && 'motion-safe:animate-spin',
      )} />
      {label}
    </span>
  );
}
