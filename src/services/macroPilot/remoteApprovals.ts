import { remoteApprovalDisplay } from './approvalPolicy';
import type { PendingToolApproval } from '../../types';
import type { DesktopToolApprovalPayload } from './desktopActions';
import type { ChatTarget } from './remoteChat';
import { PilotClientError } from './clientError';
import { stableJson, type Resource, type Wire } from './protocol';

export type ApprovalPageRequest = {
  contract_version: '1.0'; type: 'page_request'; item_type: 'tool_approval';
  scope: ChatTarget; limit: number; cursor?: string;
};

export interface ApprovalControl {
  key: string;
  approval: Omit<PendingToolApproval, 'rememberKey'>;
  expires: number;
  canApprove: boolean;
  resolve(decision: 'once' | 'deny', reason?: string): Promise<void>;
}

type ApprovalResource = Resource & {
  state: string; tool_id: string; summary: string; risk_level: PendingToolApproval['riskLevel'] | 'balanced';
  action_group: PendingToolApproval['actionGroup']; is_destructive: boolean;
  allowed_scopes: string[]; expires_at?: string;
};

// Require one unambiguous pending request across the validated conversation pages.
export async function readApproval(
  ref: ChatTarget, now: () => number,
  read: (request: ApprovalPageRequest, expires: number) => Promise<Wire>,
  resolve: (target: Resource['ref'], revision: number, payload: DesktopToolApprovalPayload, expires: number) => Promise<void>,
): Promise<ApprovalControl | undefined> {
  const invalid = () => new PilotClientError('invalid_response');
  const scope = { ...ref };
  const cursors = new Set<string>();
  const deadline = now() + 60_000;
  let cursor: string | undefined;
  let pending: ApprovalResource | undefined;
  do {
    const page = await read({ contract_version: '1.0', type: 'page_request', item_type: 'tool_approval',
      scope, limit: 50, ...(cursor ? { cursor } : {}) }, deadline);
    if (page.type !== 'page' || page.item_type !== 'tool_approval' ||
        !Array.isArray(page.items) || page.items.length > 50) throw invalid();
    for (const item of page.items as ApprovalResource[]) {
      if (item.ref.instance_id !== scope.instance_id || item.ref.conversation_id !== scope.conversation_id ||
          !Number.isSafeInteger(item.revision)) throw invalid();
      if (item.state !== 'pending') continue;
      if (pending) throw invalid();
      pending = item;
    }
    if (!page.has_more) break;
    if (typeof page.next_cursor !== 'string' || cursors.has(page.next_cursor)) throw invalid();
    if (cursors.size >= 9) throw new PilotClientError('resource_limit');
    cursor = page.next_cursor;
    cursors.add(cursor);
  } while (cursor);
  if (!pending) return;
  const { ref: target, revision, allowed_scopes } = pending;
  const expires = pending.expires_at ? Math.min(Date.parse(pending.expires_at), deadline) : deadline;
  if (!Number.isFinite(expires) || expires <= now()) return;
  const display = remoteApprovalDisplay(pending);
  const canApprove = display.canApprove && allowed_scopes.includes('once');
  return {
    canApprove, key: stableJson([target, revision]), expires,
    approval: {
      conversationId: target.conversation_id, assistantMessageId: target.assistant_message_id, toolCallId: target.tool_call_id,
      toolId: pending.tool_id, summary: display.summary, isDestructive: pending.is_destructive,
      actionGroup: pending.action_group, riskLevel: pending.risk_level === 'balanced' ? 'automatic' : pending.risk_level,
      canApproveForConversation: false,
    },
    resolve: async (decision, reason) => {
      if (now() >= expires) throw new PilotClientError('snapshot_expired');
      if (decision !== 'deny' && (!canApprove || decision !== 'once')) throw new PilotClientError('forbidden');
      await resolve(target, revision, decision === 'once'
        ? { verdict: 'approve', grant_scope: 'once' }
        : { verdict: 'deny', ...(reason ? { reason } : {}) }, expires);
    },
  };
}
