import { StreamStopUnconfirmedError, combineStreamErrors, withStreamCleanup } from './streamCancellation';
import { isChatAdmissionFailure, MacroServiceError, toServiceError } from '../contracts/errors';
import type { ProviderTurnState } from '../../types';
import { ARCHITECT_POST_TOOL_RETRY_SYSTEM_PROMPT } from '../../domains/chat/prompts';
import { getMacroToolRegistryEntry, type JsonSchema } from '../../shared/macroToolRegistry';
import type { HarnessCall, HarnessMessage, HarnessUsage } from '../ipc/argenticChat';
import { harnessMessage, projectHarnessHistory } from './argenticChatContext';
import { driveArgenticChat } from './argenticChatDriver';
import { estimateTextTokens } from '../contextTokenEstimation';
import { normalizeChatMaxTurns } from '../chatTurnLimits';
import type { GenerationAttempt, StreamMessage, StreamingChatOptions, StreamingTurnResult, ToolCall, ToolResult, StreamCompletionReason } from './contracts';
import { createStreamAccumulator } from './streamAccumulator';
import { cloneStreamMessage, cloneProviderInputItems } from './jsonValues';
import { collectAllowedTools } from './toolDefinitions';
import { modelAllowedToolIds, MCP_DISCOVERY_DEFINITIONS } from '../mcp/toolDiscovery';
import { runToolBatch, toolGroupSize } from './toolCallRunner';
import { getValidToolCalls } from './toolCallProtocol';
import { INCOMPLETE_RECOVERY_PROMPT, isIncompleteCompletionReason, recoveredCompletionReason, shouldRetryMissingRequiredTool, stripContinuationOverlap } from './completionRecovery';
import { getMissingChatGptVisibleTurnSuffix } from './responsesCodec';
import { hasMeaningfulVisibleAssistantText, logArchitectToolOnlyOutcome, shouldRetryArchitectPostToolResponse } from './streamDiagnostics';

