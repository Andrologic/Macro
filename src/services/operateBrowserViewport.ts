export const previewSizes = {
  phone: [390, 844],
  tablet: [768, 1024],
  desktop: [1440, 900],
} as const;
export type BrowserFormat = 'fit' | keyof typeof previewSizes;
export type BrowserSize = { width: number; height: number };

/** Fit the selected CSS viewport into the panel. Page zoom remains a distinct
 * user preference, just as when zooming a normal browser window. */
export function fitBrowserViewport(space: BrowserSize, format: BrowserFormat, rotated: boolean) {
  if (format === 'fit') return { ...space, scale: 1 };
  const [short, long] = previewSizes[format];
  const width = rotated ? long : short;
  const height = rotated ? short : long;
  const scale = Math.min(1, space.width / width, space.height / height);
  return { width: width * scale, height: height * scale, scale };
}
