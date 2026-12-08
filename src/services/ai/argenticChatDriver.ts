import * as runtime from '../ipc/argenticChat';
import type { ChatHarnessOutcome, ChatHarnessReply, ChatHarnessRequest } from '../ipc/argenticChat';
import type { ToolCall } from './contracts';

interface ChatPorts {
  maxTurns: number | null;
  nextTurn(reminders: readonly string[]): Promise<ToolCall[]>;
  runTools(): Promise<{ text: string; stop: boolean }>;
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
  const cancel = () => ipc.cancelArgenticChat(runId).catch(error => { failure ??= error; });
  const reply = async (request: ChatHarnessRequest) => {
    if (!running) return;
    let result: ChatHarnessReply;
    try {
      if (ports.signal?.aborted) {
        await cancel();
        return;
      }
      if (request.kind === 'turn') {
        const calls = await ports.nextTurn(request.reminders);
        result = { kind: 'turn', calls: calls.map(({ id, function: call }) => ({ id, ...call })) };
      } else {
        result = { kind: 'tool', ...(await ports.runTools()) };
      }
    } catch (error) {
      failure ??= error;
      result = { kind: 'failed' };
    }
    if (!running || ports.signal?.aborted) return;
    try {
      await ipc.replyToArgenticChat(runId, request.sequence, result);
    } catch (error) {
      failure ??= error;
      await cancel();
    }
  };
  const onAbort = () => { void cancel(); };
  ports.signal?.addEventListener('abort', onAbort, { once: true });
  let outcome: ChatHarnessOutcome;
  try {
    outcome = await ipc.runArgenticChat(runId, ports.maxTurns, request => {
      active = active.then(() => reply(request));
    });
  } catch (error) {
    running = false;
    const originalFailure = failure ?? error;
    await Promise.all([cancel(), active]);
    throw originalFailure;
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
