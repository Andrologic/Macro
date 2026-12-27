import type { ConsumerLease, SharedConsumerReadPage } from './consumerConnections';
import type { ContentConversationRef } from './contentProtocol';
import type { consumerTimer } from './consumerPolicy';
import { PilotClientError } from './clientError';

type ReflectionPage = SharedConsumerReadPage<'conversation.reflections.read'>;

// The host validates visible reflection blocks separately from the answer.
// Read one coherent capture at a time, never concatenate successive snapshots.
export function watchLiveReflection(lease: ConsumerLease, ref: ContentConversationRef, messageId: string,
  current: () => boolean, update: (text: string) => void, now: () => number, timer: typeof consumerTimer) {
  const controller = new AbortController();
  const { signal } = controller;
  let cancelRefresh: (() => void) | undefined, cancelExpiry: (() => void) | undefined;
  const active = () => !signal.aborted && current();
  const read = async () => {
    if (!active()) return;
    let delay = 2000;
    try {
      const seen = new Set<string>();
      let previous: ReflectionPage | undefined;
      let text = '';
      let block: number | undefined;
      for (;;) {
        const cursor = previous?.response.result.page;
        const page: ReflectionPage = await lease.read('conversation.reflections.read', {
          ref, message_id: messageId,
          ...(cursor?.next_cursor ? { continuation: { snapshot_id: cursor.snapshot_id, cursor: cursor.next_cursor } } : {}),
        }, { signal, previous, seenIdentities: seen });
        if (!active()) return;
        const result = page.response.result;
        if (result.source !== 'active' || result.content_state !== 'available') {
          update('');
          if (result.source !== 'active' || result.content_state !== 'pending') return;
          break;
        }
        for (const fragment of result.items) {
          if (seen.has(fragment.fragment_id) || seen.size >= 256) throw new PilotClientError('invalid_response');
          seen.add(fragment.fragment_id);
          if (block !== undefined && block !== fragment.block_index) text += '\n\n';
          block = fragment.block_index;
          text += fragment.text;
        }
        if (result.page.next_cursor) {
          previous = page;
          continue;
        }
        const remaining = Math.min(Date.parse(result.page.expires_at) - Date.now(), (page.captureDeadline ?? Infinity) - now());
        if (remaining <= 0) throw new PilotClientError('snapshot_expired');
        cancelExpiry?.();
        cancelExpiry = timer(() => update(''), remaining);
        update(text);
        break;
      }
    } catch (error) {
      if (!active()) return;
      update('');
      if (error instanceof PilotClientError && ['forbidden', 'unauthorized', 'extension_unavailable', 'invalid_response'].includes(error.code)) return;
      delay = 5000;
    }
    if (active()) cancelRefresh = timer(() => { void read(); }, delay);
  };
  void read();
  return () => { controller.abort(); cancelRefresh?.(); cancelExpiry?.(); };
}
