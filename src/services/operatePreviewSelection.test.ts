import { expect, it, mock } from 'bun:test';
import { addBrowserDraft, bindBrowserComposer, formatBrowserExcerpt } from './operateBrowserShare';
import { previewPoint, previewSelection } from './operatePreviewSelection';

const page = { width: 800, height: 600, elements: [
  { x: 50, y: 30, w: 200, h: 40, tag: 'p', text: 'Ready to start' },
  { x: 120, y: 30, w: 40, h: 40, tag: 'a', text: 'start' },
] };

it('converts displayed pixels to CSS page coordinates and bounds a backwards drag', () => {
  const box = { left: 100, top: 100, width: 400, height: 300 } as DOMRect;
  const from = previewPoint(450, 480, box, page);
  const to = previewPoint(95, 140, box, page);
  expect(previewSelection(page.elements, from, to)).toEqual({ x: 0, y: 80, w: 700, h: 520 });
});

it('selects the most specific visible element and leaves empty space unselected', () => {
  const point = { x: 125, y: 44 };
  expect(previewSelection(page.elements, point, { x: 127, y: 45 })).toBe(page.elements[1]);
  expect(previewSelection(page.elements, { x: 0, y: 0 }, { x: 0, y: 0 })).toBeUndefined();
});

it('adds an optional image only to the same foreground draft, with the reviewed area and origin', async () => {
  const receive = mock(async (_text: string, _image?: File) => true);
  const close = bindBrowserComposer('local', receive);
  const text = formatBrowserExcerpt({
    origin: 'http://localhost:3000/dashboard?q=test', viewport: '800 × 600',
    tag: 'region', text: '', area: { x: 100, y: 200, w: 20, h: 50 },
  }, 'Preview', 'Inspect');
  try {
    expect(text).toContain('"area":{"x":100,"y":200,"w":20,"h":50}');
    expect(text).not.toContain('dashboard');
    expect(await addBrowserDraft('inactive', text, 'AQID')).toBe(false);
    expect(await addBrowserDraft('local', text)).toBe(true);
    expect(await addBrowserDraft('local', text, 'AQID')).toBe(true);
    expect(receive.mock.calls).toHaveLength(2);
    expect(receive.mock.calls[0]).toEqual([text]);
    const file = receive.mock.calls[1][1]!;
    expect(file.type).toBe('image/png');
    expect(Array.from(new Uint8Array(await file.arrayBuffer()))).toEqual([1, 2, 3]);
  } finally { close(); }
});
