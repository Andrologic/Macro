import { StreamStopUnconfirmedError, preserveStreamStopError, withStreamCleanup } from "./streamCancellation";
import type { ProviderTurnState } from '../../types';
import { ARCHITECT_POST_TOOL_RETRY_SYSTEM_PROMPT } from '../../domains/chat/prompts';
import { getMacroToolRegistryEntry, type JsonSchema } from '../../shared/macroToolRegistry';
import { driveArgenticChat } from './argenticChatDriver';
import { normalizeChatMaxTurns } from '../chatTurnLimits';
import type { GenerationAttempt, StreamMessage, StreamingChatOptions, StreamingTurnResult, ToolCall, ToolResult, StreamCompletionReason } from './contracts';
import { createStreamAccumulator } from './streamAccumulator';
import { cloneStreamMessage, cloneProviderInputItems } from './jsonValues';
import { collectAllowedTools } from './toolDefinitions';
import { modelAllowedToolIds, MCP_DISCOVERY_DEFINITIONS } from '../mcp/toolDiscovery';
import { runToolBatch } from './toolCallRunner';
import { getValidToolCalls } from './toolCallProtocol';
import { INCOMPLETE_RECOVERY_PROMPT, isIncompleteCompletionReason, recoveredCompletionReason, shouldRetryMissingRequiredTool, stripContinuationOverlap } from './completionRecovery';
import { getMissingChatGptVisibleTurnSuffix } from './responsesCodec';
import { hasMeaningfulVisibleAssistantText, logArchitectToolOnlyOutcome, shouldRetryArchitectPostToolResponse } from './streamDiagnostics';

export type StreamAccumulator = ReturnType<typeof createStreamAccumulator>;

export interface LoopTurn {
  result: StreamingTurnResult;
  // Native tools can finish inside streamTurn, before the loop accepts its text.
  executedToolItems?: unknown[];
  executedToolNames?: string[];
  projectAssistant: (content: string, calls: ToolCall[], recovering: boolean, incomplete: boolean) => {
    items: unknown[];
    state?: ProviderTurnState;
  };
}

// The adapters own wire formats and transport retries. Turn limits, recovery,
// tools, interruptions and transcript accumulation have one owner below.
export interface ToolCallingAdapter {
  kind: 'native' | 'generic';
  streamTurn: (input: {
    messages: StreamMessage[];
    tools: unknown[];
    turnCount: number;
    recovering: boolean;
    onDelta: (delta: string) => void;
    onRetry?: () => Promise<void>;
  }) => Promise<LoopTurn | { stopped: string }>;
  projectTool: (result: ToolResult, calls: ToolCall[]) => unknown;
  afterToolResults: (messages: StreamMessage[], results: ToolResult[]) => void;
  assertTerminal?: (content: string, calls: ToolCall[]) => void;
}

