import type { LucideIcon } from 'lucide-react';
import { TabsList, TabsTrigger } from '../ui/Tabs';

type Props = {
  label: string;
  tabs: { value: string; label: string; icon: LucideIcon; indicator?: string }[];
};

export function SettingsTabsList({ label, tabs }: Props) {
  return (
    <TabsList className="flex w-full border-border/70 bg-muted/50" aria-label={label}>
      {tabs.map(({ value, label, icon: Icon, indicator }) => (
        <TabsTrigger key={value} value={value}
          className="inline-flex min-w-0 flex-1 items-center justify-center gap-2 px-2 py-2 text-[13px] text-muted-foreground aria-selected:bg-primary/15 aria-selected:text-foreground">
          <Icon aria-hidden="true" size={16} className="shrink-0" />
          {label}
          {indicator && (
            <span role="img" aria-label={indicator} title={indicator} className="size-1.5 shrink-0 rounded-full bg-primary" />
          )}
        </TabsTrigger>
      ))}
    </TabsList>
  );
}
