import type { PreviewArea } from './tauriIpc';

export type BrowserExcerpt = { origin: string; tag: string; text: string; area?: PreviewArea; viewport?: string };

export function formatBrowserExcerpt(excerpt: BrowserExcerpt, heading: string, note: string) {
  // Page text is quoted data. Keep composer references and Markdown links inert.
  const quoted = JSON.stringify({
    site: new URL(excerpt.origin).origin, tag: excerpt.tag, text: excerpt.text,
    viewport: excerpt.viewport, area: excerpt.area,
  })
    .replaceAll('[', '\\u005b').replaceAll('`', '\\u0060');
  return [note.trim(), heading, '> ' + quoted].filter(Boolean).join('\n');
}
