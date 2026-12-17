import * as runtime from '../ipc/argenticChat';
import type { ChatHarnessInput, HarnessCall, HarnessMessage, HarnessUsage, ChatHarnessOutcome, ChatHarnessReply, ChatHarnessRequest } from '../ipc/argenticChat';
import { combineStreamErrors, StreamStopUnconfirmedError } from './streamCancellation';
import type { ToolCall } from './contracts';

interface ChatPorts {
  maxTurns: number | null;
  input?: ChatHarnessInput;
  prepare?(history?: HarnessMessage[]): Promise<HarnessMessage[] | undefined>;
  nextTurn(reminders: readonly string[], history?: HarnessMessage[], outputLimit?: number): Promise<ToolCall[]>;
  turnDetails?(): { text: string; usage?: HarnessUsage };
  summarize?(messages: HarnessMessage[], outputLimit: number, signal: AbortSignal): Promise<{ text: string; usage?: HarnessUsage }>;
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
  const summaries = new Map<number, AbortController>();
  let cancelFailed = false;
  const cancelRequest = (sequence: number) => {
    // A failed summary is recoverable. A lost Stop must terminate the run.
    void ipc.replyToArgenticChat(runId, sequence, { kind: 'cancelled' }).catch(() => {});
  };
  const cancel = async () => {
    try {
      await ipc.cancelArgenticChat(runId);
    } catch (error) {
      // The long-running IPC waits for this very reply. Release the native
      // request when possible, but never wait on another broken transport.
      cancelFailed = true;
      if (pending !== undefined) cancelRequest(pending);
      disconnected.reject(error);
    }
  };
  const reply = async (request: Exclude<ChatHarnessRequest, { kind: 'cancelSummary' }>, summary?: AbortController) => {
    if (!running || summary?.signal.aborted) return;
    let result: ChatHarnessReply;
    try {
      if (ports.signal?.aborted) {
        await cancel();
        return;
      }
      if (request.kind === 'prepare') {
        if (!ports.prepare) throw new Error('Missing Chat instruction preparation');
        result = { kind: 'prepared', history: await ports.prepare(request.history ?? undefined) };
      } else if (request.kind === 'turn') {
        const calls = await ports.nextTurn(request.reminders, request.history, request.outputLimit);
        result = { kind: 'turn', ...ports.turnDetails?.(), calls: calls.map(({ id, function: call }) => ({ id, ...call })) };
      } else if (request.kind === 'summary') {
        if (!ports.summarize || !summary) throw new Error('Missing chat summary provider');
        result = { kind: 'turn', calls: [], ...(await ports.summarize(request.messages, request.outputLimit, summary.signal)) };
      } else {
        result = { kind: 'tool', ...(await ports.runTools(request.call)) };
      }
    } catch (error) {
      // Argentic can fall back to pruning on a failed summary. A missing
      // Stop receipt, however, must prevent any subsequent provider turn.
      if (error instanceof StreamStopUnconfirmedError) {
        failure = failure === undefined ? error : combineStreamErrors(failure, error);
        running = false;
        await cancel();
        return;
      }
      if (!summary) failure ??= error;
      result = { kind: 'failed' };
    }
    if (!running || summary?.signal.aborted || ports.signal?.aborted) return;
    try {
      await ipc.replyToArgenticChat(runId, request.sequence, result);
      if (pending === request.sequence) pending = undefined;
    } catch (error) {
      failure ??= error;
      await cancel();
    }
  };
  const abortSummaries = () => { for (const controller of summaries.values()) controller.abort(); };
  const onAbort = () => { abortSummaries(); void cancel(); };
  ports.signal?.addEventListener('abort', onAbort, { once: true });
  let outcome: ChatHarnessOutcome;
  try {
    outcome = await Promise.race([disconnected.promise, ipc.runArgenticChat(runId, ports.maxTurns, request => {
      if (request.kind === 'cancelSummary') {
        summaries.get(request.sequence)?.abort();
        return;
      }
      // A summary may expire while Stop is in flight. Fence its successor too.
      if (cancelFailed) return cancelRequest(request.sequence);
      pending = request.sequence;
      const summary = request.kind === 'summary' ? new AbortController() : undefined;
      if (summary) summaries.set(request.sequence, summary);
      active = active.then(() => reply(request, summary)).finally(() => { summaries.delete(request.sequence); });
    }, ports.input)]);
  } catch (error) {
    running = false;
    abortSummaries();
    const originalFailure = failure ?? error;
    if (!ports.signal?.aborted) void cancel();
    await active;
    if (failure === originalFailure) throw originalFailure;
    throw combineStreamErrors(failure, originalFailure);
  } finally {
    running = false;
    abortSummaries();
    ports.signal?.removeEventListener('abort', onAbort);
  }
  // An IPC cancellation can return before the existing provider/tool transport
  // has confirmed its own Stop. Keep that evidence in the frontend result.
  await active;
  if (failure !== undefined) throw failure;
  return outcome;
}
