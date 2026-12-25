import React from 'react';
import { useTranslation } from 'react-i18next';
import type { CatalogTheme } from '../../theme/useThemeCatalog';
import { Icon } from '../../ui/Icon';
import { cn } from '../../../utils/cn';
import { ThemePreview } from './ThemePreview';

interface ThemeCardGridProps {
  themes: CatalogTheme[];
  isLoading?: boolean;
  activeThemeId: string;
  onSelect: (themeId: string) => void;
  className?: string;
  compact?: boolean;
}

/** The theme picker shared by the settings and the first-run setup. */
export const ThemeCardGrid: React.FC<ThemeCardGridProps> = ({
  themes,
  isLoading = false,
  activeThemeId,
  onSelect,
  compact = false,
  className = compact ? 'grid grid-cols-[repeat(auto-fit,minmax(min(100%,165px),1fr))] gap-3' : 'grid grid-cols-2 lg:grid-cols-3 gap-4',
}) => {
  const { t } = useTranslation();
  return (
    <div className={className}>
      {themes.map((theme) => (
        <button
          key={theme.id}
          type="button"
          aria-pressed={activeThemeId === theme.id}
          onClick={() => onSelect(theme.id)}
          className={cn(
            "group relative flex flex-col gap-2 p-3 rounded-xl border-2 transition-all duration-200 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            compact && "min-w-0 p-2",
            activeThemeId === theme.id
              ? "border-primary bg-primary/5 ring-1 ring-primary/20 shadow-sm"
              : "border-border/50 hover:border-border hover:bg-muted/50"
          )}
        >
          {activeThemeId === theme.id && (
            <div className="absolute top-2 right-2 p-1 bg-primary text-primary-foreground rounded-full z-10 shadow-sm">
              <Icon name="check" size={10} />
            </div>
          )}

          {theme.colors ? (
            <ThemePreview compact={compact} colors={theme.colors} isActive={!compact && activeThemeId === theme.id} />
          ) : (
            // Fallback for failed load
            <div className={cn(
              "w-full aspect-[4/3] rounded-lg mb-2 border border-border/10 shadow-inner flex overflow-hidden",
              compact && "aspect-[16/9] mb-0",
              theme.type === 'dark' ? "bg-slate-900" : "bg-slate-100"
            )} />
          )}

          <div className={compact ? "w-full" : undefined}>
            <span title={compact ? theme.name : undefined} className="text-sm font-semibold text-foreground block truncate">{theme.name}</span>
            <span className="text-xs text-muted-foreground capitalize flex items-center gap-1">
              {theme.type === 'dark' ? <Icon name="moon" size={10} /> : <Icon name="sun" size={10} />}
              {theme.type === 'dark' ? t('settings.themeDark') : t('settings.themeLight')}
            </span>
          </div>
        </button>
      ))}

      {isLoading && Array.from({ length: 9 }).map((_, i) => (
        <div key={i} className="h-40 rounded-xl bg-muted/20 animate-pulse" />
      ))}
    </div>
  );
};
