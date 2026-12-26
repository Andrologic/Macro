import { create } from 'zustand';
import { createLifecycleScope, LifecycleStoppedError, type LifecycleContext } from '../services/lifecycleScope';
import { listen, type UnlistenFn } from '../services/tauriRuntimeBridge';
import * as tauriIpc from '../services/tauriIpc';
import { isSelectedRun, runTerminalTaskId, type RunTerminalTarget } from '../services/runTerminal';
import { loadPreference, PREF_KEYS, savePreference } from '../services/preferences';
import { buildTerminalDisplayMetadata } from '../services/terminalDisplayMetadata';
import type { TerminalLifecyclePort } from '../services/terminalLifecycle';

const DEFAULT_PANEL_HEIGHT = 280;
const MIN_PANEL_HEIGHT = 180;
const MAX_PANEL_HEIGHT = 520;
const DB_READY_RETRIES = 30;
const DB_READY_DELAY_MS = 200;

export interface TerminalTab {
  id: string;
  kind: 'manual' | 'task';
  purpose: 'manual' | 'task_command' | 'worktree_setup';
  taskId: string | null;
  projectId: string;
  projectName: string;
  mountName: string;
  workspacePath: string;
  cwd: string;
  title: string;
  status: string;
  snapshot: string;
  lastCommand: string | null;
  lastExitCode: number | null;
  hasLiveSession: boolean;
  isRestored: boolean;
  outputSequence: number;
  generation?: number;
  hasUnreadOutput: boolean;
  createdAt: string;
  updatedAt: string;
}

interface TerminalVisibilityState {
  tabs: Record<string, TerminalTab>;
  tabOrder: string[];
  panelOpen: boolean;
  activeTabId: string | null;
}

interface TerminalStore extends TerminalVisibilityState {
  panelHeight: number;
  setPanelHeight: (height: number) => void;
  setLifecyclePort: (port: TerminalLifecyclePort) => void;
  openRunTab: (target: RunTerminalTarget) => Promise<TerminalTab>;
  reconnectTab: (tabId: string) => Promise<TerminalTab>;
  writeInput: (tabId: string, input: string) => Promise<void>;
  resizeTab: (tabId: string, cols: number, rows: number) => Promise<void>;
  clearTab: (tabId: string) => Promise<TerminalTab>;
  initialized: boolean;
  initializing: boolean;
  sessions: Record<string, tauriIpc.TerminalSessionDto>;
  lastSessionIdByProjectId: Record<string, string>;
  upsertSession: (session: tauriIpc.TerminalSessionDto) => tauriIpc.TerminalSessionDto;
  createSession: (params: {
    chatAdmission?: import('../services/ipc/chatAdmission').ChatToolAdmission;
    cwd?: string | null;
  }) => Promise<tauriIpc.TerminalSessionDto>;
  runCommand: (params: {
    chatAdmission?: import('../services/ipc/chatAdmission').ChatToolAdmission;
    sessionId: string;
    command: string;
    timeoutMs?: number | null;
    executionId?: string | null;
  }) => Promise<tauriIpc.TerminalSessionDto>;
  readSession: (sessionId: string) => Promise<tauriIpc.TerminalSessionDto>;
  killSession: (
    sessionId: string,
    executionId?: string | null,
    chatAdmission?: import('../services/ipc/chatAdmission').ChatToolAdmission,
  ) => Promise<tauriIpc.TerminalSessionDto>;
  initialize: (context?: LifecycleContext) => Promise<void>;
  startRuntime: (context?: LifecycleContext) => Promise<void>;
  stopRuntime: () => Promise<void>;
  setPanelOpen: (open: boolean) => void;
  activateTab: (tabId: string) => void;
  closeTab: (tabId: string) => Promise<void>;
}

const clampPanelHeight = (height: number): number =>
  Math.max(MIN_PANEL_HEIGHT, Math.min(MAX_PANEL_HEIGHT, Math.round(height)));