export async function runToolCallingLoop(
  options: StreamingChatOptions,
  adapter: ToolCallingAdapter,
  accumulator: StreamAccumulator,
) {
  const originalAllowedTools = new Set(options.allowedToolIds ?? []);
  const allowedTools = new Set(modelAllowedToolIds(options.allowedToolIds ?? [], options.mcpTools ?? []));
  const tools = collectAllowedTools({
    allowedTools: originalAllowedTools,
    architectProject: options.architectProject,
    enableWebSearch: options.enableWebSearch ?? true,
    enableWebFetch: options.enableWebFetch ?? true,
    webSearchOptions: options.webSearchOptions,
    mcpTools: options.mcpTools,
    skillToolIds: options.skillToolIds,
    runnableSkillToolIds: options.runnableSkillToolIds,
  });
  const schemas = new Map<string, JsonSchema>();
  for (const name of allowedTools) {
    const entry = getMacroToolRegistryEntry(name);
    if (entry) schemas.set(name, entry.parameters);
  }
  for (const entry of MCP_DISCOVERY_DEFINITIONS) {
    if (allowedTools.has(entry.id)) schemas.set(entry.id, entry.parameters);
  }
  let messages = [...options.messages];
  const transcript: unknown[] = [];
  let providerTurnState: ProviderTurnState | undefined;
  const maxTurns = normalizeChatMaxTurns(options.maxTurns);
  let turnCount = 0;
  let guidedRetryCount = 0;
  let architectRetryCount = 0;
  let enforceGuidedRetry = Boolean(options.guidedToolRetry);
  let recoveryCause: 'length' | 'incomplete' | null = null;
  const usedToolNames = new Set<string>();
  const generationAttempts: GenerationAttempt[] = [];
  const attemptSessionId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
  let attemptSequence = 0;
  const recordAttempt = async (attempt: GenerationAttempt) => {
    generationAttempts.push(attempt);
    await options.onGenerationAttemptsUpdate?.(generationAttempts.map((item) => ({ ...item })));
  };
  // Native live context also contains completed results from a turn interrupted
  // before projectAssistant could add it to the settled transcript.
  const complete = (completionReason?: StreamCompletionReason) => ({
    ...accumulator.buildResult(),
    providerInputItems: cloneProviderInputItems(accumulator.snapshotLiveContext().providerInputItems ?? transcript),
    ...(providerTurnState ? { providerTurnState } : {}),
    ...(completionReason ? { completionReason } : {}),
    generationAttempts: generationAttempts.map((attempt) => ({ ...attempt })),
  });
  const consumeSteers = () => {
    if (maxTurns !== null && turnCount + 1 >= maxTurns) return false;
    if (options.hasPendingSteers?.()) { turnCount += 1; return true; }
    const steers = options.consumePendingSteers?.() ?? [];
    if (!steers.length) return false;
    messages.push(...steers.map(cloneStreamMessage));
    turnCount += 1;
    return true;
  };
  let final: ReturnType<typeof complete> | undefined;
  let dispatchTools: (() => Promise<string>) | undefined;
  const finish = (reason?: StreamCompletionReason) => {
    final = complete(reason);
    return [];
  };
  const nextTurn = async (reminders: readonly string[]): Promise<ToolCall[]> => {
    while (maxTurns === null || turnCount < maxTurns) {
      if (options.signal?.aborted || options.isRequestCurrent?.() === false) return finish();
      const recovering = recoveryCause !== null;
      const bufferOutput = enforceGuidedRetry || recovering;
      let streamedContent = '';
      let attemptId = `${attemptSessionId}:${++attemptSequence}`;
      // A transport retry changes generation attempts, not the request carrying its directions.
      const requestId = attemptId;
      const interruptedAttempt = (): GenerationAttempt => ({
        id: attemptId,
        status: bufferOutput ? 'abandoned' : 'partial',
        rawText: streamedContent,
        acceptedText: bufferOutput ? '' : streamedContent,
        costUsd: null,
      });
      if (turnCount > 0) {
        const pending = await options.preparePendingSteers?.(requestId) ?? [];
        if (options.signal?.aborted || options.isRequestCurrent?.() === false) return finish();
        messages.push(...pending.map(cloneStreamMessage));
      }
      options.onGenerationAttemptProgress?.(interruptedAttempt());
      if (options.signal?.aborted || options.isRequestCurrent?.() === false) return finish();
      let turn: Awaited<ReturnType<ToolCallingAdapter['streamTurn']>>;
      try {
        const reminderMessages = reminders.map((content): StreamMessage => ({ role: 'system', content }));
        turn = await adapter.streamTurn({
          messages: reminderMessages.length ? [...messages, ...reminderMessages] : messages, tools: recovering ? [] : tools, turnCount, recovering,
          onRetry: async () => {
            const previousAttempt = interruptedAttempt();
            await recordAttempt({ ...previousAttempt, status: previousAttempt.rawText ? previousAttempt.status : 'abandoned' });
            streamedContent = '';
            attemptId = `${attemptSessionId}:${++attemptSequence}`;
            options.onGenerationAttemptProgress?.(interruptedAttempt());
          },
          onDelta: (delta) => {
            streamedContent += delta;
            if (!bufferOutput) accumulator.appendProviderDelta(delta);
            options.onGenerationAttemptProgress?.(interruptedAttempt());
          },
        });
      } catch (error) {
        try { await recordAttempt(interruptedAttempt()); }
        catch (secondary) {
          if (error instanceof StreamStopUnconfirmedError) throw preserveStreamStopError(error, secondary);
          throw secondary;
        }
        throw error;
      }
      if (options.signal?.aborted) {
        await recordAttempt(interruptedAttempt());
        return finish();
      }
      if ('stopped' in turn) {
        await recordAttempt(interruptedAttempt());
        accumulator.appendSystemChunk(turn.stopped, true);
        return finish();
      }
      await options.onSteerRequestEnded?.(requestId);
      const result = turn.result;
      result.toolTraces?.forEach(accumulator.upsertToolTraceFromProvider);
      if (result.hiddenContext) accumulator.addHiddenContextBlock(result.hiddenContext);
      const content = result.content || streamedContent;
      const replayContent = recovering
        ? stripContinuationOverlap(accumulator.buildResult().visibleContent, content)
        : content;
      if (result.toolCalls.some(call => !call.id?.trim())) {
        await recordAttempt(interruptedAttempt());
        throw new Error('Provider returned a tool call without a stable call ID. Macro refused to execute the batch.');
      }
      const rawCalls = getValidToolCalls(result.toolCalls);
      const admissionUnresolved = result.admissionOutcome !== undefined && result.admissionOutcome !== 'completed';
      const incomplete = admissionUnresolved || isIncompleteCompletionReason(result.completionReason);
      const recoveryAttemptedTool = recovering && rawCalls.length > 0;
      const calls = incomplete || recoveryAttemptedTool ? [] : rawCalls;

      if (enforceGuidedRetry && !incomplete && !recovering && shouldRetryMissingRequiredTool(options.guidedToolRetry, calls, guidedRetryCount, turn.executedToolNames)) {
        await recordAttempt({ id: attemptId, status: 'abandoned', rawText: content, acceptedText: '', costUsd: null });
        // Reject the answer, not effects that already completed in the native turn.
        const executedItems = cloneProviderInputItems(turn.executedToolItems);
        if (executedItems?.length) {
          transcript.push(...executedItems);
          accumulator.setProviderContext({ providerInputItems: transcript, providerTurnState });
          messages.push({ role: 'assistant', content: '', provider_input_items: executedItems });
        }
        guidedRetryCount += 1;
        messages.push({ role: 'system', content: options.guidedToolRetry?.retrySystemPrompt || '' });
        turnCount += 1;
        continue;
      }
      enforceGuidedRetry = false;
      if (bufferOutput) {
        if (replayContent) accumulator.appendProviderDelta(replayContent);
      } else {
        const suffix = getMissingChatGptVisibleTurnSuffix(streamedContent, content);
        if (suffix) accumulator.appendProviderDelta(suffix);
      }
      accumulator.flushProviderDelta();
      await recordAttempt({
        id: attemptId,
        status: incomplete ? 'partial' : 'completed',
        rawText: content,
        acceptedText: replayContent,
        costUsd: null,
      });
      const transcriptStart = transcript.length;
      const projected = turn.projectAssistant(replayContent, [], recovering, incomplete);
      const requestProjection = calls.length ? turn.projectAssistant(replayContent, calls, recovering, incomplete) : projected;
      providerTurnState = projected.state ?? providerTurnState;
      if (replayContent.trim() || calls.length || projected.items.length) {
        if (projected.items.length) {
          transcript.push(...projected.items);
          accumulator.setProviderContext({ providerInputItems: transcript, providerTurnState });
        }
        messages.push({
          role: 'assistant', content: replayContent,
          ...(calls.length ? { tool_calls: calls } : {}),
          ...(requestProjection.items.length ? { provider_input_items: requestProjection.items } : {}),
          ...(requestProjection.state ? { provider_turn_state: requestProjection.state } : {}),
        });
      }
      if (!calls.length) {
        if (admissionUnresolved) return finish('admission_unresolved');
        if (incomplete && !recovering) {
          recoveryCause = result.completionReason === 'length' ? 'length' : 'incomplete';
          messages.push({ role: 'system', content: INCOMPLETE_RECOVERY_PROMPT });
          continue;
        }
        if (incomplete) return finish(result.completionReason);
        if (recoveryAttemptedTool) return finish('incomplete');
        // Keep native steering precedence while HTTP keeps its post-tool retry first.
        if (adapter.kind === 'native' && consumeSteers()) continue;
        const diagnostic = {
          mode: options.mode, usedToolNames, visibleContent: content,
          retryCount: architectRetryCount,
          ...(adapter.kind === 'native' ? { providerItems: projected.items } : {}),
        };
        if (shouldRetryArchitectPostToolResponse(diagnostic)) {
          logArchitectToolOnlyOutcome({ ...diagnostic, stage: 'retry' });
          architectRetryCount += 1;
          messages.push({ role: 'system', content: ARCHITECT_POST_TOOL_RETRY_SYSTEM_PROMPT });
          turnCount += 1;
          continue;
        }
        if (options.mode === 'Architect' && usedToolNames.size && !hasMeaningfulVisibleAssistantText(content)) {
          logArchitectToolOnlyOutcome({ ...diagnostic, stage: 'final-empty' });
        }
        if (adapter.kind === 'generic' && consumeSteers()) continue;
        adapter.assertTerminal?.(content, calls);
        return finish(recoveryCause ? recoveredCompletionReason(recoveryCause) : result.completionReason);
      }
      dispatchTools = async () => {
        const completedCalls: ToolCall[] = [];
        const completedItems: unknown[] = [];
        const { toolResults, interruptResolution } = await runToolBatch({
          calls, messages, options, allowedTools, schemas, accumulator,
          batchId: `${adapter.kind}-turn-${turnCount}`, usedToolNames,
          onCompletedResult: (toolResult) => {
            completedCalls.push(calls.find(call => call.id === toolResult.tool_call_id)!);
            const item = adapter.projectTool(toolResult, calls);
            completedItems.push(item);
            const progress = turn.projectAssistant(replayContent, completedCalls, recovering, incomplete);
            providerTurnState = progress.state ?? providerTurnState;
            transcript.splice(transcriptStart, transcript.length - transcriptStart, ...progress.items, ...completedItems);
            accumulator.setProviderContext({ providerInputItems: transcript, providerTurnState });
            messages.push({ role: 'tool', content: toolResult.content,
              tool_call_id: toolResult.tool_call_id,
              provider_input_items: [item] });
          },
        });
        if (interruptResolution) {
          accumulator.replaceVisibleContent(interruptResolution.visibleContent);
          finish();
          return "";
        }
        if (toolResults.length) {
          if (options.onBeforeFollowUpRequest) {
            const compacted = await options.onBeforeFollowUpRequest({
              reason: 'tool_results', messages: messages.map(cloneStreamMessage),
              turnCount, toolResultCount: toolResults.length,
            });
            const next = Array.isArray(compacted) ? compacted : compacted?.messages;
            if (Array.isArray(next)) messages = next.map(cloneStreamMessage);
          }
          adapter.afterToolResults(messages, toolResults);
        }
        turnCount += 1;
        if (maxTurns !== null && toolResults.length && turnCount >= maxTurns) {
          accumulator.settleRunningToolTracesUnknown();
          finish('tool_turn_limit');
        }
        return JSON.stringify(toolResults.map(result => result.content));
      };
      return calls;
    }
    return finish();
  };
  const runTools = async () => {
    if (options.signal?.aborted || options.isRequestCurrent?.() === false) {
      finish();
      return { text: '', stop: true };
    }
    const dispatch = dispatchTools;
    dispatchTools = undefined;
    if (!dispatch) throw new Error('Argentic requested tools without a completed provider turn.');
    const text = await dispatch();
    return { text, stop: final !== undefined };
  };
  return withStreamCleanup(async () => {
    try {
      const outcome = await driveArgenticChat({ maxTurns, nextTurn, runTools, signal: options.signal });
      if (outcome !== 'complete' && !final) {
        accumulator.settleRunningToolTracesUnknown();
        const reason = { turnLimit: 'tool_turn_limit', toolLoop: 'tool_loop', tokenLimit: 'length', turnTimeout: 'incomplete' } as const;
        return complete(reason[outcome]);
      }
      return final ?? complete();
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return complete();
      throw error;
    }
  }, () => options.onExecutionMessages?.(messages.map(cloneStreamMessage)));
}
