import React, { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { useAppStore } from '../../../stores/useAppStore';
import { useThemeCatalog } from '../../theme/useThemeCatalog';
import { cn } from '../../../utils/cn';
import { ThemeCardGrid } from './ThemeCardGrid';
import { SettingsSectionHeader } from '../SettingsSectionHeader';

export const AppearanceView: React.FC = () => {
  const { t } = useTranslation();
  const {
    activeThemeId,
    setTheme,
    uiZoomMode,
    uiZoomLevel,
    setUiZoomMode,
    setUiZoomLevel,
    codeOverflowMode,
    setCodeOverflowMode,
  } = useAppStore();
  const { themes, isLoading } = useThemeCatalog();
  const zoomInputId = useId();
  const zoomPercent = Math.round(uiZoomLevel * 100);

  return (
    <div className="space-y-6 animate-in fade-in slide-in-from-bottom-2 duration-300">
      <div className="divide-y divide-border/60 rounded-xl border border-border bg-card/40 px-4">
        <section className="flex flex-wrap items-center justify-between gap-3 py-3">
          <h4 className="text-sm font-medium">{t('settings.zoom')}</h4>
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => setUiZoomMode('auto')}
              aria-pressed={uiZoomMode === 'auto'}
              className={cn(
                'px-3 py-1.5 rounded-lg text-sm font-medium transition-colors',
                uiZoomMode === 'auto'
                  ? 'bg-primary/15 text-primary border border-primary/30'
                  : 'bg-muted/50 text-muted-foreground border border-border/60 hover:text-foreground'
              )}
            >
              {t('settings.zoom_auto') || 'Auto'}
            </button>
            <button
              onClick={() => setUiZoomMode('override')}
              aria-pressed={uiZoomMode === 'override'}
              className={cn(
                'px-3 py-1.5 rounded-lg text-sm font-medium transition-colors',
                uiZoomMode === 'override'
                  ? 'bg-primary/15 text-primary border border-primary/30'
                  : 'bg-muted/50 text-muted-foreground border border-border/60 hover:text-foreground'
              )}
            >
              {t('settings.zoom_override') || 'Manual'}
            </button>
          </div>

          {uiZoomMode === 'override' && (
            <div className="flex w-full flex-wrap items-center gap-3">
              <label htmlFor={zoomInputId} className="sr-only">
                {t('settings.zoom_level') || 'Interface zoom'}
              </label>
              <input
                id={zoomInputId}
                type="range"
                min={75}
                max={200}
                step={5}
                value={zoomPercent}
                aria-valuetext={zoomPercent + '%'}
                onChange={(event) => setUiZoomLevel(Number(event.target.value) / 100)}
                className="min-w-24 flex-1 accent-primary"
              />
              <output htmlFor={zoomInputId} className="text-xs tabular-nums text-muted-foreground">{zoomPercent}%</output>
              <button
                onClick={() => setUiZoomLevel(1)}
                disabled={zoomPercent === 100}
                className="rounded-md border border-border/60 px-2 py-1 text-xs text-muted-foreground enabled:hover:bg-muted/50 disabled:opacity-50"
              >
                {t('settings.zoom_reset') || 'Reset'}
              </button>
            </div>
          )}
        </section>

        <section className="flex flex-wrap items-center justify-between gap-3 py-3">
          <h4 className="text-sm font-medium">{t('settings.codeOverflow')}</h4>
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => setCodeOverflowMode('wrap')}
              aria-pressed={codeOverflowMode === 'wrap'}
              className={cn(
                'px-3 py-1.5 rounded-lg text-sm font-medium transition-colors',
                codeOverflowMode === 'wrap'
                  ? 'bg-primary/15 text-primary border border-primary/30'
                  : 'bg-muted/50 text-muted-foreground border border-border/60 hover:text-foreground'
              )}
            >
              {t('settings.codeOverflowWrap') || 'Wrap lines'}
            </button>
            <button
              onClick={() => setCodeOverflowMode('horizontal_scroll')}
              aria-pressed={codeOverflowMode === 'horizontal_scroll'}
              className={cn(
                'px-3 py-1.5 rounded-lg text-sm font-medium transition-colors',
                codeOverflowMode === 'horizontal_scroll'
                  ? 'bg-primary/15 text-primary border border-primary/30'
                  : 'bg-muted/50 text-muted-foreground border border-border/60 hover:text-foreground'
              )}
            >
              {t('settings.codeOverflowScroll') || 'Horizontal scroll'}
            </button>
          </div>
        </section>
      </div>

      <section className="space-y-4">
        <SettingsSectionHeader title={t('settings.theme') || 'Theme'} />

        <ThemeCardGrid themes={themes} isLoading={isLoading} activeThemeId={activeThemeId} onSelect={setTheme} />
      </section>
    </div>
  );
};
