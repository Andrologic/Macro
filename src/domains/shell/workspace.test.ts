import { describe, expect, it } from 'bun:test';
import { createWorkspaceSession, workspaceDefinitions, type WorkspaceSessionInput } from './workspace';
import { useWorkspaceSessionsStore } from '../../stores/useWorkspaceSessionsStore';

const input: WorkspaceSessionInput = {
  planId: 'plan-a', runId: 'run-a', conversationId: 'chat-a',
};

describe('workspace session identity', () => {
  it('isolates selected views across sessions and retains them when returning', () => {
    useWorkspaceSessionsStore.setState({ sessions: {} });
    const a = createWorkspaceSession(workspaceDefinitions.Implement, input);
    const b = createWorkspaceSession(workspaceDefinitions.Implement, { ...input, runId: 'run-b' });
    useWorkspaceSessionsStore.getState().selectView(a, 'view.inspection');
    useWorkspaceSessionsStore.getState().selectView(b, 'view.implement');
    const restored = createWorkspaceSession(workspaceDefinitions.Implement, input);
    expect(useWorkspaceSessionsStore.getState().sessions[restored.id].selectedViewId).toBe('view.inspection');
    expect(useWorkspaceSessionsStore.getState().sessions[b.id].selectedViewId).toBe('view.implement');
  });

  it('shares an execution session across views while keeping domain references intact', () => {
    const a = createWorkspaceSession(workspaceDefinitions.Implement, input);
    const b = createWorkspaceSession(workspaceDefinitions.Implement, { ...input, conversationId: 'chat-b' });
    expect(a.id).toBe(b.id);
    expect(a.executionTarget).toEqual({ kind: 'local', scope: { kind: 'run', id: 'run-a' } });
    expect(b.agentProfile).toEqual({ mode: 'Implement' });
    expect(createWorkspaceSession(workspaceDefinitions.Architect, input).id).not.toBe(a.id);
  });

  it('isolates identical local and remote identities and keeps other modes on their own selection', () => {
    const remote = { mode: 'Chat' as const, targetId: 'alpha', entityId: input.conversationId! };
    const local = createWorkspaceSession(workspaceDefinitions.Chat, input);
    const alpha = createWorkspaceSession(workspaceDefinitions.Chat, { ...input, remote });
    const beta = createWorkspaceSession(workspaceDefinitions.Chat, { ...input, remote: { ...remote, targetId: 'beta' } });
    expect(new Set([local.id, alpha.id, beta.id]).size).toBe(3);
    expect(alpha.executionTarget).toEqual({ kind: 'remote-reference', targetId: 'alpha' });
    expect(createWorkspaceSession(workspaceDefinitions.Chat, { ...input, remote: { ...remote, entityId: undefined } }).scope)
      .toEqual({ kind: 'selection' });
    expect(createWorkspaceSession(workspaceDefinitions.Architect, { ...input, remote }))
      .toEqual(createWorkspaceSession(workspaceDefinitions.Architect, input));
  });

  it('falls back to a plain selection when nothing is open', () => {
    const session = createWorkspaceSession(workspaceDefinitions.Implement, { ...input, runId: null });
    expect(session.scope).toEqual({ kind: 'selection' });
    expect(session.id).not.toBe(createWorkspaceSession(workspaceDefinitions.Implement, input).id);
  });
});