const mapTabDto = (
  dto: tauriIpc.TerminalTabDto,
  existing?: TerminalTab | null
): TerminalTab => {
  const generation = dto.generation ?? 0;
  if (existing && generation < (existing.generation ?? 0)) {
    return existing;
  }
  const isNewerGeneration = Boolean(existing) && generation > (existing!.generation ?? 0);
  const outputSequence = dto.output_sequence ?? 0;
  const existingSequence = existing?.outputSequence ?? 0;
  const keepExistingSnapshot =
    Boolean(existing) && !isNewerGeneration && outputSequence < existingSequence;

  return {
    id: dto.id,
    kind: dto.kind === 'manual' ? 'manual' : 'task',
    purpose:
      dto.kind === 'worktree_setup'
        ? 'worktree_setup'
        : dto.kind === 'task'
          ? 'task_command'
          : 'manual',
    taskId: dto.task_id ?? null,
    projectId: dto.project_id,
    projectName: dto.project_name,
    mountName: dto.mount_name,
    workspacePath: dto.workspace_path,
    cwd: dto.cwd,
    title: dto.title,
    status: dto.status,
    snapshot: keepExistingSnapshot ? existing!.snapshot : dto.snapshot,
    lastCommand: dto.last_command ?? null,
    lastExitCode: dto.last_exit_code ?? null,
    hasLiveSession: dto.has_live_session,
    isRestored: dto.is_restored,
    outputSequence: isNewerGeneration ? outputSequence : Math.max(outputSequence, existingSequence),
    generation,
    hasUnreadOutput: existing?.hasUnreadOutput ?? false,
    createdAt: dto.created_at,
    updatedAt: keepExistingSnapshot ? existing!.updatedAt : dto.updated_at,
  };
};

const isFailedTerminalStatus = (status: string): boolean =>
  status === 'failed' || status === 'error';

const hasFailedTerminalExitCode = (exitCode: number | null): boolean =>
  typeof exitCode === 'number' && exitCode !== 0;

export const isVisibleTerminalTab = (
  tab: Pick<TerminalTab, 'purpose' | 'status' | 'lastExitCode'>
): boolean =>
  tab.purpose !== 'worktree_setup' ||
  tab.status === 'closed' ||
  isFailedTerminalStatus(tab.status) ||
  hasFailedTerminalExitCode(tab.lastExitCode);

const syncTabOrder = (
  currentOrder: string[],
  tabs: Record<string, TerminalTab>,
  appendedTabId?: string
): string[] => {
  const nextOrder = currentOrder.filter((tabId) => Boolean(tabs[tabId]));

  if (appendedTabId && tabs[appendedTabId] && !nextOrder.includes(appendedTabId)) {
    nextOrder.push(appendedTabId);
  }

  Object.keys(tabs).forEach((tabId) => {
    if (!nextOrder.includes(tabId)) {
      nextOrder.push(tabId);
    }
  });

  return nextOrder;
};

const buildInitialTabOrder = (
  tabDtos: tauriIpc.TerminalTabDto[],
  tabs: Record<string, TerminalTab>
): string[] =>
  syncTabOrder(
    tabDtos.map((dto) => dto.id),
    tabs
  );

