import { invoke, listen } from '../tauriRuntimeBridge';

export interface OperateBrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface OperateBrowserSync {
  label: string;
  detached: string | null;
  profile: string | null;
  bounds: OperateBrowserBounds | null;
  url: string | null;
  reload: boolean;
  zoom: number | null;
}

export type OperateBrowserEvent =
  | { kind: 'attach'; id: string }
  | { kind: 'started' | 'finished' | 'popup'; url: string }
  | { kind: 'title'; title: string }
  | { kind: 'blocked' | 'download' };

export type OperateNavigation = 'status' | 'back' | 'forward' | 'stop';
export type OperateHistory = { url: string | null; canGoBack: boolean; canGoForward: boolean };

export const syncOperateBrowser = (request: OperateBrowserSync) =>
  invoke<void>('operate_browser_sync', { ...request });

export const closeOperateBrowser = (label: string) =>
  invoke<void>('operate_browser_close', { label });

export const focusOperateBrowser = (label: string) =>
  invoke<void>('operate_browser_focus', { label });

export const listenToOperateBrowserPage = (label: string, onPage: (event: OperateBrowserEvent) => void) =>
  listen<OperateBrowserEvent>(label, event => onPage(event.payload));

export const navigateOperateBrowser = (label: string, action: OperateNavigation) =>
  invoke<OperateHistory>('operate_browser_navigate', { label, action });

export const findInOperateBrowser = (label: string, query: string, backwards: boolean) =>
  invoke<boolean>('operate_browser_find', { label, query, backwards });

export const openOperateBrowserInChrome = (url: string) =>
  invoke<void>('operate_browser_open_chrome', { url });

export type BrowserProfile = { id: string; name: string };
export type BrowserProfiles = { supported: boolean; profiles: BrowserProfile[]; inUse: string[] };
export type BrowserProfileAction = { kind: 'list' } | { kind: 'create'; name: string } | { kind: 'delete'; id: string };
export const manageBrowserProfiles = (action: BrowserProfileAction) =>
  invoke<BrowserProfiles>('operate_browser_profiles', { action });

export type PreviewArea = { x: number; y: number; w: number; h: number };
export type PreviewElement = PreviewArea & { tag: string; text: string };
export type BrowserCapture = {
  origin: string;
  png: string;
  snapshot: { width: number; height: number; elements: PreviewElement[] };
};
export const captureOperateBrowser = (label: string, url: string) =>
  invoke<BrowserCapture>('operate_browser_capture', { label, url });

export type DiagnosticKind = 'warn' | 'error' | 'exception' | 'rejection' | 'resource';
export type PreviewReport = {
  responseMs: number;
  readyMs: number;
  counts: Record<DiagnosticKind, number>;
  events: Array<{ kind: DiagnosticKind; at: number; line: number; column: number }>;
};
export const previewDiagnostics = (label: string, url: string, id: string, action: 'start' | 'read' | 'stop') =>
  invoke<PreviewReport | null>('operate_browser_diagnostics', { label, url, id, action });

export type RecordingScope = { label: string; url: string; id: string };
export type RecordingProgress = { elapsedMs: number; done: boolean };
export const recordPreview = (scope: RecordingScope, action: 'start' | 'sample' | 'discard') =>
  invoke<RecordingProgress | null>('operate_browser_record', { ...scope, action });
export const finishPreviewRecording = (scope: RecordingScope) =>
  invoke<ArrayBuffer | number[]>('operate_browser_finish_recording', { ...scope });
export const savePreviewRecording = (id: string) =>
  invoke<boolean>('operate_browser_save_recording', { id });
