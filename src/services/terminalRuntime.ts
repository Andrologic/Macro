import { Terminal, type ITerminalOptions } from 'xterm';
import { FitAddon } from 'xterm-addon-fit';
import { createLifecycleScope, type LifecycleScope } from './lifecycleScope';
import type { TerminalLifecyclePort } from './terminalLifecycle';
import { terminalRenderingLifecycle } from './terminalRenderingLifecycle';
import type { Theme } from '../types/theme';
import { openExternalUrl } from './externalUrlOpener';
import {
  findTerminalSearchMatches,
  getNextTerminalSearchIndex,
  selectTerminalSearchMatch,
  type TerminalSearchDirection,
  type TerminalSearchResult,
} from './terminalSearch';
import { createTerminalUrlLinkProvider, terminalPreviewAddress } from './terminalLinks';
import { buildTerminalTheme, getTerminalThemeSignature } from './terminalTheme';

const FIT_RETRY_LIMIT = 8;
const FIT_RETRY_DELAY_MS = 24;
const MAX_DETACHED_RUNTIME_SESSIONS = 6;

type WriteOperation =
  | { type: 'write'; data: string }
  | { type: 'reset'; snapshot: string };
type SnapshotSyncResult = 'none' | 'write' | 'reset';

type RuntimeHandlers = {
  onInput: (input: string) => void;
  onResize: (cols: number, rows: number) => void;
  onClear?: () => void;
  onPreview?: (url: string) => void;
};

type RuntimeSession = {
  scope: LifecycleScope;
  tabId: string;
  terminal: Terminal;
  fitAddon: FitAddon;
  mount: HTMLDivElement;
  host: HTMLDivElement | null;
  isOpened: boolean;
  resizeObserver: ResizeObserver | null;
  lastSnapshot: string;
  lastReportedSize: { cols: number; rows: number } | null;
  hasLiveSession: boolean;
  handlers: RuntimeHandlers;
  writeQueue: WriteOperation[];
  writeFrameId: number | null;
  fitFrameId: number | null;
  fitRetryTimeoutId: number | null;
  lastTouchedAt: number;
  themeSignature: string;
  lastFitFailureKey: string | null;
  windowResizeListener: () => void;
  visibilityChangeListener: () => void;
};

export interface TerminalRuntimeAttachParams extends RuntimeHandlers {
  tabId: string;
  hostElement: HTMLDivElement;
  snapshot: string;
  hasLiveSession: boolean;
  theme?: Theme | null;
}

export interface TerminalRuntimeSyncParams extends RuntimeHandlers {
  tabId: string;
  snapshot: string;
  hasLiveSession: boolean;
  theme?: Theme | null;
}


const getTerminalFitBlocker = (terminal: Terminal, container: HTMLDivElement): string | null => {
  if (!container.isConnected) {
    return 'host_disconnected';
  }

  if (container.clientWidth <= 0 || container.clientHeight <= 0) {
    return 'host_zero_size';
  }

  const core = terminal as Terminal & {
    _core?: {
      _renderService?: {
        hasRenderer?: () => boolean;
        _renderer?: { value?: unknown };
      };
    };
  };
  const renderService = core._core?._renderService;

  if (!renderService) {
    return 'renderer_unavailable';
  }

  if (typeof renderService.hasRenderer === 'function') {
    return renderService.hasRenderer() ? null : 'renderer_not_ready';
  }

  return renderService._renderer?.value ? null : 'renderer_not_ready';
};

const getWindowsPtyOptions = (): { backend: 'conpty' } | undefined => {
  if (typeof navigator === 'undefined') {
    return undefined;
  }

  const platformHint = (
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ||
    navigator.platform ||
    navigator.userAgent
  ).toLowerCase();

  return platformHint.includes('win') ? { backend: 'conpty' } : undefined;
};