export const createTerminalStore = () => create<TerminalStore>((set, get) => {
  let lifecyclePort: TerminalLifecyclePort | undefined;
  let runtimeEpoch = 0;
  let runtimeActive = true;
  let acquisitionScope = createLifecycleScope();
  const persistActiveTabId = (tabId: string | null) => {
    void acquisitionScope.track(savePreference(PREF_KEYS.TERMINAL_ACTIVE_TAB_ID, tabId)).catch(() => undefined);
  };

  let stopPromise: Promise<void> = Promise.resolve();
  let runtimeContext: LifecycleContext | undefined;
  let releaseContext: (() => void) | undefined;
  // IDs are never reused. Keep closure tombstones across frontend restarts.
  const blockedTabs = new Set<string>();
  const closedTabs = new Set<string>();
  const closingTabs = new Map<string, Promise<void>>();
  const openingTabs = new Map<string, Promise<TerminalTab>>();
  const listenerCleanups = new Set<() => void>();
  const captureRuntime = () => {
    const epoch = runtimeEpoch;
    const context = runtimeContext;
    return () => runtimeActive && epoch === runtimeEpoch && (context?.isActive() ?? true);
  };
  const assertCurrent = (current: () => boolean, tabId?: string) => {
    if (!current() || (tabId && blockedTabs.has(tabId))) {
      throw new LifecycleStoppedError();
    }
  };
  let initializePromise: Promise<void> | null = null;
  let initialTerminalEvents: Array<() => void> | null = null;
  let pendingOutputEvents: Record<string, tauriIpc.TerminalOutputEvent> = {};
  let outputFlushTimer: number | null = null;

  const upsertTab = (nextTab: TerminalTab, options?: { activate?: boolean; openPanel?: boolean }) => {
    if (!runtimeActive || blockedTabs.has(nextTab.id)) return;
    set((state) => {
      const existing = state.tabs[nextTab.id];
      if (existing && (nextTab.generation ?? 0) < (existing.generation ?? 0)) {
        nextTab = existing;
      }
      const panelOpen = options?.openPanel ?? state.panelOpen;
      const hasUnreadOutput =
        options?.activate || (panelOpen && state.activeTabId === nextTab.id)
          ? false
          : existing?.hasUnreadOutput ?? nextTab.hasUnreadOutput;
      const tabs = {
        ...state.tabs,
        [nextTab.id]: {
          ...nextTab,
          hasUnreadOutput,
        },
      };
      const tabOrder = syncTabOrder(state.tabOrder, tabs, existing ? undefined : nextTab.id);
      const activeTabId =
        options?.activate
          ? nextTab.id
          : state.activeTabId && tabs[state.activeTabId]
            ? state.activeTabId
            : tabOrder[0] ?? null;
      return { tabs, tabOrder, panelOpen, activeTabId };
    });
    if (options?.activate) {
      persistActiveTabId(nextTab.id);
    }
  };

  const removeTabLocally = (tabId: string) => {
    if (!get().tabs[tabId]) return;
    let nextActiveTabId: string | null = null;

    set((state) => {
      if (!state.tabs[tabId]) {
        return state;
      }

      const { [tabId]: _removed, ...tabs } = state.tabs;
      const tabOrder = syncTabOrder(state.tabOrder, tabs);
      nextActiveTabId = state.activeTabId && tabs[state.activeTabId] ? state.activeTabId : tabOrder[0] ?? null;

      return {
        tabs,
        tabOrder,
        panelOpen: tabOrder.length > 0 ? state.panelOpen : false,
        activeTabId: nextActiveTabId,
      };
    });

    persistActiveTabId(nextActiveTabId);
  };

  const finalizeClosedTab = (tabId: string) => {
    lifecyclePort?.disposeTab(tabId);
    if (closedTabs.has(tabId)) return;
    closedTabs.add(tabId);
    blockedTabs.add(tabId);
    delete pendingOutputEvents[tabId];
    removeTabLocally(tabId);
  };

  const loadTabsWithRetry = async (current: () => boolean): Promise<tauriIpc.TerminalTabDto[]> => {
    if (!tauriIpc.isTauriAvailable()) {
      return [];
    }

    for (let attempt = 0; attempt < DB_READY_RETRIES; attempt += 1) {
      try {
        assertCurrent(current);
        return await acquisitionScope.track(tauriIpc.terminalListTabs());
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!message.includes('Database not initialized') || attempt === DB_READY_RETRIES - 1) {
          throw error;
        }
        assertCurrent(current);
        await new Promise<void>((resolve) => {
          const timer = globalThis.setTimeout(() => release(), DB_READY_DELAY_MS);
          const release = acquisitionScope.own(() => { globalThis.clearTimeout(timer); resolve(); });
        });
      }
    }

    return [];
  };

  const registerListeners = async (current: () => boolean) => {
    if (!tauriIpc.isTauriAvailable() || listenerCleanups.size > 0) {
      return;
    }

    let active = true;
    const acquired = new Set<UnlistenFn>();
    const cleanup = () => {
      if (!active) return;
      active = false;
      if (current()) {
        if (outputFlushTimer !== null) globalThis.clearTimeout(outputFlushTimer);
        outputFlushTimer = null;
        pendingOutputEvents = {};
      }
      listenerCleanups.delete(cleanup);
      for (const unlisten of acquired) {
        acquired.delete(unlisten);
        try { unlisten(); } catch (error) { console.warn('Terminal listener cleanup failed:', error); }
      }
    };
    listenerCleanups.add(cleanup);
    const isCurrent = () => active && current();
    const registrationsScope = acquisitionScope;
    const subscribe = <T>(name: string, handler: (event: { payload: T }) => void) =>
      registrationsScope.track(Promise.resolve().then(() => {
        if (!isCurrent()) return;
        return listen<T>(name, (event) => {
          if (!isCurrent()) return;
          const dispatch = () => { if (isCurrent()) handler(event); };
          if (initialTerminalEvents) initialTerminalEvents.push(dispatch);
          else dispatch();
        }).then((unlisten) => {
          if (isCurrent()) acquired.add(unlisten);
          else unlisten();
        });
      }).catch((error) => {
        cleanup();
        throw error;
      }));

    const flushPendingOutputEvents = () => {
      if (!isCurrent()) return;
      outputFlushTimer = null;
      const queuedEvents = Object.values(pendingOutputEvents);
      pendingOutputEvents = {};

      if (queuedEvents.length === 0) {
        return;
      }

      set((state) => {
        let tabs = state.tabs;
        let changed = false;

        queuedEvents.forEach((payload) => {
          const existing = tabs[payload.tab_id];
          if (!existing || blockedTabs.has(payload.tab_id)) {
            return;
          }
          const payloadGeneration = payload.generation ?? (existing.generation ?? 0);
          const isNewerGeneration = payloadGeneration > (existing.generation ?? 0);
          if (payloadGeneration < (existing.generation ?? 0)) {
            return;
          }
          if (!isNewerGeneration && (payload.sequence ?? 0) < existing.outputSequence) {
            return;
          }

          if (!changed) {
            tabs = { ...tabs };
            changed = true;
          }

          tabs[existing.id] = {
            ...existing,
            snapshot: payload.snapshot,
            generation: payloadGeneration,
            outputSequence: isNewerGeneration
              ? payload.sequence ?? 0
              : Math.max(payload.sequence ?? 0, existing.outputSequence),
            updatedAt: payload.updated_at,
            hasUnreadOutput: !(state.panelOpen && state.activeTabId === existing.id),
          };
        });

        if (!changed) {
          return state;
        }

        return { tabs };
      });
    };

    const queueOutputEvent = (payload: tauriIpc.TerminalOutputEvent) => {
      if (blockedTabs.has(payload.tab_id)) return;
      const existing = pendingOutputEvents[payload.tab_id];
      const currentGeneration = get().tabs[payload.tab_id]?.generation ?? 0;
      const generation = payload.generation ?? currentGeneration;
      const queuedGeneration = existing?.generation ?? currentGeneration;
      if (
        !existing ||
        generation > queuedGeneration ||
        (generation === queuedGeneration && (payload.sequence ?? 0) >= (existing.sequence ?? 0))
      ) {
        // Legacy events inherit the generation at receipt, never at a later flush.
        pendingOutputEvents[payload.tab_id] = { ...payload, generation };
      }

      if (outputFlushTimer !== null) {
        return;
      }

      if (typeof window === 'undefined') {
        flushPendingOutputEvents();
        return;
      }

      outputFlushTimer = window.setTimeout(() => {
        flushPendingOutputEvents();
      }, 16);
    };

    const registrations = await Promise.allSettled([
      subscribe<tauriIpc.TerminalOutputEvent>('terminal:output', (event) => {
        queueOutputEvent(event.payload);
      }),
      subscribe<tauriIpc.TerminalTabDto>('terminal:tab', (event) => {
        if (blockedTabs.has(event.payload.id)) return;
        const existing = get().tabs[event.payload.id];
        const nextTab = mapTabDto(event.payload, existing);
        upsertTab(nextTab, {});
      }),
      subscribe<{ tab_id: string }>('terminal:closed', (event) => {
        finalizeClosedTab(event.payload.tab_id);
      }),
    ]);
    const failure = registrations.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') {
      cleanup();
      throw failure.reason;
    }
  };

  return {
    panelHeight: DEFAULT_PANEL_HEIGHT,
    setLifecyclePort: port => { lifecyclePort = port; },
    initialized: false,
    initializing: false,
    sessions: {},
    lastSessionIdByProjectId: {},
    tabs: {},
    tabOrder: [],
    panelOpen: false,
    activeTabId: null,

    upsertSession: (session) => {
      if (!runtimeActive) return session;
      set((state) => {
        const lastSessionIdByProjectId = session.project_id
          ? {
              ...state.lastSessionIdByProjectId,
              [session.project_id]: session.id,
            }
          : state.lastSessionIdByProjectId;
        return {
          sessions: {
            ...state.sessions,
            [session.id]: session,
          },
          lastSessionIdByProjectId,
        };
      });
      return session;
    },

    createSession: async ({ cwd, chatAdmission }) => {
      const current = captureRuntime();
      assertCurrent(current);
      const session = await acquisitionScope.track(tauriIpc.terminalCreateSession({ chatAdmission,
        projectId: null,
        cwd: cwd ?? null,
      }));
      return current() ? get().upsertSession(session) : session;
    },

    runCommand: async ({ sessionId, command, timeoutMs, executionId, chatAdmission }) => {
      const current = captureRuntime();
      assertCurrent(current);
      const session = await acquisitionScope.track(tauriIpc.terminalRun({ chatAdmission,
        sessionId,
        command,
        timeoutMs: timeoutMs ?? null,
        executionId: executionId ?? null,
      }));
      return current() ? get().upsertSession(session) : session;
    },

    readSession: async (sessionId) => {
      const current = captureRuntime();
      assertCurrent(current);
      const session = await acquisitionScope.track(tauriIpc.terminalRead(sessionId));
      return current() ? get().upsertSession(session) : session;
    },

    killSession: async (sessionId, executionId, chatAdmission) => {
      const current = captureRuntime();
      // Cancellation belongs to the admitted execution, even after its UI retires.
      const session = await acquisitionScope.track(tauriIpc.terminalKill(sessionId, executionId, chatAdmission));
      return current() ? get().upsertSession(session) : session;
    },

    startRuntime: async (context) => {
      await stopPromise;
      context?.assertActive();
      if (!runtimeActive) acquisitionScope = createLifecycleScope();
      runtimeActive = true;
      return get().initialize(context);
    },

    stopRuntime: () => {
      if (!runtimeActive) return stopPromise;
      runtimeActive = false;
      lifecyclePort?.disposeAll();
      const stoppingScope = acquisitionScope;
      try { stoppingScope.stop(); }
      catch (error) { console.warn('Terminal acquisition cleanup failed:', error); }
      stopPromise = stoppingScope.drain();
      runtimeEpoch += 1;
      releaseContext?.();
      releaseContext = undefined;
      runtimeContext = undefined;
      initializePromise = null;
      openingTabs.clear();
      initialTerminalEvents = null;
      for (const cleanup of listenerCleanups) cleanup();
      if (outputFlushTimer !== null) globalThis.clearTimeout(outputFlushTimer);
      outputFlushTimer = null;
      pendingOutputEvents = {};
      // Removing client records releases command waiters. Native sessions stay alive.
      set({ initialized: false, initializing: false, tabs: {}, tabOrder: [],
        activeTabId: null, panelOpen: false,
        sessions: {}, lastSessionIdByProjectId: {} });
      return stopPromise;
    },

    initialize: async (context) => {
      context?.assertActive();
      if (context && runtimeContext !== context) {
        if (runtimeContext) await get().stopRuntime();
        await stopPromise;
        context.assertActive();
        if (!runtimeActive) acquisitionScope = createLifecycleScope();
        runtimeContext = context;
        runtimeActive = true;
        const stop = () => { void get().stopRuntime(); };
        context.signal.addEventListener('abort', stop, { once: true });
        releaseContext = () => context.signal.removeEventListener('abort', stop);
      }
      const current = captureRuntime();
      assertCurrent(current);
      if (get().initialized) {
        return;
      }
      if (initializePromise) {
        return initializePromise;
      }

      initializePromise = acquisitionScope.track((async () => {
        set({ initializing: true });
        initialTerminalEvents = [];
        try {
          const [savedActiveTabId, savedHeight] = await Promise.all([
            loadPreference<string | null>(PREF_KEYS.TERMINAL_ACTIVE_TAB_ID),
            loadPreference<number>(PREF_KEYS.TERMINAL_PANEL_HEIGHT),
          ]);
          assertCurrent(current);
          await registerListeners(current);
          assertCurrent(current);
          const tabDtos = (await loadTabsWithRetry(current)).filter((dto) => !blockedTabs.has(dto.id));
          assertCurrent(current);
          const tabs = tabDtos.reduce<Record<string, TerminalTab>>((acc, dto) => {
            const mapped = mapTabDto(dto);
            acc[mapped.id] = mapped;
            return acc;
          }, {});
          const tabOrder = buildInitialTabOrder(tabDtos, tabs);
          const activeTabId =
            (savedActiveTabId && tabs[savedActiveTabId] ? savedActiveTabId : null) ||
            tabOrder[0] ||
            null;
          set({ initialized: false, tabs, tabOrder, activeTabId });
          const queuedEvents = initialTerminalEvents;
          initialTerminalEvents = null;
          queuedEvents?.forEach((dispatch) => dispatch());
          set({ initialized: true, initializing: false, panelHeight: clampPanelHeight(savedHeight ?? DEFAULT_PANEL_HEIGHT) });
          assertCurrent(current);
        } catch (error) {
          if (current()) {
            initialTerminalEvents = null;
            set({ initializing: false });
          }
          throw error;
        }
      })()).finally(() => {
        if (current()) initializePromise = null;
      });

      return initializePromise;
    },

    setPanelHeight: (height) => {
      const nextHeight = clampPanelHeight(height);
      set({ panelHeight: nextHeight });
      void acquisitionScope.track(savePreference(PREF_KEYS.TERMINAL_PANEL_HEIGHT, nextHeight)).catch(() => undefined);
    },

    setPanelOpen: (open) => set({ panelOpen: open }),

    activateTab: (tabId) => {
      let persistedTabId: string | null = null;

      set((state) => {
        const existing = state.tabs[tabId];
        if (!existing) {
          return state;
        }

        const tabs = {
          ...state.tabs,
          [tabId]: {
            ...existing,
            hasUnreadOutput: false,
          },
        };
        persistedTabId = tabId;
        return { tabs, activeTabId: tabId };
      });

      persistActiveTabId(persistedTabId);
    },

    openRunTab: async ({ systemStartId, label }) => {
      const current = captureRuntime();
      await get().initialize();
      assertCurrent(current);
      const taskId = runTerminalTaskId(systemStartId);
      const key = JSON.stringify(['run', systemStartId]);
      let pending = openingTabs.get(key);
      if (!pending) {
        pending = (async () => {
          const { title, promptContext } = buildTerminalDisplayMetadata({
            projectLabel: label,
            instanceIndex: Object.values(get().tabs).filter(tab => tab.taskId === taskId).length + 1,
          });
          const dto = await acquisitionScope.track(tauriIpc.terminalCreateRunTab({ systemStartId, label, title, promptContext }));
          const tab = mapTabDto(dto, get().tabs[dto.id]);
          if (current()) upsertTab(tab, { activate: isSelectedRun(systemStartId) });
          return tab;
        })().finally(() => {
          if (openingTabs.get(key) === pending) openingTabs.delete(key);
        });
        openingTabs.set(key, pending);
      }
      return pending;
    },

    reconnectTab: async (tabId) => {
      const current = captureRuntime();
      assertCurrent(current, tabId);
      const dto = await acquisitionScope.track(tauriIpc.terminalReconnectTab(tabId));
      const tab = mapTabDto(dto, get().tabs[tabId]);
      if (!current() || blockedTabs.has(tabId)) return tab;
      upsertTab(tab, {});
      return tab;
    },

    writeInput: async (tabId, input) => {
      assertCurrent(captureRuntime(), tabId);
      await acquisitionScope.track(tauriIpc.terminalWriteInput({ tabId, input }));
    },

    resizeTab: async (tabId, cols, rows) => {
      assertCurrent(captureRuntime(), tabId);
      await acquisitionScope.track(tauriIpc.terminalResize({
        tabId,
        cols,
        rows,
      }));
    },

    clearTab: async (tabId) => {
      const current = captureRuntime();
      assertCurrent(current, tabId);
      const dto = await acquisitionScope.track(tauriIpc.terminalClearTab(tabId));
      const tab = mapTabDto(dto, get().tabs[tabId]);
      if (!current() || blockedTabs.has(tabId)) return tab;
      upsertTab(
        {
          ...tab,
          hasUnreadOutput: false,
        },
        {}
      );
      return tab;
    },

    closeTab: (tabId) => {
      const pending = closingTabs.get(tabId);
      if (pending) return pending;
      if (closedTabs.has(tabId)) return Promise.resolve();
      const current = captureRuntime();
      blockedTabs.add(tabId);
      delete pendingOutputEvents[tabId];
      // The IPC cannot be cancelled. A failed close remains blocked until a retry
      // or native closed event reconciles its potentially partial native effects.
      const closing = acquisitionScope.track(tauriIpc.terminalCloseTab(tabId)).then(() => {
        if (current()) finalizeClosedTab(tabId);
      }).finally(() => {
        if (closingTabs.get(tabId) === closing) closingTabs.delete(tabId);
      });
      closingTabs.set(tabId, closing);
      return closing;
    },
  };
});

export const useTerminalStore = createTerminalStore();
