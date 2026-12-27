import { pilotToolTracesList, pilotToolTraceRead } from '../tauriIpc';
import { pilotTaskId } from './taskIdentity';
import type { ConversationCaptures } from './conversationCaptures';
import type { ContentTool } from './contentProtocol';
import { exportDetailText, type TaskCompletionSource } from './taskCompletionHost';
import { stableJson } from './protocol';
const fail = (code: string): never => { throw new Error(code); };

/** Tool details of Chat conversations. Operate has no code tasks any more, so the
 * task side of the contract answers with an empty list and `not_found`. */
export function desktopTaskCompletionSource(instanceId: string, conversations: ConversationCaptures): TaskCompletionSource {
  return {
    cards: async () => [],
    load: async (kind, ref, policy, selection) => {
      const text = (value: string) => exportDetailText(value, policy);
      if (kind === 'tools') {
        if (!('conversation_id' in ref) || ref.instance_id !== instanceId) return fail('not_found');
        const catalog = await conversations.refreshCatalogMetadata(selection?.reliability ?? false);
        if (!catalog.refs.some(candidate => stableJson(candidate) === stableJson(ref))) return fail('not_found');
        const metadata = await pilotToolTracesList(ref.conversation_id);
        const items: ContentTool[] = [];
        const details = new Map<string, { messageId: string; traceIndex: number }>();
        for (const trace of metadata.traces) {
          const traceId = pilotTaskId(`trace/${JSON.stringify([trace.message_id, trace.tool_call_id])}`);
          if (details.has(traceId)) return fail('content_unavailable');
          details.set(traceId, { messageId: trace.message_id, traceIndex: trace.trace_index });
          items.push({ trace_id: traceId, message_id: pilotTaskId(trace.message_id), position: items.length,
            tool_name: text(trace.tool_name), status: trace.status, has_detail: trace.has_detail });
        }
        const current = await conversations.refreshCatalogMetadata(selection?.reliability ?? false);
        if (!current.refs.some(candidate => stableJson(candidate) === stableJson(ref))) return fail('not_found');
        return { fingerprint: [metadata.revision, metadata.traces], items, read: async id => {
          const target = details.get(id); if (!target) return null;
          const result = await pilotToolTraceRead({ conversationId: ref.conversation_id, ...target, expectedRevision: metadata.revision });
          if (result.revision !== metadata.revision) return fail('stale_revision');
          return result.detail;
        } };
      }
      return fail('not_found');
    },
    execute: async () => fail('not_found'),
  };
}
