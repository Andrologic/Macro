import React, { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { useAppStore } from '../../../stores/useAppStore';
import { useThemeCatalog } from '../../theme/useThemeCatalog';
import { Icon } from '../../ui/Icon';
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
          {uiZoomMode === 'override' && (
            <div className="ml-auto flex max-w-full items-center gap-2">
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
                className="settings-zoom min-w-0 w-44"
                style={{ '--zoom-fill': `${((zoomPercent - 75) / 125) * 100}%` } as React.CSSProperties}
              />
              <output htmlFor={zoomInputId} className="w-11 shrink-0 text-center text-xs font-medium tabular-nums">{zoomPercent}%</output>
              <button
                type="button"
                disabled={zoomPercent === 100}
                title={t('settings.zoom_reset')}
                aria-label={t('settings.zoom_reset')}
                onClick={() => setUiZoomLevel(1)}
                className="rounded-md p-1.5 text-muted-foreground enabled:hover:bg-muted enabled:hover:text-foreground disabled:opacity-40"
              >
                <Icon name="rotate-ccw" size={14} />
              </button>
            </div>
          )}
          <div className={uiZoomMode === 'override' ? 'settings-segments !ml-0' : 'settings-segments'}>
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
