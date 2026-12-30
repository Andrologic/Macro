import { describe, expect, it, mock } from 'bun:test';
import { isChatAdmissionFailure, MacroServiceError } from '../contracts/errors';
import { ProviderRuntimeError } from './providerErrors';
import { StreamStopUnconfirmedError } from './streamCancellation';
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
  return { options, request, dispatch, run: () => runToolCallingLoop(options, adapter, createStreamAccumulator(options)) };
}

describe('failed provider turn and attempt persistence', () => {
  async function failTurn(provider: Error, persistence: Error) {
    const h = fixture(3);
    h.request.mockRejectedValue(provider);
    h.options.onGenerationAttemptsUpdate = mock(async () => { throw persistence; });
    const failure = await h.run().catch((error: unknown) => error);
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(h.options.onGenerationAttemptsUpdate).toHaveBeenCalledTimes(1);
    return failure;
  }

  it('keeps both causes without exposing private diagnostics or inviting a retry', async () => {
    const provider = new ProviderRuntimeError('private response', { kind: 'network', retryable: true });
    const persistence = new Error('private storage path');
    const failure = await failTurn(provider, persistence);
    expect(failure).toBeInstanceOf(AggregateError);
    const aggregate = failure as AggregateError;
    expect(aggregate.errors[0]).toBe(provider);
    expect(aggregate.errors[1]).toBe(persistence);
    expect(aggregate.message).toContain('could not be saved');
    expect(String(failure) + JSON.stringify(failure)).not.toContain('private');
  });

  it('keeps the admission code that prevents replay', async () => {
    const admission = new MacroServiceError('CHAT_ADMISSION_UNCERTAIN', 'private receipt');
    const persistence = new Error('private storage path');
    const failure = await failTurn(admission, persistence);
    expect(failure).toBeInstanceOf(MacroServiceError);
    expect(isChatAdmissionFailure(failure)).toBe(true);
    expect((failure as MacroServiceError).code).toBe(admission.code);
    expect(((failure as MacroServiceError).details as AggregateError).errors).toEqual([admission, persistence]);
    expect(String(failure) + JSON.stringify(failure)).not.toContain('private');
  });

  it.each([true, false])('keeps the stop receipt when the provider owns it: %s', async providerOwnsStop => {
    const stop = new StreamStopUnconfirmedError('Stop pending');
    const other = new Error('Other failure');
    const failure = providerOwnsStop ? await failTurn(stop, other) : await failTurn(other, stop);
    expect(failure).toBe(stop);
    expect(stop.secondaryErrors[0]).toBe(other);
  });
});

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
    modelId: 'org/model', baseUrl: 'https://example.invalid', allowedToolIds: ['read', 'read_file'],
    messages: [{ role: 'user', content: 'Read both' }], onToolCall: dispatch,
    onToken() {}, onComplete() {}, onError() {},
    previewPendingSteers: () => [{ role: 'user', content: 'Keep this instruction' }],
    preparePendingSteers: mock(async () => [{ role: 'user' as const, content: 'Keep this instruction' }]),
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
        else if (sequence === 3) send({ sequence: 4, kind: 'prepare' });
        else if (sequence === 4) {
          expect(options.preparePendingSteers).not.toHaveBeenCalled();
          expect(reply.kind === 'prepared' && reply.history?.at(-1)).toEqual({ User: 'Keep this instruction' });
          send({ sequence: 5, kind: 'summary', messages: [], outputLimit: 256 });
        } else if (sequence === 5) {
          expect(reply).toEqual({ kind: 'failed' });
          send({ sequence: 6, kind: 'turn', reminders: [], history: [{ User: 'Stale summary' }] });
        } else {
          expect(reply).toMatchObject({ kind: 'turn', text: 'Done', calls: [] });
          done.resolve('complete');
        }
      } catch (error) { done.reject(error); }
    },
  });
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(options.preparePendingSteers).toHaveBeenCalledTimes(1);
});

