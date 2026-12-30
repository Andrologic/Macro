import { describe, expect, it } from 'bun:test';
import type { PendingToolApproval, Project } from '../../types';
import { assertA1 } from './protocol';
import {
  projectDesktopSnapshots,
  toolApprovalSourceKey,
  type DesktopProjectionInput,
} from './projection';

const project = (overrides: Partial<Project> = {}): Project => ({
  id: 'project-alpha',
  name: 'Macro',
  mountName: 'macro',
  path: '/workspace/macro',
  created_at: '2026-01-01T00:00:00.000Z',
  status: 'active',
  gitSetupState: 'ready',
  metadata: {
    description: '',
    tags: [],
    team_members: [],
    api_contracts: [],
    dependencies: [],
  },
  ...overrides,
});

const baseInput = (overrides: Partial<DesktopProjectionInput> = {}): DesktopProjectionInput => ({
  instance: { instanceId: 'instance-alpha', label: 'Studio Mac', connectionState: 'reachable' },
  workspace: { workspaceId: 'workspace-alpha', label: 'Macro suite' },
  projects: [project()],
  pendingToolApprovalByConversationId: {},
  ...overrides,
});

const assertAllA1 = ({ snapshots }: ReturnType<typeof projectDesktopSnapshots>): void => {
  [snapshots.instance, snapshots.workspace, ...snapshots.projects, ...snapshots.toolApprovals].forEach(assertA1);
};

describe('projectDesktopSnapshots', () => {
  it('keeps identities, observations, and revisions stable when only observation time changes', () => {
    const first = projectDesktopSnapshots(baseInput(), undefined, '2026-02-01T12:00:00Z');
    const second = projectDesktopSnapshots(baseInput(), first.state, '2026-02-02T12:00:00Z');
    assertAllA1(first);
    assertAllA1(second);
    expect(second.snapshots).toEqual(first.snapshots);
    expect(second.state).toEqual(first.state);

    const changed = projectDesktopSnapshots(baseInput({ projects: [project({ name: 'Renamed' })] }), second.state, '2026-02-03T12:00:00Z');
    expect(changed.snapshots.projects[0]!.revision).toBe(first.snapshots.projects[0]!.revision + 1);
    expect(changed.snapshots.workspace.revision).toBe(first.snapshots.workspace.revision);
  });

  it('keeps the records of code tasks a former version published, without publishing them again', () => {
    const stored = { version: 1 as const, resources: {
      'task:task-alpha': { fingerprint: 'stored', revision: 4, firstObservedAt: '2026-01-01T00:00:00.000Z' },
      'decision:conversation-alpha:message': { fingerprint: 'stored', revision: 2, firstObservedAt: '2026-01-01T00:00:00.000Z', stableId: 'decision:old', boundRunId: 'run-old' },
    } };
    const result = projectDesktopSnapshots(baseInput(), stored, '2026-02-01T12:00:00Z');
    expect(result.state.resources).toMatchObject(stored.resources);
    expect(Object.keys(result.snapshots).sort()).toEqual(['instance', 'projects', 'toolApprovals', 'workspace']);
  });

  it('exports only display approval fields and keeps a resolved request', () => {
    const approval: PendingToolApproval = {
      conversationId: 'conversation-alpha',
      assistantMessageId: 'message-approval',
      toolCallId: 'tool-call-alpha',
      toolId: 'terminal_run',
      actionGroup: 'escape',
      riskLevel: 'strict',
      isDestructive: true,
      summary: 'Read /Users/private/project with sk-abcdefghijklmnop',
      detail: 'private detail',
      args: { command: 'cat /Users/private/project/.env' },
      rememberKey: 'secret-key',
      canApproveForConversation: true,
    };
    const approvalKey = toolApprovalSourceKey(approval);
    const result = projectDesktopSnapshots(baseInput({
      pendingToolApprovalByConversationId: { 'conversation-alpha': approval },
    }), undefined, '2026-02-01T12:00:00Z');

    assertAllA1(result);
    const wire = JSON.stringify(result.snapshots.toolApprovals[0]);
    expect(result.snapshots.toolApprovals[0]).toMatchObject({
      ref: { type: 'tool_approval', conversation_id: 'conversation-alpha', tool_call_id: 'tool-call-alpha' },
      state: 'pending',
      allowed_scopes: ['once'],
    });
    expect(wire).not.toContain('/Users/');
    expect(wire).not.toContain('sk-abcdefghijklmnop');
    expect(wire).not.toContain('private detail');
    expect(wire).not.toContain('rememberKey');

    const absent = projectDesktopSnapshots(baseInput(), result.state, '2026-02-02T12:00:00Z');
    expect(absent.snapshots.toolApprovals).toEqual([]);
    expect(absent.state.resources[`approval:${approvalKey}`]).toBeDefined();

    const resolved = projectDesktopSnapshots(baseInput({
      toolApprovalResolutionsBySourceKey: {
        [approvalKey]: {
          verdict: 'deny',
          reason: 'Keep this file.',
          resolvedAt: '2026-02-02T12:01:00Z',
        },
      },
    }), absent.state, '2026-02-02T12:02:00Z');
    assertAllA1(resolved);
    expect(resolved.snapshots.toolApprovals[0]).toMatchObject({
      state: 'resolved',
      resolution: {
        verdict: 'deny',
        reason: 'Keep this file.',
        resolved_by: { origin: 'local' },
        resolved_at: '2026-02-02T12:01:00.000Z',
      },
    });
    expect(resolved.snapshots.toolApprovals[0]!.revision)
      .toBe(result.snapshots.toolApprovals[0]!.revision + 1);
  });

  it('marks only exact parameterless MCP calls and changes revision when details become private', () => {
    const approval: PendingToolApproval = {
      conversationId: 'conversation-alpha', assistantMessageId: 'assistant-1', toolCallId: 'call-1',
      toolId: 'mcp__studio__status', mcpIdentity: { serverId: 'studio', toolName: 'status' },
      riskLevel: 'strict', isDestructive: false, actionGroup: 'escape', args: {},
      summary: 'MCP · studio / status ()', rememberKey: 'private', canApproveForConversation: true,
    };
    const projectCall = (overrides: Partial<PendingToolApproval>, previous?: Parameters<typeof projectDesktopSnapshots>[1]) =>
      projectDesktopSnapshots(baseInput({ pendingToolApprovalByConversationId: {
        [approval.conversationId]: { ...approval, ...overrides },
      } }), previous, '2026-02-01T12:00:00Z');
    const first = projectCall({});
    expect(first.snapshots.toolApprovals[0]).toMatchObject({ summary: approval.summary, allowed_scopes: ['once'] });
    for (const change of [{ args: { target: 'private' } }, { args: undefined }, { isDestructive: true },
      { detail: 'private' }, { mcpIdentity: { serverId: 'studio', toolName: 'Status' } }]) {
      const changed = projectCall(change, first.state).snapshots.toolApprovals[0]!;
      expect(changed.summary).not.toBe(approval.summary);
      expect(changed.revision).toBe(first.snapshots.toolApprovals[0]!.revision + 1);
      expect(JSON.stringify(changed)).not.toContain('private');
    }
  });

  it('uses an injective approval source key when identifiers contain separators', () => {
    expect(toolApprovalSourceKey({
      conversationId: 'conversation:a',
      assistantMessageId: 'message',
      toolCallId: 'call',
    })).not.toBe(toolApprovalSourceKey({
      conversationId: 'conversation',
      assistantMessageId: 'a:message',
      toolCallId: 'call',
    }));
  });
});
