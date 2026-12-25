import { isTauri as isNativeWebView } from '@tauri-apps/api/core';
import { createLifecycleScope, type LifecycleScope } from './services/lifecycleScope';
import React, { useEffect, useRef, Suspense, lazy, useState } from "react";
import { useTranslation } from "react-i18next";
import { Header } from "./components/layout/Header";
import { useWindowRestoration } from "./hooks/useWindowRestoration";
import { useUiZoom } from "./hooks/useUiZoom";
import { CENTER_PANEL_RESERVE, isOperateWorkspace, workspacePanelBreakpoint, setOperateGraphOpen, useOperateSelection } from "./services/operateWorkspace";
import { PanelResizer } from "./components/layout/PanelResizer";
import { ModeRouter } from "./components/layout/ModeRouter";
import { useWorkspaceShell } from "./composition/useWorkspaceShell";
import { Toaster } from "./components/ui/Toaster";
import { Button } from "./components/ui/Button";
import { Dialog } from "./components/ui/Dialog";
import { McpFormHostView } from "./components/mcp/McpFormHost";
import { notify } from "./components/ui/toastService";
import { useAppStore } from "./stores/useAppStore";
import { useArchitectLaunchStore } from "./stores/useArchitectLaunchStore";
import { useArchitectLibraryStore } from "./stores/useArchitectLibraryStore";
import { useConversationArchiveStore } from "./stores/useConversationArchiveStore";
import { Skeleton } from "./components/shared/Skeleton";
import { useGlobalShortcuts } from "./hooks/useGlobalShortcuts";
import { getPlatformChromeState } from "./utils/desktopPlatform";
import { getTitleBarLayout } from "./components/layout/titleBarLayout";
import { useShallow } from "zustand/react/shallow";
import type {
  AppBootstrapController,
  AppBootstrapSnapshot,
} from "./services/appBootstrap";
import { ARCHITECT_LIBRARY_IMPORT_STEP } from "./services/ipc/architectLibrary";
import {
  getDatabaseInitializationStatus,
  isTauriAvailable,
  retryDatabaseInitialization,
} from "./services/tauriIpc";

import { isBrowserRuntimeBridgeEnabled } from "./services/tauriRuntimeBridge";
import { BROWSER_RUNTIME_SESSION_REPLACED_EVENT } from "./services/browserRuntimeEvents";

// =============================================================================
// LAZY LOADED MODALS - Code Splitting for Non-Critical UI
// =============================================================================
// These modals are not needed immediately on startup and can be loaded on-demand

const ArchitectLaunchDialog = lazy(() => import("./components/operate/ArchitectLaunchDialog"));
const SettingsModal = lazy(() => import("./components/settings/SettingsModal"));
const ProjectModal = lazy(() => import("./components/modals/ProjectModal"));
const ProjectNavigator = lazy(() =>
  import("./components/modals/ProjectNavigator").then((module) => ({
    default: module.ProjectNavigator,
  })),
);
const ProjectAccessModal = lazy(
  () => import("./components/modals/ProjectAccessModal"),
);
const CodeFileViewerModal = lazy(
  () => import("./components/modals/CodeFileViewerModal"),
);
const ReleaseNotesModal = lazy(
  () => import("./components/modals/ReleaseNotesModal"),
);
const AppUpdateController = lazy(
  () => import("./components/updates/AppUpdateController"),
);
const OnboardingGuide = lazy(() =>
  import("./components/onboarding/OnboardingGuide").then((module) => ({
    default: module.OnboardingGuide,
  })),
);
const WorkflowAttentionNotifications = lazy(() =>
  import("./components/notifications/WorkflowAttentionNotifications").then(
    (module) => ({ default: module.WorkflowAttentionNotifications }),
  ),
);

const ConnectAttentionNotifications = lazy(() =>
  import("./components/notifications/ConnectAttentionNotifications").then(
    (module) => ({ default: module.ConnectAttentionNotifications }),
  ),
);

const INITIAL_BOOTSTRAP_SNAPSHOT: AppBootstrapSnapshot = {
  phase: "idle",
  critical: false,
  high: false,
  normal: false,
  low: false,
  ready: false,
  errors: {},
  warnings: {},
  startupError: null,
};