// Only report measured usage when it covers the entire harness turn.
// Otherwise Argentic estimates the charge instead of accepting a partial total.
function addUsage(previous: HarnessUsage, current: HarnessUsage): HarnessUsage {
  const total: HarnessUsage = {
    promptTokens: previous.promptTokens + current.promptTokens,
    completionTokens: previous.completionTokens + current.completionTokens,
  };
  for (const key of ['cacheReadTokens', 'reasoningTokens'] as const) {
    if (previous[key] !== undefined && current[key] !== undefined) {
      total[key] = previous[key] + current[key];
    }
  }
  return total;
}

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
    outputLimit?: number;
    summary?: boolean;
    signal?: AbortSignal;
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
  runtime?: Parameters<typeof driveArgenticChat>[1],
) {
  const originalAllowedTools = new Set(options.allowedToolIds ?? []);
  const allowedTools = new Set(modelAllowedToolIds(options.allowedToolIds ?? [], options.mcpTools ?? []));
  const tools = collectAllowedTools({
    allowedTools: originalAllowedTools,
    architectProject: options.architectProject,
    enableWebFetch: options.enableWebFetch ?? true,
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
  // Once Macro adds instructions or replaces history independently, an older
  // native snapshot can no longer safely replace the provider context.
  let hostHistoryChanged = false;
  const consumeSteers = () => {
    if (maxTurns !== null && turnCount + 1 >= maxTurns) return false;
    if (options.hasPendingSteers?.()) { turnCount += 1; return true; }
    const steers = options.consumePendingSteers?.() ?? [];
    if (!steers.length) return false;
    hostHistoryChanged = true;
    messages.push(...steers.map(cloneStreamMessage));
    turnCount += 1;
    return true;
  };
  // A text-only answer is provisional until the harness accepts it. It may
  // request a structured tool call after seeing a call encoded as text.
  let candidate: { reason?: StreamCompletionReason; before: string } | undefined;
  let terminal: { reason?: StreamCompletionReason } | undefined;
  let dispatchTools: ((call?: HarnessCall) => Promise<{text: string; failed?: boolean}>) | undefined;
  let turnDetails: {text: string; usage?: HarnessUsage} = { text: '' };
  const finish = (reason?: StreamCompletionReason) => {
    terminal = { reason };
    return [];
  };
  let preview: StreamMessage[] | undefined;
  const prepare = async (history?: HarnessMessage[]) => {
    if (!options.preparePendingSteers || options.signal?.aborted || options.isRequestCurrent?.() === false) return;
    preview = options.previewPendingSteers?.();
    const pending = preview ?? [];
    if (pending.length) {
      if (history && !hostHistoryChanged) messages = projectHarnessHistory(history, messages);
      hostHistoryChanged = true;
    }
    return hostHistoryChanged ? [...messages, ...pending].map(harnessMessage) : undefined;
  };
  const nextTurn = async (reminders: readonly string[], history?: HarnessMessage[], outputLimit?: number): Promise<ToolCall[]> => {
    if (dispatchTools) throw new Error('Argentic requested another turn before the tool batch settled.');
    if (terminal) {
      turnDetails = { text: '' };
      return [];
    }
    if (candidate) {
      accumulator.replaceVisibleContent(candidate.before);
      candidate = undefined;
      const previous = generationAttempts.at(-1);
      if (previous) {
        previous.status = 'abandoned';
        previous.acceptedText = '';
        await options.onGenerationAttemptsUpdate?.(generationAttempts.map(attempt => ({ ...attempt })));
      }
      turnCount += 1;
    }
    if (history && !hostHistoryChanged) messages = projectHarnessHistory(history, messages);
    turnDetails = { text: '' };
    let missingUsage = false;
    let remainingOutput = outputLimit;
    while (maxTurns === null || turnCount < maxTurns) {
      if (options.signal?.aborted || options.isRequestCurrent?.() === false) return finish();
      const before = accumulator.visibleText();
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
        const pending = await options.preparePendingSteers?.(requestId, preview) ?? [];
        preview = undefined;
        if (options.signal?.aborted || options.isRequestCurrent?.() === false) return finish();
        if (pending.length) hostHistoryChanged = true;
        messages.push(...pending.map(cloneStreamMessage));
      }
      options.onGenerationAttemptProgress?.(interruptedAttempt());
      if (options.signal?.aborted || options.isRequestCurrent?.() === false) return finish();
      let turn: Awaited<ReturnType<ToolCallingAdapter['streamTurn']>>;
      try {
        const reminderMessages = reminders.map((content): StreamMessage => ({ role: 'system', content }));
        turn = await adapter.streamTurn({
          messages: reminderMessages.length ? [...messages, ...reminderMessages] : messages, tools: recovering ? [] : tools, turnCount, recovering, outputLimit: remainingOutput,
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
          if (error instanceof StreamStopUnconfirmedError || secondary instanceof StreamStopUnconfirmedError) {
            throw combineStreamErrors(error, secondary);
          }
          // Keep raw diagnostics off the public message and preserve admission's no-retry code.
          const failure = new AggregateError(
            [error, secondary],
            'The provider turn failed and the generation attempt could not be saved.',
          );
          const admission = [error, secondary].find(isChatAdmissionFailure);
          if (admission) throw new MacroServiceError(toServiceError(admission).code, failure.message, failure);
          throw failure;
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
      // Continuations, guided retries and steers share one native allowance.
      // Charge the raw completion before stripping any replay overlap.
      if (remainingOutput !== undefined) {
        // Copilot can stop on output-only SDK metrics. A length stop with
        // incomplete usage must not reopen that exhausted SDK allowance.
        const copilotLimit = options.providerType === 'copilot' && result.completionReason === 'length';
        remainingOutput -= result.usage?.completionTokens ?? (copilotLimit ? remainingOutput : estimateTextTokens(content));
      }
      const exhausted = remainingOutput !== undefined && remainingOutput <= 0;
      missingUsage ||= !result.usage;
      const usage = turnDetails.usage && result.usage ? addUsage(turnDetails.usage, result.usage) : result.usage;
      turnDetails = { text: replayContent, usage: missingUsage ? undefined : usage };
      const rawCalls = getValidToolCalls(result.toolCalls);
      if (new Set(rawCalls.map(call => call.id)).size !== rawCalls.length) {
        await recordAttempt(interruptedAttempt());
        throw new Error('Provider returned duplicate tool call IDs. Macro refused to execute the batch.');
      }
      if (result.toolCalls.some(call => !call.id?.trim())) {
        await recordAttempt(interruptedAttempt());
        throw new Error('Provider returned a tool call without a stable call ID. Macro refused to execute the batch.');
      }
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
        if (exhausted) return finish('length');
        guidedRetryCount += 1;
        hostHistoryChanged = true;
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
        if (incomplete && exhausted) return finish('length');
        if (incomplete && !recovering) {
          recoveryCause = result.completionReason === 'length' ? 'length' : 'incomplete';
          hostHistoryChanged = true;
          messages.push({ role: 'system', content: INCOMPLETE_RECOVERY_PROMPT });
          continue;
        }
        if (incomplete) return finish(result.completionReason);
        if (recoveryAttemptedTool) return finish('incomplete');
        // Keep native steering precedence while HTTP keeps its post-tool retry first.
        if (!exhausted && adapter.kind === 'native' && consumeSteers()) continue;
        const diagnostic = {
          mode: options.mode, usedToolNames, visibleContent: content,
          retryCount: architectRetryCount,
          ...(adapter.kind === 'native' ? { providerItems: projected.items } : {}),
        };
        if (shouldRetryArchitectPostToolResponse(diagnostic)) {
          if (exhausted) return finish('length');
          logArchitectToolOnlyOutcome({ ...diagnostic, stage: 'retry' });
          architectRetryCount += 1;
          hostHistoryChanged = true;
          messages.push({ role: 'system', content: ARCHITECT_POST_TOOL_RETRY_SYSTEM_PROMPT });
          turnCount += 1;
          continue;
        }
        if (options.mode === 'Architect' && usedToolNames.size && !hasMeaningfulVisibleAssistantText(content)) {
          logArchitectToolOnlyOutcome({ ...diagnostic, stage: 'final-empty' });
        }
        if (!exhausted && adapter.kind === 'generic' && consumeSteers()) continue;
        adapter.assertTerminal?.(content, calls);
        candidate = { before, reason: recoveryCause ? recoveredCompletionReason(recoveryCause) : result.completionReason };
        return [];
      }
      const completedCalls: ToolCall[] = [];
      const completedItems: unknown[] = [];
      const toolResults: ToolResult[] = [];
      const questionCount = calls.filter(call => call.function.name === 'question').length;
      // Only adjacent read-only calls from this admitted provider turn can
      // run together. The harness still receives each result once, in order.
      let delivered = 0;
      dispatchTools = async requested => {
        const index = delivered;
        const expected = calls[index];
        if (requested && (!expected || expected.id !== requested.id || expected.function.name !== requested.name
          || expected.function.arguments !== requested.arguments)) {
          throw new Error('Argentic requested a tool outside the admitted provider turn.');
        }
        const group = requested ? calls.slice(index, index + toolGroupSize(calls, index)) : calls;
        const { toolResults: results, interruptResolution } = index < toolResults.length
          ? { toolResults: [], interruptResolution: null }
          : await runToolBatch({
              calls: group, orderOffset: index, questionCount,
              messages, options, allowedTools, schemas, accumulator,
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
        toolResults.push(...results);
        const result = toolResults[index];
        const response = { text: result?.content ?? '', failed: result?.is_error };
        delivered += requested ? 1 : results.length;
        if (!interruptResolution && delivered < calls.length) return response;
        dispatchTools = undefined;
        if (interruptResolution) {
          accumulator.replaceVisibleContent(interruptResolution.visibleContent);
          finish();
          return response;
        }
        if (toolResults.length) {
          if (options.onBeforeFollowUpRequest) {
            const snapshot = messages.map(cloneStreamMessage);
            const compacted = await options.onBeforeFollowUpRequest({
              reason: 'tool_results', messages: snapshot,
              turnCount, toolResultCount: toolResults.length,
            });
            const next = Array.isArray(compacted) ? compacted : compacted?.messages;
            if (Array.isArray(next) && next !== snapshot) {
              hostHistoryChanged = true;
              messages = next.map(cloneStreamMessage);
            }
          }
          const previousLength = messages.length;
          adapter.afterToolResults(messages, toolResults);
          if (messages.length !== previousLength) hostHistoryChanged = true;
        }
        turnCount += 1;
        if (maxTurns !== null && toolResults.length && turnCount >= maxTurns) {
          accumulator.settleRunningToolTracesUnknown();
          finish('tool_turn_limit');
        }
        return response;
      };
      return calls;
    }
    return finish();
  };
  const runTools = async (call?: HarnessCall) => {
    if (options.signal?.aborted || options.isRequestCurrent?.() === false) {
      finish();
      return { text: '', stop: true };
    }
    const dispatch = dispatchTools;
    if (!dispatch) throw new Error('Argentic requested tools without a completed provider turn.');
    const result = await dispatch(call);
    return { ...result, stop: terminal !== undefined };
  };
  return withStreamCleanup(async () => {
    try {
      const outcome = await driveArgenticChat({
        maxTurns, nextTurn, prepare, runTools, signal: options.signal, turnDetails: () => turnDetails,
        input: {
          prepareSteers: Boolean(options.preparePendingSteers),
          model: options.modelId, messages: messages.map(harnessMessage), tools,
          contextWindow: options.modelContextWindowTokens, outputLimit: options.outputLimitTokens,
        },
        summarize: async (history, outputLimit, signal) => {
          // An interrupted auxiliary HTTP request would leave the durable
          // admission uncertain. Use Argentic's local pruning for global Chat.
          if (options.providerAdmission.kind === 'globalChat') throw new Error('Use local context pruning.');
          // Decline compaction locally once Macro owns a newer history.
          if (hostHistoryChanged) throw new Error('Host context superseded the summary input.');
          if (options.signal?.aborted || options.isRequestCurrent?.() === false) throw new DOMException('Aborted', 'AbortError');
          const summary = await adapter.streamTurn({
            messages: projectHarnessHistory(history, []), tools: [], recovering: true,
            turnCount, summary: true, outputLimit, signal, onDelta: () => {},
          });
          if ('stopped' in summary || summary.result.toolCalls.length || isIncompleteCompletionReason(summary.result.completionReason)
            || (summary.result.admissionOutcome && summary.result.admissionOutcome !== 'completed')) {
            throw new Error('The provider did not complete the context summary.');
          }
          return { text: summary.result.visibleText ?? summary.result.content, usage: summary.result.usage };
        },
      }, runtime);
      if (outcome !== 'complete' && !terminal) {
        accumulator.settleRunningToolTracesUnknown();
        const reason = { turnLimit: 'tool_turn_limit', toolLoop: 'tool_loop', tokenLimit: 'length', turnTimeout: 'incomplete' } as const;
        return complete(reason[outcome]);
      }
      return complete(terminal?.reason ?? candidate?.reason);
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return complete();
      throw error;
    }
  }, () => options.onExecutionMessages?.(messages.map(cloneStreamMessage)));
}
