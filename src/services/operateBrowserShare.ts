export type BrowserExcerpt = { origin: string; tag: string; text: string };
type Receiver = (text: string) => boolean;
let draft: { task: string; receive: Receiver } | undefined;

/** There is only one foreground composer. No queue or replay across a task
 * change, and no submission or provider access from the browser. */
export function bindBrowserComposer(task: string, receive: Receiver) {
  const binding = { task, receive };
  draft = binding;
  return () => { if (draft === binding) draft = undefined; };
}

export function addBrowserDraft(task: string, text: string) {
  return draft?.task === task && draft.receive(text);
}

export function formatBrowserExcerpt(excerpt: BrowserExcerpt, heading: string, note: string) {
  // Page text is quoted data. Keep composer references and Markdown links inert.
  const quoted = JSON.stringify({ site: new URL(excerpt.origin).origin, tag: excerpt.tag, text: excerpt.text })
    .replaceAll('[', '\\u005b').replaceAll('`', '\\u0060');
  return [note.trim(), heading, '> ' + quoted].filter(Boolean).join('\n');
}