const StartupScreen: React.FC = () => (
  <div className="flex h-full w-full min-h-0 min-w-0 items-center justify-center bg-background">
    <div className="flex flex-col items-center gap-4">
      <Skeleton className="h-12 w-12 rounded-full" />
      <Skeleton className="h-4 w-32" />
    </div>
  </div>
);

const StartupErrorScreen: React.FC<{
  message: string;
  failedSteps: string[];
  details?: string;
  onRetry: () => void;
}> = ({ message, failedSteps, details, onRetry }) => {
  const { t } = useTranslation();
  return (
  <div className="flex h-full w-full min-h-0 min-w-0 items-center justify-center bg-background px-6 text-foreground">
    <div className="w-full max-w-lg rounded-2xl border border-border bg-card/80 p-6 shadow-2xl">
      <p className="text-xs font-semibold uppercase tracking-[0.22em] text-muted-foreground">
        {t("startup.interrupted", "Startup interrupted")}
      </p>
      <h1 className="mt-3 text-2xl font-semibold">
        {t("startup.failedTitle", "Macro could not finish booting.")}
      </h1>
      <p className="mt-3 text-sm leading-6 text-muted-foreground">
        {import.meta.env.DEV
          ? message
          : t(
              "startup.failedDescription",
              "Macro could not initialize its local data. You can retry safely."
            )}
      </p>
      {import.meta.env.DEV && failedSteps.length > 0 && (
        <div className="mt-4 rounded-xl border border-border bg-background/60 p-3">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("startup.failedSteps", "Failed steps")}
          </p>
          <p className="mt-1 text-sm">{failedSteps.join(", ")}</p>
        </div>
      )}
      {import.meta.env.DEV && details && (
        <pre className="mt-4 max-h-40 overflow-auto rounded-xl bg-black/40 p-3 text-xs text-muted-foreground">
          {details}
        </pre>
      )}
      <button
        type="button"
        onClick={onRetry}
        className="mt-5 rounded-full bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:bg-primary/90"
      >
        {t("common.retry", "Retry")}
      </button>
    </div>
  </div>
  );
};

// =============================================================================
// INITIALIZATION PRIORITY CONFIGURATION
// =============================================================================

/**
 * Priority levels for store initialization:
 * - CRITICAL: Must complete before UI renders (blocking)
 * - HIGH: Should start immediately, UI can render without it
 * - NORMAL: Can be deferred slightly, non-blocking
 * - LOW: Load after app is interactive
 */

// =============================================================================
// APP COMPONENT
// =============================================================================

