import * as runtime from '../ipc/argenticChat';
import type { ChatHarnessInput, HarnessCall, HarnessMessage, HarnessUsage, ChatHarnessOutcome, ChatHarnessReply, ChatHarnessRequest } from '../ipc/argenticChat';
import { combineStreamErrors } from './streamCancellation';
import type { ToolCall } from './contracts';

interface ChatPorts {
  maxTurns: number | null;
  input?: ChatHarnessInput;
  nextTurn(reminders: readonly string[], history?: HarnessMessage[], outputLimit?: number): Promise<ToolCall[]>;
  turnDetails?(): { text: string; usage?: HarnessUsage };
  summarize?(messages: HarnessMessage[], outputLimit: number): Promise<{ text: string; usage?: HarnessUsage }>;
  runTools(call?: HarnessCall): Promise<{ text: string; stop: boolean; failed?: boolean }>;
  signal?: AbortSignal;
}

type ChatRuntime = Pick<typeof runtime, 'hasArgenticChatRuntime' | 'runArgenticChat' | 'replyToArgenticChat' | 'cancelArgenticChat'>;

export async function driveArgenticChat(ports: ChatPorts, ipc: ChatRuntime = runtime): Promise<ChatHarnessOutcome> {
  if (!ipc.hasArgenticChatRuntime()) {
    // The browser-only demo uses the same host callbacks without a Tauri process.
    while (!ports.signal?.aborted) {
      if (!(await ports.nextTurn([])).length) break;
      if ((await ports.runTools()).stop) break;
    }
    return 'complete';
  }
  if (ports.signal?.aborted) return 'complete';
  const runId = crypto.randomUUID();
  let running = true;
  let active: Promise<void> = Promise.resolve();
  let failure: unknown;
  const disconnected = Promise.withResolvers<never>();
  let pending: number | undefined;
  const cancel = async () => {
    try {
      await ipc.cancelArgenticChat(runId);
    } catch (error) {
      // The long-running IPC waits for this very reply. Release the native
      // request when possible, but never wait on another broken transport.
      if (pending !== undefined) {
        void ipc.replyToArgenticChat(runId, pending, { kind: 'failed' }).catch(() => {});
      }
      disconnected.reject(error);
    }
  };
  const reply = async (request: ChatHarnessRequest) => {
    if (!running) return;
    pending = request.sequence;
    let result: ChatHarnessReply;
    try {
      if (ports.signal?.aborted) {
        await cancel();
        return;
      }
      if (request.kind === 'turn') {
        const calls = await ports.nextTurn(request.reminders, request.history, request.outputLimit);
        result = { kind: 'turn', ...ports.turnDetails?.(), calls: calls.map(({ id, function: call }) => ({ id, ...call })) };
      } else if (request.kind === 'summary') {
        if (!ports.summarize) throw new Error('Missing chat summary provider');
        result = { kind: 'turn', calls: [], ...(await ports.summarize(request.messages, request.outputLimit)) };
      } else {
        result = { kind: 'tool', ...(await ports.runTools(request.call)) };
      }
    } catch (error) {
      failure ??= error;
      result = { kind: 'failed' };
    }
    if (!running || ports.signal?.aborted) return;
    try {
      await ipc.replyToArgenticChat(runId, request.sequence, result);
      pending = undefined;
    } catch (error) {
      failure ??= error;
      await cancel();
    }
  };
  const onAbort = () => { void cancel(); };
  ports.signal?.addEventListener('abort', onAbort, { once: true });
  let outcome: ChatHarnessOutcome;
  try {
    outcome = await Promise.race([disconnected.promise, ipc.runArgenticChat(runId, ports.maxTurns, request => {
      active = active.then(() => reply(request));
    }, ports.input)]);
  } catch (error) {
    running = false;
    const originalFailure = failure ?? error;
    if (!ports.signal?.aborted) void cancel();
    await active;
    throw combineStreamErrors(failure, originalFailure);
  } finally {
    running = false;
    ports.signal?.removeEventListener('abort', onAbort);
  }
  // An IPC cancellation can return before the existing provider/tool transport
  // has confirmed its own Stop. Keep that evidence in the frontend result.
  await active;
  if (failure !== undefined) throw failure;
  return outcome;
}