async function runBudgetedTurn(mode: 'continuation' | 'guided' | 'missing' | 'copilot', limit: number) {
  const limits: Array<number | undefined> = [];
  const options: StreamingChatOptions = {
    providerAdmission: { kind: 'utility' }, providerId: 'fixture', providerType: mode === 'copilot' ? 'copilot' : 'openai',
    modelId: 'fixture', baseUrl: 'https://example.invalid', messages: [{ role: 'user', content: 'Start' }],
    onToken() {}, onComplete() {}, onError() {},
    guidedToolRetry: mode === 'guided' ? { requiredToolNames: ['read'], retrySystemPrompt: 'Use read' } : undefined,
  };
  const adapter: ToolCallingAdapter = {
    kind: 'generic', projectTool: result => result.content, afterToolResults() {},
    streamTurn: async ({ outputLimit }) => {
      limits.push(outputLimit);
      const first = limits.length === 1;
      return {
        result: {
          content: first ? 'Part one' : 'Part two', toolCalls: [],
          completionReason: first && mode !== 'guided' ? 'length' : 'completed',
          usage: first
            ? mode === 'missing' || mode === 'copilot' ? undefined : { promptTokens: 10, completionTokens: 100, cacheReadTokens: 4, reasoningTokens: 3 }
            : { promptTokens: 20, completionTokens: 6, cacheReadTokens: 7, reasoningTokens: 2 },
        },
        projectAssistant: () => ({ items: [] }),
      };
    },
  };
  const done = Promise.withResolvers<'complete'>();
  let reply: import('../ipc/argenticChat').ChatHarnessReply | undefined;
  const result = await runToolCallingLoop(options, adapter, createStreamAccumulator(options), {
    hasArgenticChatRuntime: () => true,
    runArgenticChat: async (_, __, send) => {
      send({ kind: 'turn', sequence: 1, reminders: [], outputLimit: limit });
      return done.promise;
    },
    replyToArgenticChat: async (_, __, value) => { reply = value; done.resolve('complete'); },
    cancelArgenticChat: async () => { done.resolve('complete'); },
  });
  return { limits, reply, result };
}

it.each(['continuation', 'guided'] as const)('charges every attempt against one %s budget', async mode => {
  const { limits, reply } = await runBudgetedTurn(mode, 106);
  expect(limits).toEqual([106, 6]);
  expect(reply).toMatchObject({ kind: 'turn', usage: {
    promptTokens: 30, completionTokens: 106, cacheReadTokens: 11, reasoningTokens: 5,
  } });
});

it('preserves partial output without starting a continuation when the allowance is spent', async () => {
  const { limits, result, reply } = await runBudgetedTurn('continuation', 100);
  expect(limits).toEqual([100]);
  expect(result).toMatchObject({ completionReason: 'length', visibleContent: 'Part one' });
  expect(reply).toMatchObject({ kind: 'turn', usage: { completionTokens: 100 } });
});

it('reserves estimated output and leaves incomplete measurements to the harness estimator', async () => {
  const { limits, reply } = await runBudgetedTurn('missing', 100);
  expect(limits).toEqual([100, 98]);
  expect(reply).toMatchObject({ kind: 'turn', usage: undefined });
});

it('does not reopen a Copilot session stopped on output-only usage', async () => {
  const { limits, result } = await runBudgetedTurn('copilot', 100);
  expect(limits).toEqual([100]);
  expect(result.completionReason).toBe('length');
});

it('waits for the harness verdict after a textual tool call and retains the real tool result', async () => {
  const text = '{"name":"list","parameters":{}}';
  const call = { id: 'real', name: 'read', arguments: '{"path":"fixture"}' };
  const dispatch = mock(async () => ({ kind: 'result' as const, result: 'REAL RESULT' }));
  const options: StreamingChatOptions = {
    providerAdmission: { kind: 'utility' }, providerId: 'fixture', providerType: 'openai',
    modelId: 'fixture', baseUrl: 'https://example.invalid', allowedToolIds: ['read'],
    messages: [{ role: 'user', content: 'Inspect' }], onToolCall: dispatch,
    onToken() {}, onComplete() {}, onError() {},
  };
  let turn = 0;
  const adapter: ToolCallingAdapter = {
    kind: 'generic', projectTool: result => result.content, afterToolResults() {},
    streamTurn: async ({ onDelta }) => {
      const current = ++turn;
      const content = [text, '', 'Finished'][current - 1];
      onDelta(content);
      return {
        result: { content, toolCalls: current === 2 ? [{ id: call.id, type: 'function',
          function: { name: call.name, arguments: call.arguments } }] : [] },
        projectAssistant: () => ({ items: [] }),
      };
    },
  };
  const done = Promise.withResolvers<'complete'>();
  let send!: Parameters<typeof import('../ipc/argenticChat').runArgenticChat>[2];
  const result = await runToolCallingLoop(options, adapter, createStreamAccumulator(options), {
    hasArgenticChatRuntime: () => true,
    cancelArgenticChat: async () => { done.resolve('complete'); },
    runArgenticChat: async (_, __, receive) => {
      send = receive;
      send({ sequence: 1, kind: 'turn', reminders: [] });
      return done.promise;
    },
    replyToArgenticChat: async (_, sequence, reply) => {
      if (sequence === 1) send({ sequence: 2, kind: 'turn', reminders: ['Use a structured call'] });
      else if (sequence === 2) send({ sequence: 3, kind: 'tools', call });
      else if (sequence === 3 && reply.kind === 'tool' && !reply.stop) {
        expect(reply.text).toBe('REAL RESULT');
        send({ sequence: 4, kind: 'turn', reminders: [] });
      } else done.resolve('complete');
    },
  });
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(result.visibleContent).toBe('Finished');
  expect(result.generationAttempts).toHaveLength(3);
  expect(result.toolTraces).toHaveLength(1);
  expect(result.providerInputItems).toContain('REAL RESULT');
});
