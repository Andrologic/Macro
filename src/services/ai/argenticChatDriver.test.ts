import { afterEach, expect, test } from 'bun:test';
import { type Channel } from '@tauri-apps/api/core';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import type { ChatHarnessReply, ChatHarnessRequest } from '../ipc/argenticChat';
import { driveArgenticChat } from './argenticChatDriver';

afterEach(clearMocks);

test('the desktop driver settles a tool batch before the next provider turn', async () => {
  const events: string[] = [];
  let channel: Channel<ChatHarnessRequest>;
  let runId: unknown;
  let finish!: (value: 'complete') => void;
  const finished = new Promise<'complete'>(resolve => { finish = resolve; });
  mockIPC((command, args) => {
    const payload = args as { runId: string; channel: Channel<ChatHarnessRequest>; sequence: number; reply: ChatHarnessReply };
    if (command === 'ai_run_argentic_chat') {
      runId = payload.runId;
      channel = payload.channel;
      channel.onmessage({ kind: 'turn', sequence: 1 });
      return finished;
    }
    expect(command).toBe('ai_reply_argentic_chat');
    expect(payload.runId).toBe(runId);
    if (payload.sequence === 1) {
      expect(payload.reply).toEqual({ kind: 'turn', text: '', calls: [{ id: 'tool', name: 'read', arguments: '{"path":"fixture"}' }] });
      channel.onmessage({ kind: 'tools', sequence: 2 });
    } else if (payload.sequence === 2) {
      expect(payload.reply).toEqual({ kind: 'tool', text: 'result', stop: false });
      channel.onmessage({ kind: 'turn', sequence: 3 });
    } else {
      expect(payload.reply).toEqual({ kind: 'turn', text: 'done', calls: [] });
      finish('complete');
    }
  });
  const result = await driveArgenticChat({
    maxTurns: 3,
    nextTurn: async () => {
      events.push('turn');
      return events.length === 1
        ? { text: '', calls: [{ type: 'function', id: 'tool', function: { name: 'read', arguments: '{"path":"fixture"}' } }] }
        : { text: 'done', calls: [] };
    },
    runTools: async () => {
      events.push('tools');
      return { text: 'result', stop: false };
    },
  });
  expect(result).toBe('complete');
  expect(events).toEqual(['turn', 'tools', 'turn']);
});
