import type { ChatToolAdmission } from './ipc/chatAdmission';
/** Reads one public web page through the desktop transport, for web_fetch and URL sources. */

import {
  cancelWebFetchExecution,
  isTauriAvailable,
  webFetchExecute,
} from './tauriIpc';

const abortReason = (signal: AbortSignal): Error => {
  if (signal.reason instanceof Error) return signal.reason;
  return new DOMException('Web fetch cancelled.', 'AbortError');
};

const waitForFetchOrAbort = <T>(
  request: Promise<T>,
  signal: AbortSignal,
  onAbort?: () => void,
): Promise<T> => {
  if (signal.aborted) {
    // The native operation was already dispatched and may reject after cancellation.
    void request.catch(() => undefined);
    onAbort?.();
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const handleAbort = () => {
      onAbort?.();
      reject(abortReason(signal));
    };
    signal.addEventListener('abort', handleAbort, { once: true });
    request.then(resolve, reject).finally(() => signal.removeEventListener('abort', handleAbort));
  });
};

const createWebFetchExecutionId = (): string => globalThis.crypto.randomUUID();

const executeNativeWebOperation = <T>(
  request: (executionId?: string) => Promise<T>,
  signal?: AbortSignal,
  chatAdmission?: ChatToolAdmission,
): Promise<T> => {
  if (!signal) return request();
  if (signal.aborted) return Promise.reject(abortReason(signal));

  const executionId = createWebFetchExecutionId();
  const nativeRequest = request(executionId);
  const cancel = () => {
    void cancelWebFetchExecution(executionId).catch(() => undefined);
  };
  if (chatAdmission) {
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    return nativeRequest.then(result => {
      if (signal.aborted) throw abortReason(signal);
      return result;
    }).finally(() => signal.removeEventListener('abort', cancel));
  }
  return waitForFetchOrAbort(nativeRequest, signal, cancel);
};

export interface WebFetchResult {
  url: string;
  title: string;
  snippet: string;
  content: string;
  favicon?: string;
}

/**
 * Extract domain from URL for display
 */
export function extractDomain(url: string): string {
  try {
    const urlObj = new URL(url);
    return urlObj.hostname.replace('www.', '');
  } catch {
    return url;
  }
}

const FALLBACK_FAVICON_PATH = '/favicon.ico';
const MAX_FAVICON_BYTES = 512 * 1024;

function resolveAbsoluteUrl(value: string, baseUrl: string): string | null {
  try {
    const resolved = new URL(value, baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
    return resolved.href;
  } catch {
    return null;
  }
}

function getFaviconCandidates(html: string, pageUrl: string): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (href: string | null | undefined) => {
    if (!href) return;
    const resolved = resolveAbsoluteUrl(href, pageUrl);
    if (!resolved || seen.has(resolved)) return;
    seen.add(resolved);
    candidates.push(resolved);
  };

  if (typeof DOMParser !== 'undefined') {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');
    Array.from(doc.querySelectorAll<HTMLLinkElement>('link[rel][href]'))
      .filter((link) => /\b(?:apple-touch-icon|icon|shortcut icon)\b/i.test(link.rel))
      .forEach((link) => addCandidate(link.getAttribute('href')));
  } else {
    const linkPattern = /<link\b[^>]*>/gi;
    const relPattern = /\brel\s*=\s*["']?([^"'\s>]+(?:\s+[^"'\s>]+)*)/i;
    const hrefPattern = /\bhref\s*=\s*["']?([^"'\s>]+)/i;
    for (const match of html.matchAll(linkPattern)) {
      const tag = match[0];
      const rel = tag.match(relPattern)?.[1] ?? '';
      if (!/\b(?:apple-touch-icon|icon|shortcut icon)\b/i.test(rel)) continue;
      addCandidate(tag.match(hrefPattern)?.[1]);
    }
  }

  addCandidate(FALLBACK_FAVICON_PATH);
  return candidates;
}

function guessFaviconMimeType(url: string): string | null {
  const pathname = (() => {
    try {
      return new URL(url).pathname.toLowerCase();
    } catch {
      return url.toLowerCase();
    }
  })();

  if (pathname.endsWith('.svg')) return 'image/svg+xml';
  if (pathname.endsWith('.png')) return 'image/png';
  if (pathname.endsWith('.jpg') || pathname.endsWith('.jpeg')) return 'image/jpeg';
  if (pathname.endsWith('.gif')) return 'image/gif';
  if (pathname.endsWith('.webp')) return 'image/webp';
  if (pathname.endsWith('.ico')) return 'image/x-icon';
  return null;
}

