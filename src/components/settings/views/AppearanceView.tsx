import React, { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { useAppStore } from '../../../stores/useAppStore';
import { useThemeCatalog } from '../../theme/useThemeCatalog';
import { ThemeCardGrid } from './ThemeCardGrid';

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
    <div className="space-y-4 animate-in fade-in slide-in-from-bottom-2 duration-300">
      <div className="divide-y divide-border/60 rounded-xl border border-border bg-card/40 px-4">
        <section className="flex flex-wrap items-center justify-between gap-2 py-2">
          <h4 className="text-sm font-medium">{t('settings.zoom')}</h4>
          <div className="settings-segments">
            <button
              onClick={() => setUiZoomMode('auto')}
              aria-pressed={uiZoomMode === 'auto'}
            >
              {t('settings.zoom_auto') || 'Auto'}
            </button>
            <button
              onClick={() => setUiZoomMode('override')}
              aria-pressed={uiZoomMode === 'override'}
            >
              {t('settings.zoom_override') || 'Manual'}
            </button>
          </div>

          {uiZoomMode === 'override' && (
            <div className="flex w-full flex-wrap items-center justify-end gap-3">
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
                className="w-52 max-w-full accent-primary dark:[color-scheme:dark]"
              />
              <output htmlFor={zoomInputId} className="text-xs tabular-nums text-muted-foreground">{zoomPercent}%</output>
              {zoomPercent !== 100 && <button
                onClick={() => setUiZoomLevel(1)}
                className="rounded-md border border-border/60 px-2 py-1 text-xs text-muted-foreground enabled:hover:bg-muted/50 disabled:opacity-50"
              >
                {t('settings.zoom_reset') || 'Reset'}
              </button>}
            </div>
          )}
        </section>

        <section className="flex flex-wrap items-center justify-between gap-2 py-2">
          <h4 className="text-sm font-medium">{t('settings.codeOverflow')}</h4>
          <div className="settings-segments">
            <button
              onClick={() => setCodeOverflowMode('wrap')}
              aria-pressed={codeOverflowMode === 'wrap'}
            >
              {t('settings.codeOverflowWrap') || 'Wrap lines'}
            </button>
            <button
              onClick={() => setCodeOverflowMode('horizontal_scroll')}
              aria-pressed={codeOverflowMode === 'horizontal_scroll'}
            >
              {t('settings.codeOverflowScroll') || 'Horizontal scroll'}
            </button>
          </div>
        </section>
      </div>

      <section className="space-y-2">
        <h4 className="text-sm font-medium">{t('settings.theme')}</h4>

        <ThemeCardGrid compact themes={themes} isLoading={isLoading} activeThemeId={activeThemeId} onSelect={setTheme} />
      </section>
    </div>
  );
};
