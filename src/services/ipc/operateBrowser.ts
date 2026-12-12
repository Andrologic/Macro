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

export type PreviewMode = 'read' | 'interact';
export type PreviewScope = { label: string; task: string; id: string };
export type PreviewAction = { kind: 'click'; reference: string } | { kind: 'scroll_up' | 'scroll_down' };
export type PreviewObservation = {
  origin: string;
  width: number;
  height: number;
  elements: Array<PreviewElement & { reference?: string }>;
};

export const grantPreview = (label: string, task: string, url: string, mode: PreviewMode) =>
  invoke<string>('operate_browser_grant', { label, task, url, mode });
export const revokePreview = (scope: PreviewScope) =>
  invoke<void>('operate_browser_revoke', { scope });
export const checkPreview = (scope: PreviewScope) =>
  invoke<void>('operate_browser_agent_check', { scope });
export const observePreview = (scope: PreviewScope) =>
  invoke<PreviewObservation>('operate_browser_observe', { scope });
export const actOnPreview = (scope: PreviewScope, action: PreviewAction) =>
  invoke<void>('operate_browser_act', { scope, action });

export type ChromeSetupAction = 'status' | 'install' | 'reveal' | 'remove';
export type ChromeSetup = { installed: boolean; directory: string };
export type ChromeScope = { id: string; task: string; label: string };
export type ChromeControl = 'confirm' | 'focus' | 'disconnect';
export type ChromeLinkEvent =
  | { kind: 'proposed'; origin: string }
  | { kind: 'selection'; tag: string; text: string }
  | { kind: 'connected' | 'closed' };

export const setupOperateChrome = (action: ChromeSetupAction) =>
  invoke<ChromeSetup>('operate_chrome_setup', { action });

export const pairOperateChrome = (scope: ChromeScope) =>
  invoke<string>('operate_chrome_pair', { ...scope });

export const controlOperateChrome = (scope: ChromeScope, action: ChromeControl) =>
  invoke<void>('operate_chrome_control', { ...scope, action });

export const listenToOperateChrome = (id: string, receive: (event: ChromeLinkEvent) => void) =>
  listen<ChromeLinkEvent>('operate-chrome-' + id, event => receive(event.payload));
