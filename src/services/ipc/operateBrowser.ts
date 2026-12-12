import { invoke, listen } from '../tauriRuntimeBridge';

export interface OperateBrowserBounds {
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
  zoom: number | null;
}

export type OperateBrowserEvent =
  | { kind: 'started' | 'finished' | 'popup'; url: string }
  | { kind: 'title'; title: string }
  | { kind: 'blocked' | 'download' };

export type OperateNavigation = 'status' | 'back' | 'forward' | 'stop';
export type OperateHistory = { url: string | null; canGoBack: boolean; canGoForward: boolean };

export const syncOperateBrowser = (request: OperateBrowserSync) =>
  invoke<void>('operate_browser_sync', { ...request });

export const closeOperateBrowser = (label: string) =>
  invoke<void>('operate_browser_close', { label });

export const listenToOperateBrowserPage = (label: string, onPage: (event: OperateBrowserEvent) => void) =>
  listen<OperateBrowserEvent>(label, event => onPage(event.payload));

export const navigateOperateBrowser = (label: string, action: OperateNavigation) =>
  invoke<OperateHistory>('operate_browser_navigate', { label, action });

export const findInOperateBrowser = (label: string, query: string, backwards: boolean) =>
  invoke<boolean>('operate_browser_find', { label, query, backwards });

export const openOperateBrowserInChrome = (url: string) =>
  invoke<void>('operate_browser_open_chrome', { url });