function normalizeFaviconMimeType(contentType: string | null, url: string): string | null {
  const normalized = contentType?.split(';')[0]?.trim().toLowerCase() || '';
  if (normalized.startsWith('image/')) return normalized;

  const guessed = guessFaviconMimeType(url);
  if (
    guessed &&
    (!normalized ||
      normalized === 'application/octet-stream' ||
      normalized === 'binary/octet-stream' ||
      normalized === 'text/plain')
  ) {
    return guessed;
  }

  return null;
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

async function fetchFaviconDataUrl(
  pageUrl: string,
  html: string,
  signal?: AbortSignal,
  chatAdmission?: ChatToolAdmission,
): Promise<string | undefined> {
  for (const faviconUrl of getFaviconCandidates(html, pageUrl)) {
    if (signal?.aborted) throw abortReason(signal);
    try {
      const resource = await executeNativeWebOperation(
        (executionId) => webFetchExecute({
          url: faviconUrl,
          resourceKind: 'favicon',
          ...(chatAdmission ? { chatAdmission } : {}),
          ...(executionId ? { executionId } : {}),
        }),
        signal,
        chatAdmission,
      );
      const bytes = base64ToBytes(resource.bodyBase64);
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_FAVICON_BYTES) continue;
      const mimeType = normalizeFaviconMimeType(resource.contentType, resource.url);
      if (!mimeType) continue;
      return `data:${mimeType};base64,${resource.bodyBase64}`;
    } catch (error) {
      if (signal?.aborted) throw error;
      // Favicons are decorative. Page fetching should still succeed without one.
    }
  }
  return undefined;
}

function normalizeUrl(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return trimmed;
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function htmlToText(html: string): { title: string; content: string } {
  if (typeof window === 'undefined' || typeof DOMParser === 'undefined') {
    const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '')
      .replace(/\s+/g, ' ')
      .trim();
    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<title[\s\S]*?<\/title>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return { title, content: text };
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');

  doc.querySelectorAll('script, style, noscript').forEach((node) => node.remove());

  const title = (doc.querySelector('title')?.textContent || '').trim();
  const main = doc.querySelector('main, article, [role="main"]') || doc.body;
  const content = (main?.textContent || '')
    .replace(/\s+/g, ' ')
    .trim();

  return { title, content };
}

export async function fetchWebPage(
  inputUrl: string,
  signal?: AbortSignal,
  chatAdmission?: ChatToolAdmission,
): Promise<WebFetchResult> {
  if (signal?.aborted) throw abortReason(signal);
  const normalizedUrl = normalizeUrl(inputUrl);
  if (!normalizedUrl) {
    throw new Error('URL vide');
  }

  let parsed: URL;
  try {
    parsed = new URL(normalizedUrl);
  } catch {
    throw new Error('URL invalide');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Seuls les liens HTTP/HTTPS sont supportés');
  }
  if (!isTauriAvailable()) {
    throw new Error(
      'web_fetch nécessite le transport desktop sécurisé pour vérifier la destination réseau',
    );
  }
  const resource = await executeNativeWebOperation(
    (executionId) => webFetchExecute({
      url: normalizedUrl,
      resourceKind: 'page',
      ...(chatAdmission ? { chatAdmission } : {}),
      ...(executionId ? { executionId } : {}),
    }),
    signal,
    chatAdmission,
  );
  if (signal?.aborted) throw abortReason(signal);
  const fetchedUrl = resource.url;
  const html = new TextDecoder().decode(base64ToBytes(resource.bodyBase64));
  const { title, content } = htmlToText(html);
  const snippet = content.slice(0, 350);
  const favicon = await fetchFaviconDataUrl(fetchedUrl, html, signal, chatAdmission);
  if (signal?.aborted) throw abortReason(signal);

  return {
    url: fetchedUrl,
    title: title || extractDomain(fetchedUrl),
    snippet,
    content: content.slice(0, 12000),
    favicon,
  };
}

export default {
  fetchWebPage,
  extractDomain,
};
