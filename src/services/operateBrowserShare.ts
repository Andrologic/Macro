import type { PreviewArea } from './tauriIpc';

export type BrowserExcerpt = { origin: string; tag: string; text: string; area?: PreviewArea; viewport?: string };
type Receiver = (text: string, image?: File) => boolean | Promise<boolean>;
let draft: { task: string; receive: Receiver } | undefined;

/** There is only one foreground composer. No queue or replay across a task
 * change, and no submission or provider access from the browser. */
export function bindBrowserComposer(task: string, receive: Receiver) {
  const binding = { task, receive };
  draft = binding;
  return () => { if (draft === binding) draft = undefined; };
}

export async function addBrowserDraft(task: string, text: string, png?: string) {
  if (draft?.task !== task) return false;
  if (!png) return draft.receive(text);
  const raw = atob(png);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return draft.receive(text, new File([bytes], 'preview.png', { type: 'image/png' }));
}

export function formatBrowserExcerpt(excerpt: BrowserExcerpt, heading: string, note: string) {
  // Page text is quoted data. Keep composer references and Markdown links inert.
  const quoted = JSON.stringify({
    site: new URL(excerpt.origin).origin, tag: excerpt.tag, text: excerpt.text,
    viewport: excerpt.viewport, area: excerpt.area,
  })
    .replaceAll('[', '\\u005b').replaceAll('`', '\\u0060');
  return [note.trim(), heading, '> ' + quoted].filter(Boolean).join('\n');
}
