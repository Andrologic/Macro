import { expect, test } from 'bun:test';
import type { ChatHarnessReply, ChatHarnessRequest } from '../ipc/argenticChat';
import { driveArgenticChat } from './argenticChatDriver';

test('the desktop driver settles a tool batch before the next provider turn', async () => {
  const events: string[] = [];
  let receive: (request: ChatHarnessRequest) => void;
  let runId: string;
  let finish!: (value: 'complete') => void;
  const finished = new Promise<'complete'>(resolve => { finish = resolve; });
  const ipc = {
    hasArgenticChatRuntime: () => true,
    cancelArgenticChat: async () => {},
    runArgenticChat: (id: string, _: number | null, port: (request: ChatHarnessRequest) => void) => {
      runId = id;
      receive = port;
      receive({ kind: 'turn', sequence: 1, reminders: [] });
      return finished;
    },
    replyToArgenticChat: async (id: string, sequence: number, reply: ChatHarnessReply) => {
      expect(id).toBe(runId);
      if (sequence === 1) {
        expect(reply).toEqual({ kind: 'turn', calls: [{ id: 'tool', name: 'read', arguments: '{"path":"fixture"}' }] });
        receive({ kind: 'tools', sequence: 2, call: { id: 'tool', name: 'read', arguments: '{"path":"fixture"}' } });
      } else if (sequence === 2) {
        expect(reply).toEqual({ kind: 'tool', text: 'result', stop: false });
        receive({ kind: 'turn', sequence: 3, reminders: ['Use the tool result.'] });
      } else {
        expect(reply).toEqual({ kind: 'turn', calls: [] });
        finish('complete');
      }
    },
  };
  const result = await driveArgenticChat({
    maxTurns: 3,
    nextTurn: async (reminders) => {
      expect(reminders).toEqual(events.length ? ['Use the tool result.'] : []);
      events.push('turn');
      return events.length === 1
        ? [{ type: 'function', id: 'tool', function: { name: 'read', arguments: '{"path":"fixture"}' } }]
        : [];
    },
    runTools: async () => {
      events.push('tools');
      return { text: 'result', stop: false };
    },
  }, ipc);
  expect(result).toBe('complete');
  expect(events).toEqual(['turn', 'tools', 'turn']);
});

test.each([
  { kind: 'turn', sequence: 1, reminders: [] },
  { kind: 'tools', sequence: 1, call: { id: 'a', name: 'read', arguments: '{}' } },
] satisfies ChatHarnessRequest[])('stop waits for the active callback and suppresses its late reply ($kind)', async request => {
  const signal = new AbortController();
  const started = Promise.withResolvers<void>();
  const callback = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<'complete'>();
  const wait = async () => { started.resolve(); await callback.promise; };
  let replies = 0;
  let settled = false;
  const result = driveArgenticChat({
    maxTurns: null,
    signal: signal.signal,
    nextTurn: async () => { await wait(); return []; },
    runTools: async () => { await wait(); return { text: '', stop: true }; },
  }, {
    hasArgenticChatRuntime: () => true,
    runArgenticChat: async (_, __, receive) => { receive(request); return stopped.promise; },
    cancelArgenticChat: async () => { stopped.resolve('complete'); },
    replyToArgenticChat: async () => { replies += 1; },
  }).finally(() => { settled = true; });
  await started.promise;
  signal.abort();
  await stopped.promise;
  expect(settled).toBe(false);
  callback.resolve();
  expect(await result).toBe('complete');
  expect(replies).toBe(0);
});

test('the driver returns the provider failure after replying to the harness', async () => {
  const original = new Error('test provider failure');
  const stopped = Promise.withResolvers<'complete'>();
  const replies: ChatHarnessReply[] = [];
  const result = driveArgenticChat({
    maxTurns: null,
    nextTurn: async () => { throw original; },
    runTools: async () => { throw new Error('Unexpected tool call'); },
  }, {
    hasArgenticChatRuntime: () => true,
    runArgenticChat: async (_, __, receive) => {
      receive({ kind: 'turn', sequence: 1, reminders: [] });
      return stopped.promise;
    },
    cancelArgenticChat: async () => { stopped.resolve('complete'); },
    replyToArgenticChat: async (_, __, reply) => {
      replies.push(reply);
      stopped.reject(new Error('Harness stopped'));
    },
  });
  await expect(result).rejects.toBe(original);
  expect(replies).toEqual([{ kind: 'failed' }]);
});

