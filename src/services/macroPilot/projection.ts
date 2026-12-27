import { approvalSummary } from './approvalPolicy';
import type { PendingToolApproval, Project } from '../../types';
import { PilotError, stableJson, type Resource, type Wire } from './protocol';

const CONTRACT_VERSION = '1.0' as const;
const SOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const UNSAFE_TEXT = /((?:file:\/\/|\/(?:Users|home|private|var|tmp|opt|etc|root|Volumes)\/|[A-Za-z]:\\)[^\s"'<>]*|gh[pousr]_[A-Za-z0-9_-]+|github_pat_[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{16,}|-----BEGIN [A-Z ]+ PRIVATE KEY-----)/gi;

type ConnectionState = 'reachable' | 'unreachable' | 'revoked';
type ResolutionActor =
  | { account_id: string; session_id: string; device_id: string }
  | { origin: 'local' | 'unknown' };

export interface ProjectionRecordState {
  fingerprint: string;
  revision: number;
  firstObservedAt: string;
  stableId?: string;
  snapshot?: Resource;
  boundRunId?: string | null;
}

export interface ProjectionState {
  version: 1;
  resources: Record<string, ProjectionRecordState>;
}

export interface LocalResolutionEvidence {
  resolvedAt: string;
  resolvedBy?: ResolutionActor;
}

export interface ToolApprovalResolutionEvidence extends LocalResolutionEvidence {
  verdict: 'approve' | 'deny';
  grantScope?: 'once' | 'conversation';
  reason?: string;
}

export interface DesktopProjectionInput {
  instance: {
    instanceId: string;
    label: string;
    connectionState: ConnectionState;
  };
  workspace: {
    workspaceId: string;
    label: string;
  };
  projects: Project[];
  pendingToolApprovalByConversationId?: Record<string, PendingToolApproval | undefined>;
  toolApprovalResolutionsBySourceKey?: Record<string, ToolApprovalResolutionEvidence | undefined>;
}

export interface DesktopProjectionSnapshots {
  instance: Resource;
  workspace: Resource;
  projects: Resource[];
  toolApprovals: Resource[];
}

export interface DesktopProjectionResult {
  snapshots: DesktopProjectionSnapshots;
  state: ProjectionState;
}

export const toolApprovalSourceKey = (
  approval: Pick<PendingToolApproval, 'conversationId' | 'assistantMessageId' | 'toolCallId'>,
): string => stableJson([
  approval.conversationId,
  approval.assistantMessageId,
  approval.toolCallId,
]);

export class ProjectionError extends PilotError {
  constructor(readonly reason: string) { super('validation_failed'); }
}
const failProjection = (reason = 'invalidProjection'): never => {
  throw new ProjectionError(reason);
};

const normalizeTimestamp = (value: string | Date): string => {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) failProjection();
  return date.toISOString();
};

const assertSourceId = (value: string, opaque = false, field = 'other'): string => {
  if (!SOURCE_ID.test(value) || value.length > (opaque ? 128 : 255) || (opaque && value.length < 8)) {
    failProjection(`sourceId${field}${value.includes('%') ? 'encoded' : value.length > 128 ? 'long' : value.length < 8 ? 'short' : 'characters'}`);
  }
  return value;
};

const cleanText = (value: string, maxLength: number): string => {
  const cleaned = value.replace(UNSAFE_TEXT, '[redacted]').replace(/\s+/g, ' ').trim().slice(0, maxLength).trim();
  return cleaned || '[redacted]';
};

const fingerprintValue = (value: Wire): string => {
  const semantic = { ...value };
  delete semantic.revision;
  delete semantic.observed_at;
  delete semantic.last_seen_at;
  return stableJson(semantic);
};

interface ProjectionContext {
  now: string;
  previous: ProjectionState;
  next: ProjectionState;
}

const materializeResource = (
  context: ProjectionContext,
  key: string,
  draft: Wire,
  persistSnapshot = false,
): Resource => {
  const previous = context.previous.resources[key];
  const stableId = previous?.stableId;
  const fingerprint = fingerprintValue(stableId ? { ...draft, __stable_id: stableId } : draft);
  const revision = previous ? previous.revision + Number(previous.fingerprint !== fingerprint) : 1;
  const firstObservedAt = previous?.firstObservedAt ?? context.now;
  const resource = { ...draft, revision } as Resource;
  if ('observed_at' in resource) resource.observed_at = firstObservedAt;
  context.next.resources[key] = {
    fingerprint,
    revision,
    firstObservedAt,
    ...(stableId ? { stableId } : {}),
    ...(persistSnapshot ? { snapshot: resource } : {}),
    ...(previous && Object.hasOwn(previous, 'boundRunId') ? { boundRunId: previous.boundRunId ?? null } : {}),
  };
  return resource;
};

const mapRepositoryState = (state: Project['gitSetupState']): 'ready' | 'not_git' | 'unborn' | 'unknown' => {
  if (state === 'ready' || state === 'not_git' || state === 'unborn') return state;
  return 'unknown';
};

const approvalResources = (
  input: DesktopProjectionInput,
  context: ProjectionContext,
): Resource[] => {
  const approvals: Resource[] = [];
  const currentSourceKeys = new Set<string>();
  for (const approval of Object.values(input.pendingToolApprovalByConversationId ?? {})) {
    if (!approval) continue;
    const sourceKey = toolApprovalSourceKey(approval);
    currentSourceKeys.add(sourceKey);
    assertSourceId(approval.conversationId);
    assertSourceId(approval.assistantMessageId);
    assertSourceId(approval.toolCallId);
    assertSourceId(approval.toolId);
    const evidence = input.toolApprovalResolutionsBySourceKey?.[sourceKey];
    const resourceKey = `approval:${sourceKey}`;
    if (evidence?.verdict === 'approve' && !evidence.grantScope) failProjection();
    const allowedScopes = evidence?.grantScope === 'conversation' && approval.canApproveForConversation ? ['once', 'conversation'] : ['once'];
    if (evidence?.grantScope && !allowedScopes.includes(evidence.grantScope)) failProjection();
    const resolution = evidence ? {
      verdict: evidence.verdict,
      ...(evidence.verdict === 'approve' ? { grant_scope: evidence.grantScope } : {}),
      ...(evidence.verdict === 'deny' && evidence.reason ? { reason: cleanText(evidence.reason, 500) } : {}),
      resolved_by: evidence.resolvedBy ?? { origin: 'local' },
      resolved_at: normalizeTimestamp(evidence.resolvedAt),
    } : undefined;
    const ref = {
      type: 'tool_approval',
      instance_id: input.instance.instanceId,
      conversation_id: approval.conversationId,
      assistant_message_id: approval.assistantMessageId,
      tool_call_id: approval.toolCallId,
    };
    approvals.push(materializeResource(context, resourceKey, {
      contract_version: CONTRACT_VERSION,
      type: 'tool_approval',
      ref,
      state: evidence ? 'resolved' : approval.recoveryState === 'interrupted' ? 'interrupted' : 'pending',
      tool_id: approval.toolId,
      action_group: approval.actionGroup,
      risk_level: approval.riskLevel,
      is_destructive: approval.isDestructive === true,
      summary: cleanText(approvalSummary(approval), 1000),
      allowed_scopes: allowedScopes,
      ...(resolution ? { resolution } : {}),
      observed_at: context.now,
    }, true));
  }

  for (const [sourceKey, evidence] of Object.entries(input.toolApprovalResolutionsBySourceKey ?? {})) {
    if (!evidence || currentSourceKeys.has(sourceKey)) continue;
    const resourceKey = `approval:${sourceKey}`;
    const previousSnapshot = context.previous.resources[resourceKey]?.snapshot;
    if (!previousSnapshot || previousSnapshot.type !== 'tool_approval') continue;
    const allowedScopes = Array.isArray(previousSnapshot.allowed_scopes)
      ? previousSnapshot.allowed_scopes
      : [];
    if (evidence.verdict === 'approve' &&
      (!evidence.grantScope || !allowedScopes.includes(evidence.grantScope))) {
      failProjection();
    }
    const draft: Wire = { ...previousSnapshot };
    delete draft.revision;
    draft.state = 'resolved';
    draft.resolution = {
      verdict: evidence.verdict,
      ...(evidence.verdict === 'approve' ? { grant_scope: evidence.grantScope } : {}),
      ...(evidence.verdict === 'deny' && evidence.reason ? { reason: cleanText(evidence.reason, 500) } : {}),
      resolved_by: evidence.resolvedBy ?? { origin: 'local' },
      resolved_at: normalizeTimestamp(evidence.resolvedAt),
    };
    approvals.push(materializeResource(context, resourceKey, draft, true));
  }
  return approvals;
};

export const projectDesktopSnapshots = (
  input: DesktopProjectionInput,
  persistedProjectionState: ProjectionState | null | undefined,
  now: string | Date,
): DesktopProjectionResult => {
  const observedAt = normalizeTimestamp(now);
  assertSourceId(input.instance.instanceId, true, 'instance');
  assertSourceId(input.workspace.workspaceId, true, 'workspace');
  const previous = persistedProjectionState?.version === 1
    ? persistedProjectionState
    : { version: 1 as const, resources: {} };
  const context: ProjectionContext = {
    now: observedAt,
    previous,
    next: { version: 1, resources: { ...previous.resources } },
  };
  const projectsById = new Map(input.projects.map((project) => [project.id, project]));
  if (projectsById.size !== input.projects.length) failProjection();

  const instance = materializeResource(context, `instance:${input.instance.instanceId}`, {
    contract_version: CONTRACT_VERSION,
    type: 'instance',
    ref: { type: 'instance', instance_id: input.instance.instanceId },
    label: cleanText(input.instance.label, 120),
    connection_state: input.instance.connectionState,
    supported_contract_versions: [CONTRACT_VERSION],
  });
  const workspace = materializeResource(context, `workspace:${input.workspace.workspaceId}`, {
    contract_version: CONTRACT_VERSION,
    type: 'workspace',
    ref: {
      type: 'workspace',
      instance_id: input.instance.instanceId,
      workspace_id: input.workspace.workspaceId,
    },
    label: cleanText(input.workspace.label, 120),
  });
  const projects = input.projects.map((project) => {
    assertSourceId(project.id, true, 'project');
    return materializeResource(context, `project:${project.id}`, {
      contract_version: CONTRACT_VERSION,
      type: 'project',
      ref: {
        type: 'project',
        instance_id: input.instance.instanceId,
        workspace_id: input.workspace.workspaceId,
        project_id: project.id,
      },
      label: cleanText(project.name, 120),
      state: project.status,
      repository_state: mapRepositoryState(project.gitSetupState),
    });
  });

  return {
    snapshots: {
      instance,
      workspace,
      projects,
      toolApprovals: approvalResources(input, context),
    },
    state: context.next,
  };
};
