import type { StreamMessage, ToolCall } from './contracts';
import type { HarnessCall, HarnessMessage } from '../ipc/argenticChat';

export const harnessCall = ({ id, function: call }: ToolCall): HarnessCall => ({ id, name: call.name, arguments: call.arguments });

// Only an opaque reference crosses IPC. Retain neither the image bytes nor
// their fingerprint once the corresponding attachment is gone.
const imageReferences = new WeakMap<object, string>();
function imageReference(part: object): string {
  let reference = imageReferences.get(part);
  if (!reference) {
    reference = `[image:${crypto.randomUUID()}]`;
    imageReferences.set(part, reference);
  }
  return reference;
}

export function harnessMessage(message: StreamMessage): HarnessMessage {
  // Binary attachments and signed provider items stay in Macro. The harness
  // reasons over the text and tool protocol, never base64 image payloads.
  const text = typeof message.content === 'string' ? message.content
    : message.content.map(part => part.type === 'text' ? part.text : imageReference(part)).join('\n');
  switch (message.role) {
    case 'system': return { System: text };
    case 'user': return { User: text };
    case 'assistant': return { Assistant: { text, reasoning: '', calls: message.tool_calls?.map(harnessCall) ?? [], replay: null } };
    case 'tool': return { Tool: { call_id: message.tool_call_id ?? '', content: text } };
  }
}

// IPC transports may reorder object keys.
function messageKey(entry: HarnessMessage) {
  if ('Assistant' in entry) {
    const { text, reasoning, calls, replay } = entry.Assistant;
    return JSON.stringify(['assistant', text, reasoning, calls.map(c => [c.id, c.name, c.arguments]), replay]);
  }
  if ('Tool' in entry) return JSON.stringify(['tool', entry.Tool.call_id, entry.Tool.content]);
  return JSON.stringify(entry);
}

// Reattach provider-only data to surviving messages after native compaction.
// Never reuse an opaque tool item when its full payload has been shortened.
export function projectHarnessHistory(history: HarnessMessage[], previous: StreamMessage[]): StreamMessage[] {
  const originals = new Map<string, StreamMessage[]>();
  for (const message of previous) {
    const key = messageKey(harnessMessage(message));
    const entries = originals.get(key) ?? [];
    entries.push(message);
    originals.set(key, entries);
  }
  // Repeated text is not an identity for signed items. Only pair identical
  // projections in order when compaction retained every occurrence.
  const surviving = new Map<string, number>();
  for (const entry of history) {
    const key = messageKey(entry);
    surviving.set(key, (surviving.get(key) ?? 0) + 1);
  }
  for (const [key, entries] of originals) {
    if (surviving.get(key) !== entries.length) originals.delete(key);
  }
  return history.slice().reverse().map((entry): StreamMessage => {
    const original = originals.get(messageKey(entry))?.pop();
    if (original) return original;
    if ('Tool' in entry) {
      // Argentic serializes extension results as pages. Only reattach a
      // provider item if the ID and the entire original payload match.
      const pages = previous.filter(message => message.role === 'tool'
        && message.tool_call_id === entry.Tool.call_id
        && JSON.stringify({ text: message.content, next_cursor: null }) === entry.Tool.content);
      if (pages.length === 1 && surviving.get(messageKey(entry)) === 1) return pages[0];
    }
    if ('System' in entry) return { role: 'system', content: entry.System };
    if ('User' in entry) return { role: 'user', content: entry.User };
    if ('Tool' in entry) return { role: 'tool', content: entry.Tool.content, tool_call_id: entry.Tool.call_id };
    const { text, calls } = entry.Assistant;
    return { role: 'assistant', content: text, tool_calls: calls.map(({ id, ...fn }) => ({ id, type: 'function', function: fn })) };
  }).reverse();
}
