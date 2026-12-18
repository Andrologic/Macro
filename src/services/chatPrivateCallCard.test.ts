import { afterEach, expect, it, spyOn } from 'bun:test';
import * as ipc from './ipc/mcp';
import { chatPrivateCallCard, replyToChatPrivateCall, runChatSecretStore } from './chatPrivateCall';

const request = {
  reason: 'Connect the customer base',
  fields: [{ name: 'DB_PASSWORD', label: 'Password', secret: true }],
  destination: { kind: 'store' as const, secretRefs: { DB_PASSWORD: 'macro-secret://mcp-env/clients/DB_PASSWORD' } },
};
const context = (revalidate: () => Promise<boolean>) => ({
  conversationId: 'conversation', assistantMessageId: 'message', signal: new AbortController().signal, revalidate,
});

function fakeStore() {
  let answer!: (outcome: ipc.PrivateCallOutcome) => void;
  const replies: [string, Record<string, string> | null][] = [];
  const start = spyOn(ipc, 'secretRequestStore').mockImplementation((_params, receive) =>
    new Promise(resolve => {
      answer = resolve;
      receive({ id: 'store-1', targets: [] });
    }));
  const reply = spyOn(ipc, 'mcpPrivateReply').mockImplementation(async (id, values) => {
    replies.push([id, values]);
    answer({ kind: 'declined' });
  });
  return {
    replies,
    answer: (outcome: ipc.PrivateCallOutcome) => answer(outcome),
    restore() {
      start.mockRestore();
      reply.mockRestore();
    },
  };
}

afterEach(() => chatPrivateCallCard.setState(null));

it('closes a request no longer allowed before the card appears', async () => {
  const store = fakeStore();
  const shown: unknown[] = [];
  const stop = chatPrivateCallCard.subscribe(() => shown.push(chatPrivateCallCard.getState()));
  try {
    await expect(runChatSecretStore(request, context(async () => false))).rejects.toThrow('no longer allowed');
    expect(shown.filter(Boolean)).toEqual([]);
    expect(store.replies).toEqual([['store-1', null]]);
  } finally {
    stop();
    store.restore();
  }
});

it('shows the card once the request is checked again', async () => {
  const store = fakeStore();
  try {
    const run = runChatSecretStore(request, context(async () => true));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(chatPrivateCallCard.getState()).toMatchObject({ kind: 'store', id: 'store-1', reason: request.reason });
    store.answer({ kind: 'expired' });
    expect(await run).toEqual({ kind: 'expired' });
    expect(chatPrivateCallCard.getState()).toBeNull();
  } finally {
    store.restore();
  }
});

it('cancels once when the turn stops during the check, and never shows the card', async () => {
  const store = fakeStore();
  const controller = new AbortController();
  let release!: (allowed: boolean) => void;
  const shown: unknown[] = [];
  const stop = chatPrivateCallCard.subscribe(() => shown.push(chatPrivateCallCard.getState()));
  try {
    const run = runChatSecretStore(request, {
      ...context(() => new Promise<boolean>(resolve => { release = resolve; })),
      signal: controller.signal,
    });
    controller.abort();
    release(false);
    expect(await run).toEqual({ kind: 'declined' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(shown.filter(Boolean)).toEqual([]);
    expect(store.replies).toEqual([['store-1', null]]);
  } finally {
    stop();
    store.restore();
  }
});

it('cancels once when the user refuses and the turn stops before Rust answers', async () => {
  const replies: [string, Record<string, string> | null][] = [];
  let answer!: (outcome: ipc.PrivateCallOutcome) => void;
  const start = spyOn(ipc, 'secretRequestStore').mockImplementation((_params, receive) =>
    new Promise(resolve => {
      answer = resolve;
      receive({ id: 'store-1', targets: [] });
    }));
  // Rust has not acknowledged the refusal yet when the turn stops.
  const reply = spyOn(ipc, 'mcpPrivateReply').mockImplementation(async (id, values) => {
    replies.push([id, values]);
  });
  const controller = new AbortController();
  try {
    const run = runChatSecretStore(request, { ...context(async () => true), signal: controller.signal });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(chatPrivateCallCard.getState()).toMatchObject({ id: 'store-1' });
    await replyToChatPrivateCall('store-1', null);
    controller.abort();
    await new Promise(resolve => setTimeout(resolve, 0));
    answer({ kind: 'declined' });
    expect(await run).toEqual({ kind: 'declined' });
    expect(replies).toEqual([['store-1', null]]);
  } finally {
    start.mockRestore();
    reply.mockRestore();
  }
});
