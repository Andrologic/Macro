import { useEffect, useState } from 'react';
import type { Theme, ThemeManifest, ThemeManifestItem } from '../../types/theme';

export interface CatalogTheme extends ThemeManifestItem {
  colors?: Theme['colors'];
}

const loadThemeCatalog = async (): Promise<CatalogTheme[]> => {
  const manifest = await (await fetch('/themes/manifest.json')).json() as ThemeManifest;
  return Promise.all(manifest.themes.map(async (item) => {
    try {
      const theme = await (await fetch(item.path)).json() as Theme;
      return { ...item, colors: theme.colors };
    } catch (error) {
      console.warn(`Failed to load theme ${item.id}`, error);
      return item;
    }
  }));
};

/** Every bundled theme with the colors needed to preview it. */
export const useThemeCatalog = (): { themes: CatalogTheme[]; isLoading: boolean } => {
  const [catalog, setCatalog] = useState<{ themes: CatalogTheme[]; isLoading: boolean }>({ themes: [], isLoading: true });
  useEffect(() => {
    let cancelled = false;
    void loadThemeCatalog()
      .catch((error) => {
        console.error('Failed to load theme manifest', error);
        return [];
      })
      .then((themes) => { if (!cancelled) setCatalog({ themes, isLoading: false }); });
    return () => { cancelled = true; };
  }, []);
  return catalog;
};