const buildTerminalOptions = (
  hasLiveSession: boolean,
  theme: Theme | null | undefined,
  openLink: (url: string) => void,
): ITerminalOptions => {
  const terminalOptions: ITerminalOptions & { rescaleOverlappingGlyphs?: boolean } = {
    fontFamily: 'JetBrains Mono, monospace',
    fontSize: 12,
    lineHeight: 1.2,
    cursorBlink: true,
    cursorInactiveStyle: 'outline',
    disableStdin: !hasLiveSession,
    allowTransparency: false,
    customGlyphs: true,
    rescaleOverlappingGlyphs: true,
    minimumContrastRatio: 4.5,
    smoothScrollDuration: 0,
    windowsPty: getWindowsPtyOptions(),
    linkHandler: {
      allowNonHttpProtocols: false,
      activate: (event, text) => {
        if (event.button !== 0) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        openLink(text);
      },
    },
    theme: buildTerminalTheme(theme),
  };

  return terminalOptions as ITerminalOptions;
};

const applyTerminalTheme = (session: RuntimeSession, theme?: Theme | null): boolean => {
  const signature = getTerminalThemeSignature(theme);
  if (session.themeSignature === signature) {
    return false;
  }

  session.terminal.options.theme = buildTerminalTheme(theme);
  session.themeSignature = signature;
  return true;
};

const clearFitTimers = (session: RuntimeSession) => {
  if (session.fitFrameId !== null) {
    window.cancelAnimationFrame(session.fitFrameId);
    session.fitFrameId = null;
  }
  if (session.fitRetryTimeoutId !== null) {
    window.clearTimeout(session.fitRetryTimeoutId);
    session.fitRetryTimeoutId = null;
  }
};

const clearWriteTimers = (session: RuntimeSession) => {
  if (session.writeFrameId !== null) {
    window.cancelAnimationFrame(session.writeFrameId);
    session.writeFrameId = null;
  }
};

const refreshTerminal = (session: RuntimeSession) => {
  if (!session.scope.isActive() || !session.isOpened || session.terminal.rows <= 0) {
    return;
  }

  try {
    session.terminal.refresh(0, session.terminal.rows - 1);
  } catch {
    // xterm can briefly reject refreshes while its renderer is being recreated.
  }
};

const writeAndRefresh = (session: RuntimeSession, data: string) => {
  if (!data) {
    refreshTerminal(session);
    return;
  }

  session.terminal.write(data, () => {
    refreshTerminal(session);
  });
};

const flushWriteQueue = (session: RuntimeSession) => {
  session.writeFrameId = null;
  if (!session.scope.isActive() || !session.isOpened || session.writeQueue.length === 0) {
    return;
  }

  const operations = session.writeQueue.splice(0, session.writeQueue.length);
  let resetSnapshot: string | null = null;
  let bufferedWrite = '';
  for (const operation of operations) {
    if (operation.type === 'reset') {
      resetSnapshot = operation.snapshot;
      bufferedWrite = '';
      continue;
    }

    bufferedWrite += operation.data;
  }

  if (resetSnapshot !== null) {
    session.terminal.reset();
    session.terminal.clear();
    writeAndRefresh(session, resetSnapshot + bufferedWrite);
    return;
  }

  if (bufferedWrite) {
    writeAndRefresh(session, bufferedWrite);
  }
};

const scheduleWriteFlush = (session: RuntimeSession) => {
  if (!session.scope.isActive() || !session.isOpened || session.writeFrameId !== null) {
    return;
  }

  session.writeFrameId = window.requestAnimationFrame(() => {
    flushWriteQueue(session);
  });
};

const queueWriteOperation = (session: RuntimeSession, operation: WriteOperation) => {
  session.writeQueue.push(operation);
  session.lastTouchedAt = Date.now();
  scheduleWriteFlush(session);
};

const logFitFailure = (session: RuntimeSession, reason: string) => {
  if (!import.meta.env?.DEV) {
    return;
  }

  const host = session.host;
  const key = `${reason}:${host?.clientWidth ?? 0}x${host?.clientHeight ?? 0}`;
  if (session.lastFitFailureKey === key) {
    return;
  }

  session.lastFitFailureKey = key;
  console.debug('[terminal_runtime_fit_skipped]', {
    tabId: session.tabId,
    reason,
    hostWidth: host?.clientWidth ?? 0,
    hostHeight: host?.clientHeight ?? 0,
  });
};

