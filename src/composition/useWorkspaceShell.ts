import { operateSelectionSnapshot, useOperateSelection } from "../services/operateWorkspace";
import { useArchitectLibraryStore } from "../stores/useArchitectLibraryStore";
import { WorkspaceNavigationContext } from './workspaceNavigation';
import { useContext, useSyncExternalStore } from 'react';
import { createWorkspaceSession, workspaceDefinitions, type WorkspaceSessionInput, type WorkspaceViewId } from '../domains/shell/workspace';
import { useAppStore } from '../stores/useAppStore';
import { useChatStore } from '../stores/useChatStore';
import { useWorkspaceSessionsStore } from '../stores/useWorkspaceSessionsStore';
import { resolveWorkspaceView, workspaceViews } from './workspaceViews';

/** Composition reads domain identities. It never copies workflow or transcript state. */
export function useWorkspaceShell() {
  useSyncExternalStore(workspaceViews.subscribe, workspaceViews.getRevision, workspaceViews.getRevision);
  const mode = useAppStore((state) => state.mode);
  const blueprintId = useArchitectLibraryStore(state => state.draft?.id ?? null);
  const conversationId = useChatStore((state) => state.selectedConversationIdsByMode.Chat ?? null);
  const sessions = useWorkspaceSessionsStore((state) => state.sessions);
  const operate = useOperateSelection();
  const connection = useContext(WorkspaceNavigationContext);
  const remote = connection?.selection;
  const input: WorkspaceSessionInput = { remote, planId: blueprintId, runId: operate.target?.scope.systemStartId ?? null, conversationId };
  const session = createWorkspaceSession(workspaceDefinitions[mode], input);
  const view = resolveWorkspaceView(session, sessions[session.id]?.selectedViewId);
  const hasRightPanel = (session.executionTarget.kind === 'local' || (mode === 'Architect' && !!connection?.hasArchitectGraph)) && Boolean(view?.panels.right)
    && (mode !== 'Implement' || !!operate.target);
  const navigation = Object.values(workspaceDefinitions).flatMap((definition) => {
    const candidateSession = createWorkspaceSession(definition, input);
    return workspaceViews.list(candidateSession)
      .filter((candidate) => candidate.workspaceId === definition.id)
      .map((candidate) => ({ view: candidate, session: candidateSession, mode: definition.semanticMode }));
  });

  return { session, view, hasRightPanel, navigation, selectView: (id: WorkspaceViewId) => selectWorkspaceView(id, remote) };
}

/** Resolve again at dispatch time so a stale UI closure cannot select another session. */
export function selectWorkspaceView(id: WorkspaceViewId, remote?: WorkspaceSessionInput['remote']): void {
  const contribution = workspaceViews.all().find((entry) => entry.id === id);
  const definition = Object.values(workspaceDefinitions).find((entry) => entry.id === contribution?.workspaceId);
  if (!definition) return;
  const readSession = () => {
    return createWorkspaceSession(definition, {
      remote: remote?.mode === useAppStore.getState().mode ? remote : undefined,
      planId: useArchitectLibraryStore.getState().draft?.id ?? null,
      runId: operateSelectionSnapshot().target?.scope.systemStartId ?? null,
      conversationId: useChatStore.getState().selectedConversationIdsByMode.Chat ?? null,
    });
  };
  if (!workspaceViews.get(id, readSession())) return;
  if (definition.semanticMode !== useAppStore.getState().mode) {
    useAppStore.getState().setMode(definition.semanticMode);
  }
  const session = readSession();
  if (workspaceViews.get(id, session)?.workspaceId !== definition.id) return;
  useWorkspaceSessionsStore.getState().selectView(session, id);
}
