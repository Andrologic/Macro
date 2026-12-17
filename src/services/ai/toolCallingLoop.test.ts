import { describe, expect, it, mock } from 'bun:test';
import type { StreamingChatOptions } from './contracts';
import { createStreamAccumulator } from './streamAccumulator';
import { runToolCallingLoop, type ToolCallingAdapter } from './toolCallingLoop';

function fixture(maxTurns: number | null | undefined) {
  const dispatch = mock(async () => ({ kind: 'result' as const, result: 'Simulated read' }));
  const options: StreamingChatOptions = { providerAdmission: { kind: 'utility' },
    providerId: 'fixture', providerType: 'openai', modelId: 'fixture', baseUrl: 'https://example.invalid',
    messages: [], allowedToolIds: ['read'], maxTurns,
    onToken() {}, onComplete() {}, onError() {},
    onToolCall: dispatch,
  };
  const request = mock<ToolCallingAdapter['streamTurn']>(async ({ turnCount }) => ({
    result: {
      content: '',
      // End unrestricted runs without imposing a synthetic turn budget.
      toolCalls: turnCount < 52 ? [{ id: `read-${turnCount}`, type: 'function',
        function: { name: 'read', arguments: JSON.stringify({ path: `fixture-${turnCount}.txt` }) } }] : [],
    },
    projectAssistant: () => ({ items: [] }),
  }));
  const adapter: ToolCallingAdapter = {
    kind: 'generic', streamTurn: request, projectTool: result => result.content, afterToolResults() {},
  };
  return { request, dispatch, run: () => runToolCallingLoop(options, adapter, createStreamAccumulator(options)) };
}

describe('tool calling turn budgets', () => {
  it.each([[1, 3], [2, 3], [3, 3], [51, 50]])('keeps Chat normalization for maxTurns=%i', async (value, normalized) => {
    const h = fixture(value);
    expect((await h.run()).completionReason).toBe('tool_turn_limit');
    expect(h.request).toHaveBeenCalledTimes(normalized);
    expect(h.dispatch).toHaveBeenCalledTimes(normalized);
  });

  it.each([undefined, null])('keeps unlimited Chat maxTurns=%s', async value => {
    const h = fixture(value);
    expect((await h.run()).completionReason).not.toBe('tool_turn_limit');
    expect(h.request).toHaveBeenCalledTimes(53);
    expect(h.dispatch).toHaveBeenCalledTimes(52);
  });
});

it('routes individual desktop calls and preserves live instructions across native compaction', async () => {
  const calls = ['a', 'b'].map(id => ({ id, name: 'read', arguments: JSON.stringify({ path: id }) }));
  const usage = { promptTokens: 42, completionTokens: 12 };
  const secondStarted = Promise.withResolvers<void>();
  const dispatch = mock(async (_name: string, args: Record<string, unknown>) => {
    if (args.path === 'a') await secondStarted.promise;
    else secondStarted.resolve();
    return { kind: 'result' as const, result: 'result ' + args.path };
  });
  const options: StreamingChatOptions = {
    providerAdmission: { kind: 'utility' }, providerId: 'fixture', providerType: 'openai',
    modelId: 'org/model', baseUrl: 'https://example.invalid', allowedToolIds: ['read'],
    messages: [{ role: 'user', content: 'Read both' }], onToolCall: dispatch,
    onToken() {}, onComplete() {}, onError() {},
    onBeforeFollowUpRequest: async ({ messages }) => [...messages, { role: 'user', content: 'Keep this instruction' }],
  };
  const adapter: ToolCallingAdapter = {
    kind: 'generic', projectTool: result => result.content, afterToolResults() {},
    streamTurn: async ({ messages, turnCount, tools, summary }) => {
      if (summary) expect(tools).toEqual([]);
      else if (turnCount === 1) expect(messages.map(m => m.content)).toEqual([
        'Read both', 'Reading', 'result a', 'result b', 'Keep this instruction',
      ]);
      return {
        result: { usage, content: summary ? 'Summary' : turnCount ? 'Done' : 'Reading',
          toolCalls: summary || turnCount ? [] : calls.map(({ id, ...fn }) => ({ id, type: 'function', function: fn })) },
        projectAssistant: () => ({ items: [] }),
      };
    },
  };
  const done = Promise.withResolvers<'complete'>();
  let send!: Parameters<typeof import('../ipc/argenticChat').runArgenticChat>[2];
  await runToolCallingLoop(options, adapter, createStreamAccumulator(options), {
    hasArgenticChatRuntime: () => true, cancelArgenticChat: async () => {},
    runArgenticChat: async (_, __, receive, input) => {
      expect(input?.model).toBe('org/model');
      expect(input?.messages).toEqual([{ User: 'Read both' }]);
      expect(input?.tools.length).toBeGreaterThan(0);
      send = receive;
      send({ sequence: 1, kind: 'turn', reminders: [] });
      return done.promise;
    },
    replyToArgenticChat: async (_, sequence, reply) => {
      try {
        if (sequence === 1) expect(reply).toMatchObject({ kind: 'turn', text: 'Reading', usage, calls });
        if (sequence === 2 || sequence === 3) expect(reply).toMatchObject({ kind: 'tool', text: sequence === 2 ? 'result a' : 'result b' });
        if (sequence <= 2) send({ sequence: sequence + 1, kind: 'tools', call: calls[sequence - 1] });
        else if (sequence === 3) send({ sequence: 4, kind: 'summary', messages: [], outputLimit: 256 });
        else if (sequence === 4) {
          expect(reply).toEqual({ kind: 'failed' });
          send({ sequence: 5, kind: 'turn', reminders: [], history: [{ User: 'Stale summary' }] });
        } else {
          expect(reply).toMatchObject({ kind: 'turn', text: 'Done', calls: [] });
          done.resolve('complete');
        }
      } catch (error) { done.reject(error); }
    },
  });
  expect(dispatch).toHaveBeenCalledTimes(2);
});