test('the driver cancels the harness after losing its run RPC', async () => {
  const dropped = new Error('RPC disconnected');
  const cancelled: string[] = [];
  let started = '';
  const result = driveArgenticChat({
    maxTurns: null,
    nextTurn: async () => { throw new Error('Unexpected turn'); },
    runTools: async () => { throw new Error('Unexpected tool call'); },
  }, {
    hasArgenticChatRuntime: () => true,
    runArgenticChat: async id => { started = id; throw dropped; },
    cancelArgenticChat: async id => { cancelled.push(id); },
    replyToArgenticChat: async () => { throw new Error('Unexpected reply'); },
  });
  await expect(result).rejects.toBe(dropped);
  expect(cancelled).toEqual([started]);
});

test('failed cancellation releases the pending native turn even if the run RPC never settles', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const callback = Promise.withResolvers<void>();
  const failed = new Error('Cancel transport lost');
  const replies: ChatHarnessReply[] = [];
  const result = driveArgenticChat({
    maxTurns: null, signal: controller.signal,
    nextTurn: async () => { started.resolve(); await callback.promise; return []; },
    runTools: async () => { throw new Error('Unexpected tool call'); },
  }, {
    hasArgenticChatRuntime: () => true,
    runArgenticChat: async (_, __, receive) => {
      receive({ kind: 'turn', sequence: 1, reminders: [] });
      return new Promise<never>(() => {});
    },
    cancelArgenticChat: async () => { throw failed; },
    replyToArgenticChat: async (_, sequence, reply) => {
      expect(sequence).toBe(1);
      replies.push(reply);
    },
  });
  await started.promise;
  controller.abort();
  callback.resolve();
  await expect(result).rejects.toBe(failed);
  expect(replies).toEqual([{ kind: 'cancelled' }]);
});

test('lost Stop during a summary terminates the native request and fences a racing turn', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const replies: [number, ChatHarnessReply][] = [];
  let receive!: (request: ChatHarnessRequest) => void;
  let turns = 0;
  const result = driveArgenticChat({
    maxTurns: 3, signal: controller.signal,
    summarize: async (_, __, signal) => {
      started.resolve();
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      throw new Error('Summary stopped');
    },
    nextTurn: async () => { turns++; return []; },
    runTools: async () => { throw new Error('Unexpected tool'); },
  }, {
    hasArgenticChatRuntime: () => true,
    runArgenticChat: async (_, __, send) => {
      receive = send;
      send({ kind: 'summary', sequence: 1, messages: [], outputLimit: 256 });
      return new Promise<never>(() => {});
    },
    cancelArgenticChat: async () => { throw new Error('Lost Stop'); },
    replyToArgenticChat: async (_, sequence, reply) => { replies.push([sequence, reply]); },
  });
  await started.promise;
  controller.abort();
  await expect(result).rejects.toThrow('Lost Stop');
  receive({ kind: 'turn', sequence: 2, reminders: [] });
  expect(replies).toEqual([[1, { kind: 'cancelled' }], [2, { kind: 'cancelled' }]]);
  expect(turns).toBe(0);
});

