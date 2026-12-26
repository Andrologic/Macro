import { describe, expect, it } from 'bun:test';
import { deriveControlTheme, deriveTitlebarTheme } from './themeUtils';
import type { Theme } from '../types/theme';

const darkTheme: Theme = {
  name: 'Macro Dark',
  type: 'dark',
  colors: {
    background: '#09090b',
    foreground: '#fafafa',
    card: '#09090b',
    cardForeground: '#fafafa',
    popover: '#111117',
    popoverForeground: '#fafafa',
    primary: '#6366f1',
    primaryForeground: '#fafafa',
    secondary: '#27272a',
    secondaryForeground: '#fafafa',
    muted: '#27272a',
    mutedForeground: '#a1a1aa',
    accent: '#27272a',
    accentForeground: '#fafafa',
    destructive: '#ef4444',
    destructiveForeground: '#fafafa',
    border: '#27272a',
    input: '#27272a',
    ring: '#6366f1',
  },
};

const lightTheme: Theme = {
  name: 'Macro Light',
  type: 'light',
  colors: {
    background: '#fafafc',
    foreground: '#18181b',
    card: '#ffffff',
    cardForeground: '#18181b',
    popover: '#ffffff',
    popoverForeground: '#18181b',
    primary: '#4f46e5',
    primaryForeground: '#ffffff',
    secondary: '#f4f4f5',
    secondaryForeground: '#18181b',
    muted: '#f4f4f5',
    mutedForeground: '#52525b',
    accent: '#eef2ff',
    accentForeground: '#18181b',
    destructive: '#dc2626',
    destructiveForeground: '#ffffff',
    border: '#e4e4e7',
    input: '#e4e4e7',
    ring: '#4f46e5',
  },
};

describe('deriveTitlebarTheme', () => {
  it('derives a dark title bar palette with a native background surface', () => {
    const tokens = deriveTitlebarTheme(darkTheme);

    expect(tokens.backgroundStart).toMatch(/^#[0-9a-f]{6}$/);
    expect(tokens.backgroundMid).toMatch(/^#[0-9a-f]{6}$/);
    expect(tokens.backgroundEnd).toMatch(/^#[0-9a-f]{6}$/);
    expect(tokens.backgroundStart).not.toBe(tokens.backgroundEnd);
    expect(tokens.nativeWindowBackground).toBe(tokens.backgroundMid);
  });

  it('derives a distinct light title bar palette from the same contract', () => {
    const darkTokens = deriveTitlebarTheme(darkTheme);
    const lightTokens = deriveTitlebarTheme(lightTheme);

    expect(lightTokens.backgroundStart).not.toBe(darkTokens.backgroundStart);
    expect(lightTokens.controlBackground).not.toBe(darkTokens.controlBackground);
    expect(lightTokens.nativeWindowBackground).toBe(lightTokens.backgroundMid);
  });
});

const luminance = (hex: string) => [1, 3, 5].reduce((sum, start, i) => {
  const c = parseInt(hex.slice(start, start + 2), 16) / 255;
  return sum + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
}, 0);
const contrast = (a: string, b: string) => {
  const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (light + 0.05) / (dark + 0.05);
};

describe('bundled themes', () => {
  // The accent is the surface of hovered and selected rows: they keep their usual text colors.
  it('keep rows and delete buttons readable, hovered or selected rows included', async () => {
    const { themes } = await Bun.file('public/themes/manifest.json').json();
    const unreadable: string[] = [];
    for (const { id, path } of themes) {
      const { colors }: Theme = await Bun.file('public' + path).json();
      const check = (text: keyof Theme['colors'], surface: keyof Theme['colors'], minimum: number) => {
        if (contrast(colors[text], colors[surface]) < minimum) unreadable.push(`${id}: ${text} on ${surface}`);
      };
      for (const surface of ['background', 'card', 'secondary', 'accent'] as const) check('foreground', surface, 4.5);
      check('accentForeground', 'accent', 4.5);
      check('secondaryForeground', 'secondary', 4.5);
      check('destructiveForeground', 'destructive', 3.5);
      for (const surface of ['background', 'card'] as const) check('mutedForeground', surface, 4.5);
      for (const surface of ['muted', 'accent'] as const) check('mutedForeground', surface, 4);
    }
    expect(unreadable).toEqual([]);
  });
});

describe('deriveControlTheme', () => {
  it('preserves readable palette colors and adjusts only the low-contrast action fill', () => {
    expect(deriveControlTheme(lightTheme)).toEqual({
      heading: lightTheme.colors.primary, label: lightTheme.colors.foreground, caption: lightTheme.colors.mutedForeground, action: lightTheme.colors.primary,
    });
    const dark = deriveControlTheme(darkTheme);
    expect(dark.label).toBe(darkTheme.colors.foreground);
    expect(dark.caption).toBe(darkTheme.colors.mutedForeground);
    expect(dark.action).not.toBe(darkTheme.colors.primary);
  });

  it('keeps headings, captions and the confirmation label legible in all bundled themes', async () => {
    const { themes } = await Bun.file('public/themes/manifest.json').json();
    for (const { path } of themes) {
      const theme: Theme = await Bun.file('public' + path).json();
      const { action, caption, label, heading } = deriveControlTheme(theme);
      expect(contrast(action, theme.colors.primaryForeground)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(theme.colors.destructive, theme.colors.destructiveForeground)).toBeGreaterThanOrEqual(4.5);
      for (const surface of [theme.colors.card, theme.colors.background]) {
        expect(contrast(heading, surface)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(caption, surface)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(label, surface)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
