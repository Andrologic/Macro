import type { PendingToolApproval } from '../../types';
import { parseMCPToolId } from '../mcp/identifiers';

// A1 carries display text, never raw arguments. Only a complete, unambiguous
// invocation can be represented by its identifier alone. Older summaries are
// informational and must not be interpreted as executable instructions.
function invocation(toolId: string) {
  const identity = parseMCPToolId(toolId);
  if (!identity || !/^[a-z0-9_-]+$/.test(identity.serverId) || !/^[a-z0-9_-]+$/.test(identity.toolSlug)) return;
  const label = `${identity.serverId} / ${identity.toolSlug}`;
  return { ...identity, label, summary: `MCP · ${label} ()` };
}

export function completeInvocation(request: PendingToolApproval, call = invocation(request.toolId)) {
  const { args, mcpIdentity } = request;
  if (!call || request.recoveryState === 'interrupted' || request.isDestructive !== false || request.detail ||
      mcpIdentity?.serverId !== call.serverId || mcpIdentity.toolName !== call.toolSlug ||
      !args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) return;
  return call.summary;
}

export function approvalSummary(request: PendingToolApproval) {
  const call = invocation(request.toolId);
  return call ? completeInvocation(request, call) ?? `MCP · ${call.label}` : request.summary;
}

export function remoteApprovalDisplay(resource: { tool_id: string; summary: string; is_destructive: boolean }) {
  const call = invocation(resource.tool_id);
  const complete = call && call.summary === resource.summary;
  return {
    summary: call && (complete || resource.summary === `MCP · ${call.label}`) ? call.label : resource.summary,
    canApprove: Boolean(complete && !resource.is_destructive),
  };
}
