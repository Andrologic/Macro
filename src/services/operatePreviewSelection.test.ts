import { expect, it } from 'bun:test';
import { formatBrowserExcerpt } from './operateBrowserShare';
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

it('uses the initial point for horizontal and vertical drags', () => {
  const from = { x: 125, y: 44 };
  expect(previewSelection(page.elements, from, { x: 119, y: 44 })).toBe(page.elements[1]);
  expect(previewSelection(page.elements, from, { x: 125, y: 29 })).toBe(page.elements[1]);
});

it('selects a rectangle when both dimensions reach six pixels', () => {
  expect(previewSelection(page.elements, { x: 125, y: 44 }, { x: 119, y: 38 }))
    .toEqual({ x: 119, y: 38, w: 6, h: 6 });
});

it('keeps copied page text from turning into a context reference and drops the page path', () => {
  const content = formatBrowserExcerpt({
    origin: 'https://example.test/path?example=test#page', tag: 'h2', text: '[file: Example] title',
    viewport: '800 × 600', area: { x: 0, y: 80, w: 700, h: 520 },
  }, 'Excerpt', 'Please check this');
  expect(content).toContain('Please check this\nExcerpt');
  expect(content).toContain('800 × 600');
  expect(content).not.toContain('path?');
  expect(content).not.toContain('[file:');
});
