import type { BrowserCapture, PreviewArea, PreviewElement } from './tauriIpc';

type Point = { x: number; y: number };

export function previewPoint(x: number, y: number, rect: DOMRect, page: BrowserCapture['snapshot']): Point {
  return {
    x: Math.round(Math.max(0, Math.min(1, (x - rect.left) / rect.width)) * page.width),
    y: Math.round(Math.max(0, Math.min(1, (y - rect.top) / rect.height)) * page.height),
  };
}

export function previewSelection(elements: PreviewElement[], from: Point, to: Point): PreviewArea | PreviewElement | undefined {
  const w = Math.abs(to.x - from.x);
  const h = Math.abs(to.y - from.y);
  if (w >= 6 && h >= 6) return { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), w, h };
  const { x, y } = from;
  return elements.filter(item => x >= item.x && y >= item.y && x < item.x + item.w && y < item.y + item.h)
    .sort((a, b) => a.w * a.h - b.w * b.h)[0];
}
