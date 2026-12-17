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
  expect(harnessMessage(image)).toEqual({ User: expect.stringMatching(/^Describe\n\[image:[a-f0-9-]+\]$/) });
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

test('compaction identifies surviving attachments even when their captions are identical', () => {
  const image = (url: string): StreamMessage => ({ role: 'user', content: [
    { type: 'text', text: 'Analyse' }, { type: 'image_url', image_url: { url } },
  ] });
  const a = image('private-image-A');
  const b = image('private-image-B');
  const current: StreamMessage = { role: 'user', content: 'Continue' };
  const history = [a, b, current].map(harnessMessage);
  expect(history[0]).not.toEqual(history[1]);
  expect(JSON.stringify(history)).not.toContain('private-image');
  for (const [index, original] of [a, b].entries()) {
    const restored = projectHarnessHistory([history[index], history[2]], [a, b, current]);
    expect(restored[0]).toBe(original);
    expect(projectHarnessHistory([history[index]], restored)[0]).toBe(original);
  }
});

test('ambiguous signed items are omitted when one occurrence disappears', () => {
  const signed = (id: string): StreamMessage => ({
    role: 'assistant', content: 'Done', provider_input_items: [{ signed: id }],
  });
  const previous = [signed('first'), signed('second')];
  expect(projectHarnessHistory(previous.map(harnessMessage), previous)).toEqual(previous);
  expect(projectHarnessHistory([harnessMessage(previous[0])], previous)[0].provider_input_items).toBeUndefined();
  const outputs = previous.map(item => ({ ...item, role: 'tool' as const, tool_call_id: 'a' }));
  const page = { Tool: { call_id: 'a', content: JSON.stringify({ text: 'Done', next_cursor: null }) } };
  expect(projectHarnessHistory([page], outputs)[0].provider_input_items).toBeUndefined();
});
