import { afterEach, describe, expect, it, mock } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createTranslationMock, installReactI18nextMock } from '../../../test-utils/reactI18nextMock';
import fr from '../../../i18n/locales/fr.json';

installReactI18nextMock(createTranslationMock({
  'settings.zoom_level': "Zoom de l'interface",
  'settings.zoom_reset': fr.settings.zoom_reset,
  'settings.themeDark': fr.settings.themeDark,
  'settings.themeLight': fr.settings.themeLight,
}));
const setTheme = mock(() => undefined);
const setZoom = mock(() => undefined);
let zoom = 1;
let mode: 'auto' | 'override' = 'auto';
mock.module('../../../stores/useAppStore', () => ({
  useAppStore: () => ({
    activeThemeId: 'macro-dark', setTheme,
    uiZoomMode: mode, uiZoomLevel: zoom, setUiZoomMode: () => undefined, setUiZoomLevel: setZoom,
    codeOverflowMode: 'wrap', setCodeOverflowMode: () => undefined,
  }),
}));
mock.module('./ThemePreview', () => ({ ThemePreview: () => null }));
const { AppearanceView } = await import('./AppearanceView');
let root: Root;
let container: HTMLDivElement;
const originalFetch = globalThis.fetch;
afterEach(async () => {
  await act(async () => root.unmount());
  zoom = 1;
  container.remove();
  globalThis.fetch = originalFetch;
});

describe('interface zoom accessibility', () => {
  for (const zoomMode of ['auto', 'override'] as const) {
    it(`shows manual zoom controls only when applicable in ${zoomMode} mode`, async () => {
      mode = zoomMode;
      globalThis.fetch = mock(async () => new Response(JSON.stringify({ themes: [] }))) as unknown as typeof fetch;
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => root.render(<AppearanceView />));
      const slider = container.querySelector<HTMLInputElement>('input[type="range"]')!;
      if (zoomMode === 'auto') {
        expect(slider).toBeNull();
        return;
      }
      const label = container.querySelector<HTMLLabelElement>('label')!;
      expect(label.htmlFor).toBe(slider.id);
      expect(slider.id).not.toBe('');
      expect(label.textContent).toBe("Zoom de l'interface");
      expect(slider.disabled).toBe(false);
      expect(slider.value).toBe('100');
      slider.focus();
      expect(document.activeElement).toBe(slider);
      const reset = () => [...container.querySelectorAll('button')].find(button => button.getAttribute('aria-label') === fr.settings.zoom_reset);
      expect(reset()?.disabled).toBe(true);
      zoom = 1.25;
      await act(async () => root.render(<AppearanceView />));
      await act(async () => reset()!.click());
      expect(setZoom).toHaveBeenLastCalledWith(1);
    });
  }
});

describe('theme category presentation', () => {
  it('translates categories while preserving names and selected theme ids', async () => {
    const themes = [
      { id: 'macro-dark', name: 'Macro Dark', type: 'dark', path: '/dark.json' },
      { id: 'macro-light', name: 'Macro Light', type: 'light', path: '/light.json' },
      { id: 'dracula', name: 'Dracula', type: 'dark', path: '/dracula.json' },
    ];
    globalThis.fetch = mock(async (url: string) => new Response(JSON.stringify(
      url === '/themes/manifest.json' ? { themes } : {}
    ))) as unknown as typeof fetch;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(<AppearanceView />));
    for (const theme of themes) {
      const button = Array.from(container.querySelectorAll('button')).find(candidate => candidate.textContent?.includes(theme.name))!;
      expect(button.textContent).toContain(theme.type === 'dark' ? 'Sombre' : 'Clair');
      await act(async () => button.click());
      expect(setTheme).toHaveBeenLastCalledWith(theme.id);
    }
  });
});
