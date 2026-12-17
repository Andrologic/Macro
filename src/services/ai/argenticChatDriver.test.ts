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
        receive({ kind: 'tools', sequence: 2 });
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
  { kind: 'tools', sequence: 1 },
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
  expect(replies).toEqual([{ kind: 'failed' }]);
});
