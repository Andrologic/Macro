import { expect, it } from 'bun:test';
import { fitBrowserViewport, previewSizes } from './operateBrowserViewport';

it('preserves CSS viewport size and aspect in both orientations without exceeding the available panel', () => {
  const space = { width: 312, height: 600 };
  expect(fitBrowserViewport(space, 'fit', false)).toEqual({ ...space, scale: 1 });
  for (const format of ['phone', 'tablet', 'desktop'] as const) {
    for (const rotated of [false, true]) {
      const result = fitBrowserViewport(space, format, rotated);
      expect(result.width).toBeLessThanOrEqual(space.width);
      expect(result.height).toBeLessThanOrEqual(space.height);
      expect(result.width / result.scale).toBeCloseTo(previewSizes[format][rotated ? 1 : 0]);
      expect(result.height / result.scale).toBeCloseTo(previewSizes[format][rotated ? 0 : 1]);
    }
  }
  expect(fitBrowserViewport({ width: 1600, height: 1000 }, 'phone', false).scale).toBe(1);
});
