import { expect, test } from 'bun:test';
import { harnessMessage, projectHarnessHistory } from './argenticChatContext';
import type { StreamMessage } from './contracts';

test('compaction retains signed items and images only for intact messages', () => {
  const image: StreamMessage = { role: 'user', content: [
    { type: 'text', text: 'Describe' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,fixture' } },
  ] };
  const assistant: StreamMessage = { role: 'assistant', content: 'Reading',
    tool_calls: [{ type: 'function', id: 'tool', function: { name: 'read', arguments: '{"path":"a"}' } }],
    provider_input_items: [{ signed: 'opaque' }] };
  const output: StreamMessage = { role: 'tool', tool_call_id: 'tool', content: 'long result', provider_input_items: [{ raw: 'long result' }] };
  expect(harnessMessage(image)).toEqual({ User: 'Describe\n[image]' });
  const result = projectHarnessHistory([
    { User: 'summary' }, harnessMessage(assistant),
    { Tool: { call_id: 'tool', content: 'preview' } }, harnessMessage(image),
  ], [{ role: 'user', content: 'old' }, assistant, output, image]);
  expect(result[1]).toBe(assistant);
  expect(result[2]).toEqual({ role: 'tool', tool_call_id: 'tool', content: 'preview' });
  expect(result[3]).toBe(image);
  expect(JSON.stringify(result)).not.toContain('long result');
});

test('only a complete Argentic page restores the original provider item', () => {
  const output: StreamMessage = { role: 'tool', tool_call_id: 'a', content: 'full', provider_input_items: [{ signed: true }] };
  const page = (cursor: string | null) => ({ Tool: { call_id: 'a', content: JSON.stringify({ text: 'full', next_cursor: cursor }) } });
  expect(projectHarnessHistory([page(null)], [output])[0]).toBe(output);
  expect(projectHarnessHistory([page('more')], [output])[0].provider_input_items).toBeUndefined();
});