const scheduleFit = (session: RuntimeSession, attempt = 0) => {
  if (!session.scope.isActive() || !session.host) {
    return;
  }

  clearFitTimers(session);
  session.fitFrameId = window.requestAnimationFrame(() => {
    session.fitFrameId = null;

    if (!session.scope.isActive() || !session.host) {
      return;
    }

    const fitBlocker = getTerminalFitBlocker(session.terminal, session.host);
    if (fitBlocker) {
      if (session.scope.isActive() && attempt < FIT_RETRY_LIMIT) {
        session.fitRetryTimeoutId = window.setTimeout(
          () => scheduleFit(session, attempt + 1),
          FIT_RETRY_DELAY_MS
        );
      } else {
        logFitFailure(session, fitBlocker);
      }
      return;
    }

    try {
      session.fitAddon.fit();
      if (session.hasLiveSession && session.terminal.cols > 0 && session.terminal.rows > 0) {
        const nextSize = {
          cols: session.terminal.cols,
          rows: session.terminal.rows,
        };
        const sizeChanged =
          !session.lastReportedSize ||
          session.lastReportedSize.cols !== nextSize.cols ||
          session.lastReportedSize.rows !== nextSize.rows;
        if (sizeChanged) {
          session.lastReportedSize = nextSize;
          session.handlers.onResize(nextSize.cols, nextSize.rows);
        }
      }
      session.lastFitFailureKey = null;
      refreshTerminal(session);
    } catch {
      if (session.scope.isActive() && attempt < FIT_RETRY_LIMIT) {
        session.fitRetryTimeoutId = window.setTimeout(
          () => scheduleFit(session, attempt + 1),
          FIT_RETRY_DELAY_MS
        );
      } else {
        logFitFailure(session, 'fit_failed');
      }
    }
  });
};

const disconnectResizeObserver = (session: RuntimeSession) => {
  session.resizeObserver?.disconnect();
  session.resizeObserver = null;
};

const connectResizeObserver = (session: RuntimeSession, hostElement: HTMLDivElement) => {
  disconnectResizeObserver(session);
  const resizeObserver = new ResizeObserver(() => {
    scheduleFit(session);
  });
  session.resizeObserver = resizeObserver;
  resizeObserver.observe(hostElement);
};

const syncSnapshot = (session: RuntimeSession, snapshot: string): SnapshotSyncResult => {
  if (snapshot === session.lastSnapshot) {
    return 'none';
  }

  let result: SnapshotSyncResult = 'none';
  if (snapshot.startsWith(session.lastSnapshot)) {
    const delta = snapshot.slice(session.lastSnapshot.length);
    if (delta) {
      queueWriteOperation(session, { type: 'write', data: delta });
      result = 'write';
    }
  } else {
    queueWriteOperation(session, { type: 'reset', snapshot });
    result = 'reset';
  }

  session.lastSnapshot = snapshot;
  return result;
};

const updateSessionState = (
  session: RuntimeSession,
  params: TerminalRuntimeSyncParams,
  options: { syncSnapshot?: boolean } = {}
): { themeChanged: boolean; becameLive: boolean; snapshotResult: SnapshotSyncResult } => {
  session.handlers = {
    onInput: params.onInput,
    onResize: params.onResize,
    onClear: params.onClear,
    onPreview: params.onPreview,
  };
  const becameLive = params.hasLiveSession && !session.hasLiveSession;
  if (becameLive) session.lastReportedSize = null;
  session.hasLiveSession = params.hasLiveSession;
  session.terminal.options.disableStdin = !params.hasLiveSession;
  const themeChanged = applyTerminalTheme(session, params.theme);
  const snapshotResult =
    options.syncSnapshot === false ? 'none' : syncSnapshot(session, params.snapshot);
  session.lastTouchedAt = Date.now();
  return { themeChanged, becameLive, snapshotResult };
};

const ensureTerminalOpened = (session: RuntimeSession) => {
  if (session.isOpened) {
    return;
  }

  session.terminal.open(session.mount);
  session.isOpened = true;
  scheduleWriteFlush(session);
};