const App: React.FC<{ application?: LifecycleScope }> = ({ application }) => {
  const { t } = useTranslation();
  const platformChrome = getPlatformChromeState();
  const titleBarLayout = getTitleBarLayout(platformChrome);

  // Restore window size/position from preferences
  useWindowRestoration();
  useUiZoom();

  const [initStatus, setInitStatus] = useState<AppBootstrapSnapshot>(
    INITIAL_BOOTSTRAP_SNAPSHOT,
  );
  const [bootstrapImportError, setBootstrapImportError] = useState<{
    message: string;
    details?: string;
  } | null>(null);
  const [bootstrapRetryKey, setBootstrapRetryKey] = useState(0);
  const [showArchitectImportDetails, setShowArchitectImportDetails] = useState(false);
  const [browserRuntimeSessionReplaced, setBrowserRuntimeSessionReplaced] = useState(false);
  const appBootstrapRef = useRef<AppBootstrapController | null>(null);
  const viewOwnerRef = useRef<LifecycleScope | null>(null);
  const retryPendingRef = useRef(false);
  useEffect(() => {
    const owner = createLifecycleScope();
    viewOwnerRef.current = owner;
    const stop = () => owner.stop();
    application?.signal.addEventListener('abort', stop, { once: true });
    if (application?.isActive() === false) stop();
    return () => {
      stop();
      application?.signal.removeEventListener('abort', stop);
    };
  }, [application]);

  const [
    leftPanelOpen,
    panelOpen,
    setLeftOpen,
    setPanelOpen,
    leftPanelWidth,
    architectLeftPanelWidth,
    rightPanelWidth,
    setLeftPanelWidth,
    setArchitectLeftPanelWidth,
    setRightPanelWidth,
    metadataRecoveryReport,
    projectNavigatorOpen,
    closeProjectNavigator,
  ] = useAppStore(
    useShallow((state) => [
      state.isLeftPanelOpen,
      state.isRightPanelOpen,
      state.setLeftPanelOpen,
      state.setRightPanelOpen,
      state.leftPanelWidth,
      state.architectLeftPanelWidth,
      state.rightPanelWidth,
      state.setLeftPanelWidth,
      state.setArchitectLeftPanelWidth,
      state.setRightPanelWidth,
      state.metadataRecoveryReport,
      state.projectNavigatorOpen,
      state.closeProjectNavigator,
    ]),
  );
  const { view: workspaceView, hasRightPanel } = useWorkspaceShell();
  const operating = useAppStore(state => isOperateWorkspace(state.mode));
  const selection = useOperateSelection();
  const launch = useArchitectLaunchStore(state => state.window);
  const agentView = operating && selection.kind === 'agents';
  const isRightOpen = agentView ? !!selection.graphOpen : panelOpen;
  const setRightOpen = agentView ? setOperateGraphOpen : setPanelOpen;
  const architect = workspaceView?.leftWidthPreference === "architect";
  const activeLeftPanelWidth = architect ? architectLeftPanelWidth : leftPanelWidth;
  const resizeActiveLeftPanel = architect ? setArchitectLeftPanelWidth : setLeftPanelWidth;
  const dualPanelWidth = operating || architect ? workspacePanelBreakpoint(activeLeftPanelWidth, rightPanelWidth) : 1024;
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  // Temporarily hide the navigator without overwriting the user's preference.
  const graphLayout = agentView || architect;
  const isLeftOpen = leftPanelOpen && !(graphLayout && hasRightPanel && isRightOpen && viewportWidth < dualPanelWidth);
  const hasLeftPanel = Boolean(workspaceView?.panels.left);
  const architectVersionNumber = useArchitectLibraryStore(state => state.versionNumber);
  const showCompactVersion = architect && architectVersionNumber !== null;
  // Stop a drag at the available space instead of removing the handle mid-drag.
  const panelLimit = (oppositeWidth: number) => !architect ? Infinity
    : oppositeWidth ? viewportWidth - CENTER_PANEL_RESERVE - oppositeWidth : Math.floor(viewportWidth / 2);
  const leftLimit = panelLimit(isRightOpen && hasRightPanel ? rightPanelWidth : 0);
  const rightLimit = panelLimit(isLeftOpen ? activeLeftPanelWidth : 0);
  const visibleLeftWidth = Math.min(activeLeftPanelWidth, leftLimit);
  const visibleRightWidth = Math.min(rightPanelWidth, rightLimit);

  useEffect(() => {
    const archiveHydration = useConversationArchiveStore.getState().hydrateArchivedConversationIds(application);
    void (application?.track(archiveHydration) ?? archiveHydration);
    const owner = viewOwnerRef.current;
    const filters = import("./stores/useViewFilterStore").then(({ useViewFilterStore, waitForViewFilterPersistence }) => {
      if (application ? !application.isActive() : !owner?.isActive()) return;
      application?.own(() => { void application.track(waitForViewFilterPersistence()); });
      return useViewFilterStore.getState().hydrate(application);
    });
    void (application?.track(filters) ?? filters);
  }, [bootstrapRetryKey, application]);

  useEffect(() => {
    let active = true;
    let unsubscribe: (() => void) | undefined;
    void import("./composition/taskSnoozeWake").then(({ subscribeToTaskSnoozeWake }) => {
      if (active && application?.isActive() !== false) unsubscribe = subscribeToTaskSnoozeWake();
    });
    const stop = () => { active = false; unsubscribe?.(); unsubscribe = undefined; };
    return application?.own(stop) ?? stop;
  }, [application]);

  useEffect(() => {
    if (!isBrowserRuntimeBridgeEnabled()) return;

    const handleSessionReplaced = () => {
      setBrowserRuntimeSessionReplaced(true);
      if (!initStatus.critical) return;
      notify.actionRequired(
        t(
          "startup.browserRuntimeSessionReplacedTitle",
          "This browser session is no longer connected to Macro.",
        ),
        {
          description: t(
            "startup.browserRuntimeSessionReplacedDescription",
            "Another browser tab took control of the desktop runtime. Reload this tab to continue.",
          ),
          tone: "warning",
          notificationKey: BROWSER_RUNTIME_SESSION_REPLACED_EVENT,
          actions: [
            {
              label: t("startup.browserRuntimeSessionReplacedReload", "Reload tab"),
              onClick: () => window.location.reload(),
            },
          ],
        },
      );
    };

    window.addEventListener(BROWSER_RUNTIME_SESSION_REPLACED_EVENT, handleSessionReplaced);
    return () =>
      window.removeEventListener(BROWSER_RUNTIME_SESSION_REPLACED_EVENT, handleSessionReplaced);
  }, [initStatus.critical, t]);

  // Ref to track panels that were auto-collapsed during resize
  const autoCollapseRef = useRef<{ left: boolean; right: boolean }>({
    left: false,
    right: false,
  });
  const lastWidthRef = useRef(window.innerWidth);

  // ==========================================================================
  // RESPONSIVE PANEL MANAGEMENT
  // ==========================================================================

  useEffect(() => {
    const handleResize = () => {
      const width = window.innerWidth;
      const lastWidth = lastWidthRef.current;
      lastWidthRef.current = width;
      setViewportWidth(width);

      // 1. COLLAPSE LOGIC (Window shrinking)
      if (width < 640 && lastWidth >= 640) {
        // Entering mobile (< 640px): collapse whatever is open and remember it
        if (isLeftOpen) {
          autoCollapseRef.current.left = true;
          setLeftOpen(false);
        }
        if (isRightOpen) {
          autoCollapseRef.current.right = true;
          setRightOpen(false);
        }
      } else if (!graphLayout && width < dualPanelWidth && (operating || lastWidth >= dualPanelWidth)) {
        if (isLeftOpen && hasRightPanel && isRightOpen) {
          // Keep the agent list when opening a conversation in a narrow window.
          if (operating) {
            autoCollapseRef.current.right = true;
            setRightOpen(false);
          } else {
            autoCollapseRef.current.left = true;
            setLeftOpen(false);
          }
        }
      }

      // 2. RESTORE LOGIC (Window growing)
      if (width >= dualPanelWidth && lastWidth < dualPanelWidth) {
        // Returning to desktop: restore left if it was auto-collapsed
        if (autoCollapseRef.current.left && !isLeftOpen) {
          setLeftOpen(true);
        }
        if (autoCollapseRef.current.right && !isRightOpen) {
          setRightOpen(true);
        }
        // Reset memory once we are in a state that supports both
        autoCollapseRef.current = { left: false, right: false };
      } else if (width >= 640 && lastWidth < 640) {
        // Returning to tablet: restore ONE panel
        // Prioritize right panel restoration in tablet mode
        if (autoCollapseRef.current.right && !isRightOpen) {
          setRightOpen(true);
          autoCollapseRef.current.right = false;
        } else if (autoCollapseRef.current.left && !isLeftOpen) {
          setLeftOpen(true);
          autoCollapseRef.current.left = false;
        }
      }
    };

    if (operating) handleResize();
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [operating, graphLayout, dualPanelWidth, hasRightPanel, isLeftOpen, isRightOpen, setLeftOpen, setRightOpen]);

  // Handle manual toggles: clear/update auto-collapse memory
  const handleToggleLeft = React.useCallback(() => {
    const nextState = !isLeftOpen;
    setLeftOpen(nextState);
    autoCollapseRef.current.left = false; // Manually toggled, clear memory

    // If opening left in tablet mode, toggle right to auto-collapse
    if (nextState && window.innerWidth < dualPanelWidth && hasRightPanel && isRightOpen) {
      autoCollapseRef.current.right = !agentView;
      setRightOpen(false);
    }
  }, [agentView, dualPanelWidth, hasRightPanel, isLeftOpen, isRightOpen, setLeftOpen, setRightOpen]);

  useGlobalShortcuts(handleToggleLeft);

  const handleToggleRight = () => {
    const nextState = !isRightOpen;
    setRightOpen(nextState);
    autoCollapseRef.current.right = false; // Manually toggled, clear memory

    // If opening right in tablet mode, toggle left to auto-collapse
    if (nextState && !graphLayout && window.innerWidth < dualPanelWidth && isLeftOpen) {
      autoCollapseRef.current.left = true;
      setLeftOpen(false);
    }
  };

  useEffect(() => {
    if (!initStatus.ready) return;
    // The browser QA runtime has one producer: its browser tab. The hidden
    // native window serves IPC only; a second producer would compete on CAS.
    if (import.meta.env.DEV && import.meta.env.VITE_MACRO_BROWSER_QA === '1' && isNativeWebView()) {
      void import('./composition/macroPilotDesktop').then(({ macroPilotRuntime }) => macroPilotRuntime.stop());
      return;
    }
    let cancelled = false;
    void import('./composition/macroPilotDesktop').then(({ macroPilotRuntime }) => {
      if (!cancelled) void macroPilotRuntime.start().catch(() => undefined);
    });
    return () => { cancelled = true; };
  }, [initStatus.ready]);

  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;

    void (async () => {
      try {
        setBootstrapImportError(null);
        const { appBootstrap } = await import("./services/appBootstrap");

        if (cancelled || application?.isActive() === false) return;
        application?.own(() => { void application.track(appBootstrap.stop()); });

        appBootstrapRef.current = appBootstrap;
        setInitStatus(appBootstrap.getSnapshot());
        unsubscribe = appBootstrap.subscribe(() => {
          if (!cancelled) {
            setInitStatus(appBootstrap.getSnapshot());
          }
        });

        await appBootstrap.ensureStarted();
      } catch (error) {
        if (!cancelled) {
          console.error("Failed to initialize app bootstrap:", error);
          setBootstrapImportError({
            message:
              error instanceof Error
                ? error.message
                : "Macro could not load its startup module.",
            details:
              error instanceof Error
                ? error.stack || error.message
                : String(error),
          });
        }
      }
    })();

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [bootstrapRetryKey, application]);

  const handleStartupRetry = () => {
    const owner = viewOwnerRef.current;
    if (!owner?.isActive() || retryPendingRef.current) return;
    if (isBrowserRuntimeBridgeEnabled()) {
      // A replaced browser session and rejected module imports remain terminal
      // until reload. Reclaim the session only on this explicit user action.
      window.location.reload();
      return;
    }
    setBootstrapImportError(null);
    setInitStatus(INITIAL_BOOTSTRAP_SNAPSHOT);
    const controller = appBootstrapRef.current;
    if (!controller) {
      setBootstrapRetryKey((current) => current + 1);
      return;
    }

    retryPendingRef.current = true;
    const retry = (async () => {
      if (isTauriAvailable()) {
        const databaseStatus = await getDatabaseInitializationStatus();
        if (!owner.isActive()) return;
        if (databaseStatus.status === "failed") {
          await retryDatabaseInitialization();
        }
      }
      if (!owner.isActive()) return;
      await controller.restart();
    })().catch((error) => {
      if (!owner.isActive()) return;
      console.error("Failed to restart app bootstrap:", error);
      setBootstrapImportError({
        message:
          error instanceof Error
            ? error.message
            : "Macro could not restart its startup sequence.",
        details:
          error instanceof Error ? error.stack || error.message : String(error),
      });
    }).finally(() => { retryPendingRef.current = false; });
    void (application?.track(retry) ?? retry);
  };

  const architectImportWarning = initStatus.warnings[ARCHITECT_LIBRARY_IMPORT_STEP];
  const architectImportTitle = t("startup.architectImportIncomplete", "Architect library import is incomplete.");
  useEffect(() => {
    if (!initStatus.critical || !architectImportWarning) return;
    notify.actionRequired(architectImportTitle, {
      description: t("startup.architectImportCanContinue", "You can keep using Macro while the import is pending."),
      tone: "warning",
      notificationKey: "architect-library-import",
      actions: [{
        label: t("errors.showDetails", "Show details"),
        variant: "secondary",
        dismissOnSuccess: false,
        onClick: () => setShowArchitectImportDetails(true),
      }, {
        label: t("common.retry", "Retry"),
        onClick: async () => {
          const controller = appBootstrapRef.current;
          if (!controller?.getSnapshot().warnings[ARCHITECT_LIBRARY_IMPORT_STEP]) return;
          try {
            await controller.retryArchitectLibrary();
          } catch {
            setShowArchitectImportDetails(true);
            throw new Error(architectImportTitle);
          }
          setShowArchitectImportDetails(false);
          if (controller.getSnapshot().warnings[ARCHITECT_LIBRARY_IMPORT_STEP]) return;
          const { useArchitectLibraryStore } = await import("./stores/useArchitectLibraryStore");
          const library = useArchitectLibraryStore.getState();
          if (library.projects.status !== "idle") {
            await Promise.all([library.refreshProjects(), library.refreshBlueprints()]);
          }
        },
      }],
    });
  }, [initStatus.critical, architectImportWarning, architectImportTitle, t]);

  const lastRecoveryToastKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      !initStatus.critical ||
      !metadataRecoveryReport ||
      metadataRecoveryReport.status === "none"
    ) {
      return;
    }

    const toastKey = [
      metadataRecoveryReport.status,
      metadataRecoveryReport.restoredCommit || "",
      metadataRecoveryReport.message || "",
    ].join(":");
    if (lastRecoveryToastKeyRef.current === toastKey) {
      return;
    }
    lastRecoveryToastKeyRef.current = toastKey;

    if (metadataRecoveryReport.status === "restored_from_history") {
      notify.success(
        metadataRecoveryReport.restoredCommit
          ? t(
              "startup.metadataRecovery.restoredWithCommit",
              "Metadata @macro restored from history ({{commit}})",
              { commit: metadataRecoveryReport.restoredCommit },
            )
          : t(
              "startup.metadataRecovery.restored",
              "Metadata @macro restored from history",
            ),
        {
          description: t(
            "startup.metadataRecovery.restoredDescription",
            "Macro restored the latest valid metadata snapshot before loading the workspace.",
          ),
        },
      );
      return;
    }

    if (metadataRecoveryReport.status === "reconstructed_from_hints") {
      notify.info(t(
        "startup.metadataRecovery.reconstructed",
        "Metadata @macro reconfigured from local projects",
      ), {
        description: t(
          "startup.metadataRecovery.reconstructedDescription",
          "Macro rebuilt a minimal metadata state from locally known projects.",
        ),
      });
      return;
    }

    if (
      metadataRecoveryReport.status === "blocked_dirty" ||
      metadataRecoveryReport.status === "blocked_conflict"
    ) {
      notify.warning(t(
        "startup.metadataRecovery.skipped",
        "Automatic @macro recovery skipped",
      ), {
        description:
          metadataRecoveryReport.status === "blocked_conflict"
            ? t(
                "startup.metadataRecovery.blockedConflictDescription",
                "Macro found unresolved conflicts in the metadata worktree and did not apply recovery automatically.",
              )
            : t(
                "startup.metadataRecovery.blockedDirtyDescription",
                "Macro found local changes in the metadata worktree and did not apply recovery automatically.",
              ),
      });
    }
  }, [initStatus.critical, metadataRecoveryReport, t]);

  // ==========================================================================
  // RENDER
  // ==========================================================================

  // Show minimal loading state while critical initialization is pending
  if (!initStatus.critical) {
    const startupError = browserRuntimeSessionReplaced
      ? {
          message:
            t(
              "startup.browserRuntimeSessionReplacedDescription",
              "Another browser tab took control of the desktop runtime. Reload this tab to continue.",
            ),
          details: "BROWSER_RUNTIME_SESSION_REPLACED",
        }
      : bootstrapImportError || initStatus.startupError;
    if (startupError) {
      const failedSteps = browserRuntimeSessionReplaced
        ? ["Browser runtime session replaced"]
        : initStatus.startupError
          ? initStatus.startupError.failedSteps
          : ["Bootstrap import"];
      return (
        <StartupErrorScreen
          message={startupError.message}
          failedSteps={failedSteps}
          details={startupError.details}
          onRetry={handleStartupRetry}
        />
      );
    }

    return <StartupScreen />;
  }

  return (
    <div
      className="macro-app-shell grid h-full w-full min-h-0 min-w-0 overflow-hidden bg-background"
      data-tour-id="app-shell"
      style={{
        gridTemplateRows: `${titleBarLayout.titleBarHeightPx}px minmax(0, 1fr)`,
      }}
    >
      <Header
        isLeftOpen={isLeftOpen}
        isRightOpen={isRightOpen}
        onToggleLeft={handleToggleLeft}
        onToggleRight={handleToggleRight}
      />

      {/* Main Content Area */}
      <div className="relative flex h-full min-h-0 min-w-0 overflow-hidden">
        {/* Left Panel - Mode-specific content */}
        {hasLeftPanel && isLeftOpen && (
          <>
            <div
              className="hidden h-full min-h-0 min-w-0 shrink-0 overflow-hidden sm:flex sm:flex-col"
              data-tour-id="left-panel"
              style={{ width: visibleLeftWidth }}
            >
              <ModeRouter panel="left" />
            </div>
            <PanelResizer
              onResize={(delta) => resizeActiveLeftPanel(Math.min(leftLimit, visibleLeftWidth + delta))}
              className="hidden sm:flex"
              ariaLabel="Resize left panel"
            />
          </>
        )}

        {/* Center - Chat Zone (all modes use chat in center) */}
        <div className={`flex-1 h-full min-h-0 min-w-0 overflow-hidden ${showCompactVersion ? "max-sm:hidden" : ""}`} data-tour-id="center-panel">
          <ModeRouter panel="center" />
        </div>

        {/* Right Panel - Mode-specific content */}
        {hasRightPanel && (isRightOpen || showCompactVersion) && (
          <>
            {isRightOpen && <PanelResizer
              onResize={(delta) => setRightPanelWidth(Math.min(rightLimit, visibleRightWidth - delta))}
              className="hidden sm:flex"
              ariaLabel="Resize right panel"
            />}
            <div
              className={`h-full min-h-0 shrink-0 overflow-hidden ${
                showCompactVersion
                  ? `flex min-w-full flex-col sm:min-w-0 ${isRightOpen ? "" : "sm:hidden"}`
                  : "hidden min-w-0 sm:flex sm:flex-col"
              }`}
              data-tour-id="right-panel"
              style={{ width: visibleRightWidth }}
            >
              <ModeRouter panel="right" />
            </div>
          </>
        )}
      </div>

      {/* Keep the current workspace visible until the manual launch succeeds. */}
      {launch && <Suspense fallback={null}>
        <ArchitectLaunchDialog key={JSON.stringify(launch.version ?? null)} initialVersion={launch.version} />
      </Suspense>}

      {/* Modals - Lazy Loaded with Suspense */}
      <Suspense fallback={null}>
        <SettingsModal />
        <ProjectModal />
        {projectNavigatorOpen ? (
          <ProjectNavigator isOpen onClose={closeProjectNavigator} />
        ) : null}
        <ProjectAccessModal />
        <CodeFileViewerModal />
        <AppUpdateController enabled={initStatus.ready} />
        <ReleaseNotesModal enabled={initStatus.ready} />
      </Suspense>

      {showArchitectImportDetails && architectImportWarning && (
        <Dialog title={architectImportTitle} onClose={() => setShowArchitectImportDetails(false)}
          ariaDescribedBy="architect-import-retry-hint"
          panelClassName="flex max-h-[min(80vh,32rem)] w-full max-w-xl flex-col gap-3 rounded-xl border border-border bg-card p-5 text-card-foreground shadow-2xl">
          <h2 className="text-base font-semibold">{architectImportTitle}</h2>
          <p id="architect-import-retry-hint" className="text-sm text-muted-foreground">
            {t("startup.architectImportRetryHint", "Check the sources below. Make any missing folders available at the listed paths, then retry.")}
          </p>
          <pre tabIndex={0} className="min-h-0 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-background p-3 text-xs leading-relaxed">
            {architectImportWarning}
          </pre>
          <Button type="button" variant="secondary" size="sm" className="self-end" onClick={() => setShowArchitectImportDetails(false)}>
            {t("common.close", "Close")}
          </Button>
        </Dialog>
      )}

      <Toaster titleBarHeight={titleBarLayout.titleBarHeightPx} />
      {isTauriAvailable() && <McpFormHostView />}
      <Suspense fallback={null}>
        <WorkflowAttentionNotifications />
        <ConnectAttentionNotifications />
      </Suspense>

      <Suspense fallback={null}>
        <OnboardingGuide architectNavigatorHidden={architect && leftPanelOpen && !isLeftOpen} />
      </Suspense>
    </div>
  );
};

export default App;
