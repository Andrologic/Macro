import { invoke, listen } from '../tauriRuntimeBridge';

interface OperateBrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface OperateBrowserSync {
  label: string;
  bounds: OperateBrowserBounds | null;
  url: string | null;
  reload: boolean;
}

export const syncOperateBrowser = (request: OperateBrowserSync) =>
  invoke<void>('operate_browser_sync', { ...request });

export const closeOperateBrowser = (label: string) =>
  invoke<void>('operate_browser_close', { label });

export const listenToOperateBrowserPage = (label: string, onPage: (url: string) => void) =>
  listen<string>(label, event => onPage(event.payload));