const createRuntimeSession = (tabId: string): RuntimeSession => {
  const mount = document.createElement('div');
  mount.className = 'macro-terminal-runtime';
  mount.style.height = '100%';
  mount.style.width = '100%';

  const scope = createLifecycleScope();
  try {
    let session: RuntimeSession;
    const openLink = (url: string) => {
      if (!scope.isActive() || !session?.host) return;
      const preview = terminalPreviewAddress(url);
      if (preview && session.handlers.onPreview) session.handlers.onPreview(preview);
      else void openExternalUrl(url).catch(() => console.warn('Failed to open terminal URL'));
    };
    const terminal = new Terminal(buildTerminalOptions(false, undefined, openLink));
    scope.own(() => terminal.dispose());
    const fitAddon = new FitAddon();
    // xterm owns a successfully loaded addon, including its disposal.
    try { terminal.loadAddon(fitAddon); }
    catch (error) { fitAddon.dispose(); throw error; }
    const linkProviderDisposable = terminal.registerLinkProvider(
      createTerminalUrlLinkProvider(terminal, openLink)
    );

    scope.own(() => linkProviderDisposable.dispose());

    session = {
      scope,
      tabId,
      terminal,
      fitAddon,
      mount,
      host: null,
      isOpened: false,
      resizeObserver: null,
      lastSnapshot: '',
      lastReportedSize: null,
      hasLiveSession: false,
      handlers: {
        onInput: () => undefined,
        onResize: () => undefined,
      },
      writeQueue: [],
      writeFrameId: null,
      fitFrameId: null,
      fitRetryTimeoutId: null,
      lastTouchedAt: Date.now(),
      themeSignature: getTerminalThemeSignature(),
      lastFitFailureKey: null,
      windowResizeListener: () => {
        scheduleFit(session);
      },
      visibilityChangeListener: () => {
        scheduleFit(session);
      },
    };

    scope.own(() => session.mount.remove());
    scope.own(() => disconnectResizeObserver(session));
    scope.own(() => clearFitTimers(session));
    scope.own(() => clearWriteTimers(session));
    const inputSubscription = terminal.onData((data) => {
      if (scope.isActive() && session.host && session.hasLiveSession) {
        if (data === '\x0c' && session.handlers.onClear) {
          session.handlers.onClear();
          return;
        }
        session.handlers.onInput(data);
      }
    });
    scope.own(() => inputSubscription.dispose());
    window.addEventListener('resize', session.windowResizeListener);
    scope.own(() => window.removeEventListener('resize', session.windowResizeListener));
    document.addEventListener('visibilitychange', session.visibilityChangeListener);
    scope.own(() => document.removeEventListener('visibilitychange', session.visibilityChangeListener));
    void document.fonts?.ready
      .then(() => {
        scheduleFit(session);
        refreshTerminal(session);
      })
      .catch(() => undefined);

    return session;
  } catch (error) {
    try { scope.stop(); } catch (cleanupError) { console.warn('Terminal acquisition cleanup failed:', cleanupError); }
    throw error;
  }
};

const destroyRuntimeSession = (session: RuntimeSession) => {
  if (!session.scope.isActive()) return;
  // Invalidate callbacks before disposing any xterm-owned resource.
  session.isOpened = false;
  session.hasLiveSession = false;
  session.writeQueue = [];
  session.handlers = { onInput: () => undefined, onResize: () => undefined };
  session.host = null;
  try { session.scope.stop(); }
  catch (error) { console.warn('Terminal rendering cleanup failed:', error); }
};