test('forwards a tool-free summary separately from the visible turn and reports real usage', async () => {
  const done = Promise.withResolvers<'complete'>();
  const replies: ChatHarnessReply[] = [];
  const usage = { promptTokens: 321, completionTokens: 41, cacheReadTokens: 110 };
  const history = [{ User: 'Earlier conversation summary' }, { User: 'Current request' }];
  const input = { model: 'fixture', messages: [{ User: 'Original request' }], tools: [], contextWindow: 8192 };
  await driveArgenticChat({
    maxTurns: 3, input,
    summarize: async (messages, limit) => {
      expect(messages).toEqual([{ System: 'Summarize' }, { User: 'Earlier text' }]);
      expect(limit).toBe(512);
      return { text: 'Short summary', usage };
    },
    nextTurn: async (reminders, compacted, limit) => {
      expect(reminders).toEqual([]);
      expect(compacted).toEqual(history);
      expect(limit).toBe(2048);
      return [];
    },
    turnDetails: () => ({ text: 'Final answer', usage }),
    runTools: async () => { throw new Error('Summaries must not execute tools'); },
  }, {
    hasArgenticChatRuntime: () => true,
    runArgenticChat: async (_, __, receive, seed) => {
      expect(seed).toBe(input);
      receive({ kind: 'summary', sequence: 1, outputLimit: 512, messages: [{ System: 'Summarize' }, { User: 'Earlier text' }] });
      receive({ kind: 'turn', sequence: 2, outputLimit: 2048, history, reminders: [] });
      return done.promise;
    },
    cancelArgenticChat: async () => {},
    replyToArgenticChat: async (_, sequence, reply) => {
      replies.push(reply);
      if (sequence === 2) done.resolve('complete');
    },
  });
  expect(replies).toEqual([
    { kind: 'turn', calls: [], text: 'Short summary', usage },
    { kind: 'turn', calls: [], text: 'Final answer', usage },
  ]);
});

test.each(['failed', 'expired'])('a %s summary does not poison the next turn', async mode => {
  const done = Promise.withResolvers<'complete'>();
  const started = Promise.withResolvers<void>();
  const replies: number[] = [];
  const result = await driveArgenticChat({
    maxTurns: 3,
    summarize: async (_, __, signal) => {
      started.resolve();
      if (mode === 'failed') throw new Error('summary unavailable');
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      return { text: 'Late summary' };
    },
    nextTurn: async () => [],
    turnDetails: () => ({ text: 'Done' }),
    runTools: async () => { throw new Error('unexpected tool'); },
  }, {
    hasArgenticChatRuntime: () => true,
    cancelArgenticChat: async () => {},
    runArgenticChat: async (_, __, receive) => {
      receive({ sequence: 1, kind: 'summary', messages: [], outputLimit: 256 });
      await started.promise;
      if (mode === 'expired') receive({ sequence: 1, kind: 'cancelSummary' });
      receive({ sequence: 2, kind: 'turn', reminders: [] });
      return done.promise;
    },
    replyToArgenticChat: async (_, sequence, reply) => {
      replies.push(sequence);
      if (sequence === 1) expect(reply).toEqual({ kind: 'failed' });
      if (sequence === 2) {
        expect(reply).toMatchObject({ kind: 'turn', text: 'Done' });
        done.resolve('complete');
      }
    },
  });
  expect(result).toBe('complete');
  expect(replies).toEqual(mode === 'expired' ? [2] : [1, 2]);
});

test('a summary without a Stop receipt prevents the follow-up turn', async () => {
  const { StreamStopUnconfirmedError } = await import('./streamCancellation');
  const error = new StreamStopUnconfirmedError('Stop is unconfirmed');
  const done = Promise.withResolvers<'complete'>();
  let turns = 0;
  const result = driveArgenticChat({
    maxTurns: 3,
    summarize: async () => { throw error; },
    nextTurn: async () => { turns++; return []; },
    runTools: async () => { throw new Error('unexpected tool'); },
  }, {
    hasArgenticChatRuntime: () => true,
    cancelArgenticChat: async () => { done.resolve('complete'); },
    runArgenticChat: async (_, __, receive) => {
      receive({ sequence: 1, kind: 'summary', messages: [], outputLimit: 256 });
      receive({ sequence: 2, kind: 'turn', reminders: [] });
      return done.promise;
    },
    replyToArgenticChat: async () => { throw new Error('unexpected reply'); },
  });
  await expect(result).rejects.toBe(error);
  expect(turns).toBe(0);
});
