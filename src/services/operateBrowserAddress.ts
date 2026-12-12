export function isLocalPreview(url: URL) {
  return url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
}

/** Shared by address entry, native events and the terminal. Only manual entry
 * accepts a host without a scheme. Never pass a display label to an opener. */
export function parseBrowserAddress(value: string, manual = false): string | null {
  const input = value.trim();
  if (!input || /[\s\\]/.test(input)) return null;
  try {
    let candidate = input;
    if (manual && !/^https?:\/\//i.test(input)) {
      if (/^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i.test(input) || /^[/?#]/.test(input)) return null;
      const defaultUrl = new URL('https://' + input);
      candidate = (isLocalPreview(defaultUrl) ? 'http://' : 'https://') + input;
    }
    const url = new URL(candidate);
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalPreview(url))) ||
        url.username || url.password || url.origin === window.location.origin ||
        url.hostname.replace(/\.+$/, '').endsWith('.localhost')) return null;
    return url.href;
  } catch {
    return null;
  }
}