export const createTerminalRuntime = (acquire?: (renderer: TerminalLifecyclePort) => boolean) => {
  const runtimeSessions = new Map<string, RuntimeSession>();

  const pruneDetachedSessions = () => {
    const detachedSessions = [...runtimeSessions.values()]
      .filter((session) => session.host === null)
      .sort((left, right) => left.lastTouchedAt - right.lastTouchedAt);

    while (
      detachedSessions.length > MAX_DETACHED_RUNTIME_SESSIONS
    ) {
      const session = detachedSessions.shift();
      if (!session) {
        break;
      }
      runtimeSessions.delete(session.tabId);
      destroyRuntimeSession(session);
    }
  };

  const getOrCreateRuntimeSession = (tabId: string): RuntimeSession => {
    const existing = runtimeSessions.get(tabId);
    if (existing) {
      existing.lastTouchedAt = Date.now();
      return existing;
    }

    const session = createRuntimeSession(tabId);
    runtimeSessions.set(tabId, session);
    return session;
  };

  const runtime = {
    attachTab(params: TerminalRuntimeAttachParams) {
      if (acquire && !acquire(runtime)) return;
      const session = getOrCreateRuntimeSession(params.tabId);
      try {
        updateSessionState(session, params, { syncSnapshot: false });

        if (session.host !== params.hostElement) {
          if (session.host && session.mount.parentElement === session.host) {
            session.host.replaceChildren();
          }
          params.hostElement.replaceChildren(session.mount);
          session.host = params.hostElement;
          connectResizeObserver(session, params.hostElement);
        }

        ensureTerminalOpened(session);
        scheduleFit(session);
        syncSnapshot(session, params.snapshot);
        session.terminal.focus();
      } catch (error) {
        runtimeSessions.delete(params.tabId);
        destroyRuntimeSession(session);
        throw error;
      }
    },

    detachTab(tabId: string, hostElement?: HTMLDivElement | null) {
      const session = runtimeSessions.get(tabId);
      if (!session) {
        return;
      }

      if (hostElement && session.host !== hostElement) {
        return;
      }

      if (session.host && session.mount.parentElement === session.host) {
        session.host.replaceChildren();
      }
      session.host = null;
      session.handlers = { onInput: () => undefined, onResize: () => undefined };
      disconnectResizeObserver(session);
      clearFitTimers(session);
      session.lastTouchedAt = Date.now();
      pruneDetachedSessions();
    },

    syncTab(params: TerminalRuntimeSyncParams) {
      const session = runtimeSessions.get(params.tabId);
      if (!session) {
        return;
      }

      const previousSnapshot = session.lastSnapshot;
      const { themeChanged, becameLive } = updateSessionState(session, params, { syncSnapshot: false });
      const willResetSnapshot =
        params.snapshot !== previousSnapshot && !params.snapshot.startsWith(previousSnapshot);
      if (becameLive || themeChanged || willResetSnapshot) {
        scheduleFit(session);
      }
      syncSnapshot(session, params.snapshot);
    },

    setTheme(theme?: Theme | null) {
      for (const session of runtimeSessions.values()) {
        if (applyTerminalTheme(session, theme)) {
          scheduleFit(session);
        }
      }
    },

    focusTab(tabId: string) {
      const session = runtimeSessions.get(tabId);
      if (!session) {
        return;
      }

      session.lastTouchedAt = Date.now();
      if (session.isOpened) {
        session.terminal.focus();
      }
    },

    resizeTab(tabId: string) {
      const session = runtimeSessions.get(tabId);
      if (!session) {
        return;
      }

      scheduleFit(session);
    },

    searchTab(
      tabId: string,
      query: string,
      direction: TerminalSearchDirection = 'next',
      currentIndex?: number | null,
      options?: { focusTerminal?: boolean }
    ): TerminalSearchResult {
      const session = runtimeSessions.get(tabId);
      if (!session || !query.trim()) {
        session?.terminal.clearSelection();
        return { matchIndex: -1, matchCount: 0 };
      }

      const matches = findTerminalSearchMatches(session.terminal, query);
      const nextIndex = getNextTerminalSearchIndex(matches.length, currentIndex, direction);
      if (nextIndex === null) {
        session.terminal.clearSelection();
        return { matchIndex: -1, matchCount: 0 };
      }

      selectTerminalSearchMatch(session.terminal, matches[nextIndex], options?.focusTerminal ?? true);
      session.lastTouchedAt = Date.now();
      return {
        matchIndex: nextIndex,
        matchCount: matches.length,
      };
    },

    clearSearch(tabId: string) {
      const session = runtimeSessions.get(tabId);
      if (!session) {
        return;
      }

      session.terminal.clearSelection();
      session.terminal.focus();
    },

    disposeAll() {
      const sessions = [...runtimeSessions.values()];
      runtimeSessions.clear();
      for (const session of sessions) destroyRuntimeSession(session);
    },

    disposeTab(tabId: string) {
      const session = runtimeSessions.get(tabId);
      if (!session) {
        return;
      }

      runtimeSessions.delete(tabId);
      destroyRuntimeSession(session);
    },
  };
  return runtime;
};

export const terminalRuntime = createTerminalRuntime(terminalRenderingLifecycle.acquire);
export default terminalRuntime;
