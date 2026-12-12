import React, { useState, useEffect, useId } from 'react';
import { useTranslation } from 'react-i18next';
import { useAppStore } from '../../../stores/useAppStore';
import { ThemeManifest, ThemeManifestItem, Theme } from '../../../types/theme'; // Adjust import based on usage
import { Icon } from '../../ui/Icon';
import { cn } from '../../../utils/cn';
import { ThemePreview } from './ThemePreview';
import { SettingsSectionHeader } from '../SettingsSectionHeader';

interface LoadedTheme extends ThemeManifestItem {
    colors?: Theme['colors'];
}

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
  const [themes, setThemes] = useState<LoadedTheme[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const zoomInputId = useId();
  const zoomPercent = Math.round(uiZoomLevel * 100);

  useEffect(() => {
    const loadThemes = async () => {
        try {
            const manifestRes = await fetch('/themes/manifest.json');
            const manifest: ThemeManifest = await manifestRes.json();

            // Fetch colors for each theme in parallel
            const loadedThemes = await Promise.all(
                manifest.themes.map(async (item) => {
                    try {
                        const themeRes = await fetch(item.path);
                        const themeData: Theme = await themeRes.json();
                        return { ...item, colors: themeData.colors };
                    } catch (e) {
                         console.warn(`Failed to load theme ${item.id}`, e);
                         return item;
                    }
                })
            );

            setThemes(loadedThemes);
        } catch (error) {
            console.error('Failed to load theme manifest', error);
        } finally {
            setIsLoading(false);
        }
    };

    loadThemes();
  }, []);

  return (
    <div className="space-y-6 animate-in fade-in slide-in-from-bottom-2 duration-300">
      <section className="space-y-4">
        <SettingsSectionHeader title={t('settings.zoom') || 'Zoom'} />

        <div className="space-y-4 bg-card/40 p-4 rounded-xl border border-border/50">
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
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-3">
                <label htmlFor={zoomInputId} className="flex-1 text-sm text-foreground">
                  {t('settings.zoom_level') || 'Interface zoom'}
                </label>
                <output htmlFor={zoomInputId} className="text-xs tabular-nums text-muted-foreground">{zoomPercent}%</output>
                <button
                  onClick={() => setUiZoomLevel(1)}
                  disabled={zoomPercent === 100}
                  className="rounded-md border border-border/60 px-2 py-1 text-xs text-muted-foreground enabled:hover:bg-muted/50 disabled:opacity-50"
                >
                  {t('settings.zoom_reset') || 'Reset'}
                </button>
              </div>
              <input
                id={zoomInputId}
                type="range"
                min={75}
                max={200}
                step={5}
                value={zoomPercent}
                aria-valuetext={zoomPercent + '%'}
                onChange={(event) => setUiZoomLevel(Number(event.target.value) / 100)}
                className="w-full accent-primary"
              />
            </div>
          )}
        </div>
      </section>

      <section className="space-y-4">
        <SettingsSectionHeader title={t('settings.codeOverflow') || 'Long lines of code'} />

        <div className="space-y-4 rounded-xl border border-border/50 bg-card/40 p-4">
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
        </div>
      </section>

      <section className="space-y-4">
        <SettingsSectionHeader title={t('settings.theme') || 'Theme'} />

        <div className="grid grid-cols-2 lg:grid-cols-3 gap-4">
          {themes.map((theme) => (
            <button
              key={theme.id}
              onClick={() => setTheme(theme.id)}
              className={cn(
                "group relative flex flex-col gap-2 p-3 rounded-xl border-2 transition-all duration-200 text-left",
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

              {/* Theme Preview Component */}
              {theme.colors ? (
                  <ThemePreview colors={theme.colors} isActive={activeThemeId === theme.id} />
              ) : (
                  // Fallback for failed load
                  <div className={cn(
                      "w-full aspect-[4/3] rounded-lg mb-2 border border-border/10 shadow-inner flex overflow-hidden",
                      theme.type === 'dark' ? "bg-slate-900" : "bg-slate-100"
                  )} />
              )}

              <div>
                 <span className="text-sm font-semibold text-foreground block truncate">{theme.name}</span>
                 <span className="text-xs text-muted-foreground capitalize flex items-center gap-1">
                    {theme.type === 'dark' ? <Icon name="moon" size={10} /> : <Icon name="sun" size={10} />}
                    {theme.type === 'dark' ? t('settings.themeDark') : t('settings.themeLight')}
                 </span>
              </div>
            </button>
          ))}

          {isLoading && (
              // Loading Skeletons
              Array.from({ length: 9 }).map((_, i) => (
                  <div key={i} className="h-40 rounded-xl bg-muted/20 animate-pulse" />
              ))
          )}
        </div>
      </section>
    </div>
  );
};
