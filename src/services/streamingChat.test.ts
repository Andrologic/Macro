import { stripContinuationOverlap, shouldRetryMissingRequiredTool } from './ai/completionRecovery';
import { hasMeaningfulVisibleAssistantText, summarizeProviderTextPresence, shouldRetryArchitectPostToolResponse } from './ai/streamDiagnostics';
import { stripThinkingBlocksForModel, resolveChatCompletionProviderProfile, normalizeToolCallIdForProvider, finalizeDanglingToolCallsForChatCompletions, normalizeChatCompletionMessageSequence, buildChatCompletionMessages, validateChatCompletionMessageSequence, buildAssistantChatCompletionProviderItem, buildToolChatCompletionProviderItem, chatCompletionMessagesHaveToolHistory, applyToolsToChatCompletionsRequest } from './ai/chatCompletionsCodec';
import { serializeCopilotConversationPrompt, estimateCopilotSerializedPayloadTokens } from './ai/copilotPromptCodec';
import { buildChatGptProviderTurnState, buildFunctionCallOutputProviderInputItem, extractVisibleTextFromProviderInputItems, buildChatGptVisibleTurnContent, getMissingChatGptVisibleTurnSuffix, isEmptyTerminalChatGptTurn, compactToolResultForChatGptModelContext } from './ai/responsesCodec';
import { createStreamAccumulator } from './ai/streamAccumulator';
import { collectAllowedTools } from './ai/toolDefinitions';
import { getActiveStreamingSessionIds } from './ai/streamResources';
import { readStreamChunkWithIdleTimeout } from './ai/httpTransport';
import { extractSseData, createSseEventParser } from './ai/sse';
import { getRetryDelayMs } from './ai/httpTransport';
import { classifyReasoningRejection, isReasoningUnsupportedError, isReasoningReplayRequiredError, isContextOverflowError, classifyProviderError } from './ai/providerErrors';
import { getToolCallLoopKey, isRepeatedToolCallLoop } from './ai/toolCallRunner';
import { isToolInterruptResolution, normalizeToolCallResolution } from './ai/toolCallResolution';
import { formatToolTraceDetail, buildToolContextBlock } from './ai/toolPresentation';
import { applyReasoningToChatCompletionsRequest, shouldRequestProviderReasoning } from './providerProtocolProfiles';

const __testables = {
  applyReasoningToChatCompletionsRequest,
  applyToolsToChatCompletionsRequest,
  buildAssistantChatCompletionProviderItem,
  buildChatCompletionMessages,
  buildChatGptProviderTurnState,
  buildChatGptVisibleTurnContent,
  buildFunctionCallOutputProviderInputItem,
  buildToolChatCompletionProviderItem,
  buildToolContextBlock,
  chatCompletionMessagesHaveToolHistory,
  classifyProviderError,
  classifyReasoningRejection,
  collectAllowedTools,
  compactToolResultForChatGptModelContext,
  createStreamAccumulator,
  createSseEventParser,
  estimateCopilotSerializedPayloadTokens,
  extractVisibleTextFromProviderInputItems,
  extractSseData,
  finalizeDanglingToolCallsForChatCompletions,
  formatToolTraceDetail,
  getActiveStreamingSessionIds,
  getMissingChatGptVisibleTurnSuffix,
  getToolCallLoopKey,
  hasMeaningfulVisibleAssistantText,
  isContextOverflowError,
  isEmptyTerminalChatGptTurn,
  isReasoningReplayRequiredError,
  isReasoningUnsupportedError,
  isRepeatedToolCallLoop,
  isToolInterruptResolution,
  normalizeChatCompletionMessageSequence,
  normalizeToolCallIdForProvider,
  normalizeToolCallResolution,
  readStreamChunkWithIdleTimeout,
  resolveChatCompletionProviderCapabilities: resolveChatCompletionProviderProfile,
  resolveChatCompletionProviderProfile,
  serializeCopilotConversationPrompt,
  shouldRetryArchitectPostToolResponse,
  shouldRetryMissingRequiredTool,
  shouldRequestProviderReasoning,
  stripThinkingBlocksForModel,
  stripContinuationOverlap,
  summarizeProviderTextPresence,
  validateChatCompletionMessageSequence,
};

import { beforeEach, describe, expect, it, mock } from 'bun:test';
import type { ChatMessage, ToolTrace } from '../types';
import { buildCompactedMessagesForRequest } from './contextCompaction';
import { fingerprintImageSource } from './contextTokenEstimation';
import type {
  LiveStreamContextSnapshot,
  StreamCompletionResult,
  StreamingFollowUpCompactionRequest,
} from './streamingChat';

let streamingChatImportCounter = 0;
const actualTauriIpc = await import('./tauriIpc');
const actualTauriHttp = await import('./tauriHttp');
const actualWebSearch = await import('./webSearch');

const loadStreamingChat = async (
  fetchImpl?: ReturnType<typeof mock>,
  options?: {
    invokeImpl?: ReturnType<typeof mock>;
    listenImpl?: ReturnType<typeof mock>;
    forceTauriAvailable?: boolean;
    webSearchImpl?: typeof actualWebSearch.webSearch;
    webFetchImpl?: typeof actualWebSearch.fetchWebPage;
  }
) => {
  mock.restore();
  mock.module('./webSearch', () => ({
    ...actualWebSearch,
    webSearch: options?.webSearchImpl ?? actualWebSearch.webSearch,
    fetchWebPage: options?.webFetchImpl ?? actualWebSearch.fetchWebPage,
  }));
  const invokeImpl = options?.invokeImpl ?? mock(async () => undefined);
  const actualCore = await import('@tauri-apps/api/core');
  const actualEvent = await import('@tauri-apps/api/event');
  const actualArchitectChat = await import('./architectChat');
  mock.module('@tauri-apps/api/core', () => ({
    ...actualCore,
    invoke: invokeImpl,
  }));
  mock.module('@tauri-apps/api/event', () => ({
    ...actualEvent,
    listen: options?.listenImpl ?? mock(async () => () => undefined),
  }));
  mock.module('./tauriHttp', () => ({
    ...actualTauriHttp,
    tauriFetch:
      fetchImpl ??
      mock(async () => {
        throw new Error('HTTP fetch should not be called in streamingChat unit tests.');
      }),
  }));
  mock.module('./tauriHttp', () => ({
    ...actualTauriHttp,
    tauriFetch: fetchImpl ?? mock(async () => { throw new Error('HTTP fetch should not be called in streamingChat unit tests.'); }),
  }));
  mock.module('../stores/useProviderStore', () => ({
    isLinkedProviderType: (providerType?: string | null) =>
      providerType === 'chatgpt' || providerType === 'copilot',
    providerHasAuthSession: () => false,
    providerHasCredentials: () => true,
    useProviderStore: {
      getState: () => ({
        markReasoningUnsupportedForModel: () => undefined,
      }),
    },
  }));
  const tauriIpcMock = {
    ...actualTauriIpc,
    isTauriAvailable: () => options?.forceTauriAvailable ?? false,
    frontendLog: async () => undefined,
    aiStreamChat: async (params: {
      requestId: string;
      providerId: string;
      modelId: string;
      reasoningEffort?: string | null;
      conversationId?: string | null;
      messages: unknown[];
      tools?: unknown[];
      toolChoice?: string;
      parallelToolCalls?: boolean;
      workspacePath?: string | null;
      defaultWorkspacePath?: string | null;
      projectMounts?: Array<{
        projectId: string;
        mountName: string;
        workspacePath?: string | null;
        displayName: string;
      }>;
      virtualRootEnabled?: boolean | null;
      focusedProjectId?: string | null;
      allowedToolIds?: string[];
      copilotSendTimeoutMs?: number | null;
    }) =>
      invokeImpl('ai_stream_chat', {
        request: {
          request_id: params.requestId,
          provider_id: params.providerId,
          model_id: params.modelId,
          reasoning_effort: params.reasoningEffort ?? null,
          conversation_id: params.conversationId ?? null,
          messages: params.messages,
          tools: params.tools ?? [],
          tool_choice: params.toolChoice ?? 'auto',
          parallel_tool_calls: params.parallelToolCalls ?? false,
          workspace_path: params.workspacePath ?? null,
          default_workspace_path: params.defaultWorkspacePath ?? null,
          project_mounts: (params.projectMounts ?? []).map((mount) => ({
            project_id: mount.projectId,
            mount_name: mount.mountName,
            workspace_path: mount.workspacePath ?? null,
            display_name: mount.displayName,
          })),
          virtual_root_enabled: params.virtualRootEnabled ?? null,
          focused_project_id: params.focusedProjectId ?? null,
          allowed_tool_ids: params.allowedToolIds ?? [],
          copilot_send_timeout_ms: params.copilotSendTimeoutMs ?? null,
        },
    }),
    aiCancelStream: async (requestId: string) =>
      invokeImpl('ai_cancel_stream', { requestId }),
    aiSubmitToolResult: async (params: {
      requestId: string;
      toolCallId: string;
      submissionId?: string;
      result: string;
      blocks?: import('../shared/toolResultContent').ToolResultBlock[];
      hiddenContext?: string | null;
      visibleContent?: string | null;
      interrupt?: boolean;
      isError?: boolean;
      errorKind?: 'validation' | 'permission' | 'execution' | 'aborted' | 'uncertain';
    }) =>
      invokeImpl('ai_submit_tool_result', {
        request: {
          request_id: params.requestId,
          tool_call_id: params.toolCallId,
          ...(params.submissionId ? { submission_id: params.submissionId } : {}),
          result: params.result,
          ...(params.blocks ? { blocks: params.blocks } : {}),
          hidden_context: params.hiddenContext ?? null,
          visible_content: params.visibleContent ?? null,
          interrupt: params.interrupt ?? false,
          is_error: params.isError ?? false,
          error_kind: params.errorKind ?? null,
        },
      }),
  };
  mock.module('./tauriIpc', () => tauriIpcMock);
  mock.module('../services/tauriIpc', () => tauriIpcMock);
  mock.module('./architectChat', () => ({
    ...actualArchitectChat,
    ARCHITECT_POST_TOOL_RESPONSE_INSTRUCTION:
      'After using an Architect tool, always answer in natural language with a concise recap.',
    ARCHITECT_POST_TOOL_RETRY_SYSTEM_PROMPT:
      'After using tools, provide a concise recap to the user.',
    ARCHITECT_GENERATE_STRATEGY_BUTTON_PROMPT_SUFFIX:
      'Keep every strategy node inside the active plan project scope: omit project_ids to use the plan projectIds, and never include unrelated Macro projects. After the tool call, answer in natural language with what changed, a short summary of the strategy, and the next useful step.',
  }));

  streamingChatImportCounter += 1;
  return {
    ...await import(`./streamingChat.ts?test=${streamingChatImportCounter}`),
    __testables,
  };
};

describe('Architect provider tools', () => {
  it('only advertises AgSDL tools when the allowed list still includes historical Architect tools', async () => {
    const { collectAllowedTools, getFunctionToolName } = await import('./ai/toolDefinitions');
    const tools = collectAllowedTools({
      allowedTools: new Set(['plan_create', 'plan_get', 'plan_update', 'strategy_generate', 'strategy_update', 'agsdl_get', 'agsdl_update']),
      enableWebSearch: false,
      enableWebFetch: false,
    });
    expect(tools.map(getFunctionToolName)).toEqual(['agsdl_get', 'agsdl_update']);
  });
});

describe('streamingChat native request ownership', () => {
  beforeEach(() => {
    mock.restore();
  });

  it('keeps cancellation and listeners owned by the newer same-session request', async () => {
    const listeners = new Map<string, Array<(event: { payload: Record<string, unknown> }) => void>>();
    const requestIds: string[] = [];
    let markBothRequestsStarted!: () => void;
    const bothRequestsStarted = new Promise<void>((resolve) => {
      markBothRequestsStarted = resolve;
    });
    const listenImpl = mock(async (
      eventName: string,
      handler: (event: { payload: Record<string, unknown> }) => void,
    ) => {
      const handlers = listeners.get(eventName) ?? [];
      handlers.push(handler);
      listeners.set(eventName, handlers);
      return () => {
        listeners.set(
          eventName,
          (listeners.get(eventName) ?? []).filter((candidate) => candidate !== handler),
        );
      };
    });
    let signalCancellation!: () => void;
    const cancellationObserved = new Promise<void>((resolve) => {
      signalCancellation = resolve;
    });
    const cancelledRequestIds: string[] = [];
    const invokeImpl = mock(async (
      command: string,
      params: { request?: { request_id?: string }; requestId?: string },
    ) => {
      if (command === 'ai_cancel_stream' && params.requestId) {
        cancelledRequestIds.push(params.requestId);
        signalCancellation();
        return;
      }
      if (command !== 'ai_stream_chat' || !params.request?.request_id) return;
      requestIds.push(params.request.request_id);
      if (requestIds.length === 2) markBothRequestsStarted();
    });
    const { cancelStream, streamChat } = await loadStreamingChat(undefined, {
      forceTauriAvailable: true,
      listenImpl,
      invokeImpl,
    });
    const firstTokens: string[] = [];
    const secondTokens: string[] = [];
    const start = (onToken: (token: string) => void) => streamChat({ providerAdmission: { kind: 'utility' },
      sessionId: 'shared-session',
      providerId: 'chatgpt',
      providerType: 'chatgpt',
      modelId: 'gpt-5',
      messages: [{ role: 'user', content: 'hello' }],
      onToken,
      onComplete: () => undefined,
      onError: (error: Error) => {
        throw error;
      },
    });
    const emit = (eventName: string, payload: Record<string, unknown>) => {
      for (const handler of [...(listeners.get(eventName) ?? [])]) {
        handler({ payload });
      }
    };

    const first = start((token) => firstTokens.push(token));
    const second = start((token) => secondTokens.push(token));
    await bothRequestsStarted;
    expect(requestIds).toHaveLength(2);

    emit('ai:done', { request_id: requestIds[0], output_text: 'first', tool_calls: [] });
    await first;
    emit('ai:stream', { request_id: requestIds[0], delta: 'late-first' });
    emit('ai:stream', { request_id: requestIds[1], delta: 'second' });
    cancelStream('shared-session');
    await cancellationObserved;

    expect(firstTokens).toEqual(['first']);
    expect(secondTokens).toEqual(['second']);
    expect(cancelledRequestIds).toEqual([requestIds[0], requestIds[1]]);

    emit('ai:done', { request_id: requestIds[1], output_text: 'second', tool_calls: [] });
    await second;
  });
});

describe('streamingChat context estimates', () => {
  beforeEach(() => {
    mock.restore();
  });

  it('counts image context without treating a chat-completion data URL as text', async () => {
    const { estimateChatCompletionSerializedPayloadTokens } = await loadStreamingChat();
    const dataUrl = `data:image/png;base64,${'a'.repeat(900_000)}`;

    const tokens = estimateChatCompletionSerializedPayloadTokens({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect this image.' },
            { type: 'image_url', image_url: { url: dataUrl } },
          ],
          image_metadata: [
            { width: 1024, height: 1024 },
            { width: 10_000, height: 10_000 },
          ],
        },
      ],
      providerType: 'openai',
      modelId: 'gpt-4.1',
    });

    expect(tokens).toBeGreaterThanOrEqual(765);
    expect(tokens).toBeLessThan(850);
  });

  it('aligns image metadata with images that survive provider-item serialization', async () => {
    const { estimateChatCompletionSerializedPayloadTokens } = await loadStreamingChat();
    const removedDataUrl = `data:image/png;base64,${'a'.repeat(64)}`;
    const retainedDataUrl = `data:image/png;base64,${'b'.repeat(64)}`;

    const tokens = estimateChatCompletionSerializedPayloadTokens({
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'image_url', image_url: { url: removedDataUrl } },
            { type: 'image_url', image_url: { url: retainedDataUrl } },
          ],
          image_metadata: [
            {
              width: 10_000,
              height: 10_000,
              sourceFingerprint: fingerprintImageSource(removedDataUrl),
            },
            {
              width: 512,
              height: 512,
              sourceFingerprint: fingerprintImageSource(retainedDataUrl),
            },
          ],
          provider_input_items: [
            {
              type: 'chat_completion_message',
              role: 'assistant',
              content: [
                { type: 'image_url', image_url: { url: retainedDataUrl } },
              ],
            },
          ],
        },
        {
          role: 'user',
          content: 'Inspect the retained image.',
        },
      ],
      providerType: 'openai',
      modelId: 'gpt-4.1',
    });

    expect(tokens).toBeGreaterThanOrEqual(255);
    expect(tokens).toBeLessThan(350);
  });

  it('does not embed image data URLs in the Copilot prompt estimate', async () => {
    const { estimateCopilotSerializedPayloadTokens } = await loadStreamingChat();
    const dataUrl = `data:image/png;base64,${'a'.repeat(900_000)}`;

    const tokens = estimateCopilotSerializedPayloadTokens({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect this image.' },
            { type: 'image_url', image_url: { url: dataUrl } },
          ],
          image_metadata: [
            { width: 1024, height: 1024 },
            { width: 10_000, height: 10_000 },
          ],
        },
      ],
      providerType: 'openai',
      modelId: 'gpt-5.6',
    });

    expect(tokens).toBeGreaterThanOrEqual(1229);
    expect(tokens).toBeLessThan(1350);
  });

  it('does not count stale Copilot metadata when the prompt contains no image', async () => {
    const { estimateCopilotSerializedPayloadTokens } = await loadStreamingChat();

    const tokens = estimateCopilotSerializedPayloadTokens({
      messages: [
        {
          role: 'assistant',
          content: 'Historical text-only answer.',
          image_metadata: [{ width: 10_000, height: 10_000 }],
        },
        {
          role: 'user',
          content: 'Continue.',
        },
      ],
      providerType: 'openai',
      modelId: 'gpt-5.6',
    });

    expect(tokens).toBeLessThan(100);
  });
});

describe('streamingChat SSE parsing', () => {
  it('joins multiline data fields and preserves the SSE field rules', async () => {
    const { __testables } = await loadStreamingChat();

    expect(
      __testables.extractSseData('event: message\r\ndata: first\r\ndata: second'),
    ).toBe('first\nsecond');
  });

  it('discards an unterminated final event across chunk boundaries', async () => {
    const { __testables } = await loadStreamingChat();
    const parser = __testables.createSseEventParser();

    expect(parser.push('data: {"choices":[')).toEqual([]);
    expect(parser.push(']}\r')).toEqual([]);
    expect(parser.push('\ndata: tail')).toEqual([]);
    expect(parser.flush()).toEqual([]);
    expect(parser.push('data: valid\r\r')).toEqual([]);
    expect(parser.flush()).toEqual(['data: valid']);
  });
});

it('honours a provider wait longer than the ordinary backoff and declines excessive retries', () => {
  expect(getRetryDelayMs(12)).toBe(5_000);
  expect(getRetryDelayMs(1, 21_000)).toBe(21_000);
  expect(getRetryDelayMs(1, 0)).toBe(0);
  expect(getRetryDelayMs(1, 121_000)).toBeNull();
});

describe('streamingChat SSE stream handling', () => {
  beforeEach(() => {
    mock.restore();
  });

  it.each([
    'data: {"choices":[{"delta":{"content":\n\ndata: {"choices":[{"delta":{"content":"Skipped tail."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    'data: {"choices":[{"finish_reason":"stop"}]}\n',
    'data: [DONE]',
  ])('reports interrupted content from an invalid or unterminated event: %s', async tail => {
    const fetchMock = mock(async () => new Response(
      'data: {"choices":[{"delta":{"content":"A valid prefix."}}]}\n\n' + tail,
    ));
    const { streamChat } = await loadStreamingChat(fetchMock);
    const onComplete = mock(() => undefined);
    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'provider-1', providerType: 'openai', baseUrl: 'https://provider.invalid/v1',
      modelId: 'model', messages: [{ role: 'user', content: 'Hello.' }],
      enableWebSearch: false, enableWebFetch: false, onToken: () => undefined, onComplete,
      onError: (error: Error) => { throw error; },
    });
    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({
      completionReason: 'incomplete', visibleContent: 'A valid prefix.',
    }));
  });

  it('skips non-object SSE data and accepts a null error field', async () => {
    const encoder = new TextEncoder();
    const fetchMock = mock(async (_url: string) => ({
      ok: true,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: null\n\n'));
          controller.enqueue(
            encoder.encode(
              'data: {"error":null,"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
            ),
          );
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      }),
    }));
    const { streamChat } = await loadStreamingChat(fetchMock);
    const onComplete = mock(() => undefined);
    const onError = mock(() => undefined);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'provider-1',
      providerType: 'openai',
      baseUrl: 'https://provider.invalid/v1/',
      modelId: 'model',
      messages: [{ role: 'user', content: 'Hello.' }],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete,
      onError,
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://provider.invalid/v1/chat/completions');
    expect(onError).not.toHaveBeenCalled();
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({ completionReason: 'completed' }),
    );
  });

  it('preserves a structured SSE error before any generated text', async () => {
    const encoder = new TextEncoder();
    const fetchMock = mock(async () => ({
      ok: true,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"error":{"message":"Upstream failed","code":"upstream_error","type":"gateway","status":400}}\n\n',
            ),
          );
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      }),
    }));
    const { streamChat } = await loadStreamingChat(fetchMock);
    const onError = mock(() => undefined);
    const onComplete = mock(() => undefined);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'provider-1',
      providerType: 'openai',
      baseUrl: 'https://provider.invalid',
      modelId: 'model',
      messages: [{ role: 'user', content: 'Hello.' }],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete,
      onError,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onComplete).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'ProviderRuntimeError',
        status: 400,
        providerMessage: 'Upstream failed',
        providerCode: 'upstream_error',
        providerType: 'gateway',
        providerRawBodyExcerpt: expect.stringContaining('upstream_error'),
      }),
    );
  });

  it('keeps emitted text when a structured SSE error follows it', async () => {
    const encoder = new TextEncoder();
    const fetchMock = mock(async () => ({
      ok: true,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"content":"Partial."}}]}\n\n'),
          );
          controller.enqueue(
            encoder.encode(
              'data: {"error":{"message":"Upstream failed","code":"upstream_error","type":"gateway","status":400}}\n\n',
            ),
          );
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      }),
    }));
    const { streamChat } = await loadStreamingChat(fetchMock);
    const emitted: string[] = [];
    const onError = mock(() => undefined);
    const attemptUpdates: Array<NonNullable<StreamCompletionResult['generationAttempts']>> = [];
    const attemptProgress: Array<NonNullable<StreamCompletionResult['generationAttempts']>[number]> = [];

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'provider-1',
      providerType: 'openai',
      baseUrl: 'https://provider.invalid',
      modelId: 'model',
      messages: [{ role: 'user', content: 'Hello.' }],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: (token: string) => emitted.push(token),
      onComplete: () => undefined,
      onError,
      onGenerationAttemptsUpdate: (attempts: NonNullable<StreamCompletionResult['generationAttempts']>) => { attemptUpdates.push(attempts); },
      onGenerationAttemptProgress: (attempt: NonNullable<StreamCompletionResult['generationAttempts']>[number]) => { attemptProgress.push(attempt); },
    });

    expect(emitted.join('')).toBe('Partial.');
    expect(attemptUpdates.at(-1)).toEqual([
      expect.objectContaining({ status: 'partial', rawText: 'Partial.', acceptedText: 'Partial.', costUsd: null }),
    ]);
    expect(attemptProgress.at(-1)).toMatchObject({
      id: attemptUpdates.at(-1)?.[0]?.id,
      status: 'partial', rawText: 'Partial.', acceptedText: 'Partial.',
    });
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'ProviderRuntimeError',
        providerMessage: 'Upstream failed',
        providerCode: 'upstream_error',
      }),
    );
  });

  it('reports an idle stream after cancelling its reader', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const { __testables } = await loadStreamingChat();

    await expect(
      __testables.readStreamChunkWithIdleTimeout(stream.getReader(), 1),
    ).rejects.toMatchObject({
      name: 'ProviderRuntimeError',
      kind: 'stream_idle_timeout',
      retryable: true,
    });
    expect(cancelled).toBe(true);
  });

  it('stops reading and cancels an open stream after [DONE]', async () => {
    const encoder = new TextEncoder();
    let cancelled = false;
    let lateEventTimer: ReturnType<typeof setTimeout> | undefined;
    const fetchMock = mock(async () => ({
      ok: true,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            ),
          );
          lateEventTimer = setTimeout(() => {
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{"content":"late"}}]}\n\n'),
            );
            controller.close();
          }, 0);
        },
        cancel() {
          cancelled = true;
          if (lateEventTimer !== undefined) {
            clearTimeout(lateEventTimer);
          }
        },
      }),
    }));
    const { streamChat } = await loadStreamingChat(fetchMock);
    const emitted: string[] = [];
    const onComplete = mock(() => undefined);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'provider-1',
      providerType: 'openai',
      baseUrl: 'https://provider.invalid',
      modelId: 'model',
      messages: [{ role: 'user', content: 'Hello.' }],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: (token: string) => emitted.push(token),
      onComplete,
      onError: () => undefined,
    });

    expect(cancelled).toBe(true);
    expect(emitted).toEqual([]);
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({ completionReason: 'completed' }),
    );
  });
});

describe('streamingChat tool rendering helpers', () => {
  beforeEach(() => {
    mock.restore();
  });

  it('formats short tool details for file reads and web search', async () => {
    const { __testables } = await loadStreamingChat();
    expect(__testables.formatToolTraceDetail('read', { path: 'src/app.ts' })).toBe('src/app.ts');
    expect(__testables.formatToolTraceDetail('read_file', { file: 'README.md' })).toBe(
      'README.md'
    );
    expect(__testables.formatToolTraceDetail('web_search', { query: 'macro desktop app' })).toBe(
      'macro desktop app'
    );
  });

  it('stores raw tool results in hidden tool context blocks', async () => {
    const { __testables } = await loadStreamingChat();
    const block = __testables.buildToolContextBlock(
      'call_123',
      'read',
      'src/app.ts',
      'FILE: src/app.ts\nSOURCE: WORKSPACE_FILE\n\nconst ok = true;'
    );

    expect(block).toContain('<tool_context');
    expect(block).toContain('tool_call_id="call_123"');
    expect(block).toContain('tool="read"');
    expect(block).toContain('detail="src/app.ts"');
    expect(block).toContain('const ok = true;');
  });

  it('collects internal skill tools when they are allowed', async () => {
    const { __testables } = await loadStreamingChat();
    const tools = __testables.collectAllowedTools({
      allowedTools: new Set(['skill_activate', 'skill_read_resource', 'skill_run_script']),
      enableWebSearch: false,
      enableWebFetch: false,
      skillToolIds: ['global:agents:docs:aaa111'],
      runnableSkillToolIds: ['global:agents:docs:aaa111'],
    });

    const serializedTools = JSON.stringify(tools);
    expect(serializedTools).toContain('skill_activate');
    expect(serializedTools).toContain('skill_read_resource');
    expect(serializedTools).toContain('skill_run_script');
  });

  it('retries once when a required native tool was not used', async () => {
    const { __testables } = await loadStreamingChat();
    expect(
      __testables.shouldRetryMissingRequiredTool(
        {
          requiredToolNames: ['read_file'],
          retrySystemPrompt: 'Use read_file first.',
          maxRetries: 1,
        },
        [],
        0
      )
    ).toBe(true);

    expect(
      __testables.shouldRetryMissingRequiredTool(
        {
          requiredToolNames: ['read_file'],
          retrySystemPrompt: 'Use read_file first.',
          maxRetries: 1,
        },
        [
          {
            id: 'call_1',
            type: 'function',
            function: {
              name: 'read_file',
              arguments: '{"file":"README.md"}',
            },
          },
        ],
        0
      )
    ).toBe(false);

    expect(
      __testables.shouldRetryMissingRequiredTool(
        {
          requiredToolNames: ['read_file'],
          retrySystemPrompt: 'Use read_file first.',
          maxRetries: 1,
        },
        [],
        1
      )
    ).toBe(false);
  });

  it('wraps ChatGPT reasoning summaries into a think block', async () => {
    const { __testables } = await loadStreamingChat();
    expect(
      __testables.buildChatGptVisibleTurnContent(
        'Voici la reponse finale.',
        'Le modele a d abord inspecte les fichiers.'
      )
    ).toBe('<think>Le modele a d abord inspecte les fichiers.</think>\nVoici la reponse finale.');

    expect(__testables.buildChatGptVisibleTurnContent('', 'Resume bref.')).toBe(
      '<think>Resume bref.</think>'
    );
  });

  it('appends missing ChatGPT turn content when the final text only arrives at completion', async () => {
    const { __testables } = await loadStreamingChat();

    expect(
      __testables.getMissingChatGptVisibleTurnSuffix('', 'Bilan final apres outils.')
    ).toBe('Bilan final apres outils.');

    expect(
      __testables.getMissingChatGptVisibleTurnSuffix('Bilan', 'Bilan final apres outils.')
    ).toBe(' final apres outils.');

    expect(
      __testables.getMissingChatGptVisibleTurnSuffix(
        'Bilan final apres outils.',
        'Bilan final apres outils.'
      )
    ).toBeNull();
  });

  it('builds provider turn state from ChatGPT native response metadata', async () => {
    const { __testables } = await loadStreamingChat();

    expect(
      __testables.buildChatGptProviderTurnState('resp_123', [{ type: 'function_call' }])
    ).toEqual({
      provider: 'chatgpt',
      response_id: 'resp_123',
      output_items: [{ type: 'function_call' }],
    });

    expect(__testables.buildChatGptProviderTurnState(undefined, [])).toBeUndefined();
  });

  it('builds canonical function_call_output items for the stateless transcript', async () => {
    const { __testables } = await loadStreamingChat();

    expect(
      __testables.buildFunctionCallOutputProviderInputItem(
        'call_123',
        'FILE: README.md\nSOURCE: WORKSPACE_FILE\n\nMacro'
      )
    ).toEqual({
      type: 'function_call_output',
      call_id: 'call_123',
      output: 'FILE: README.md\nSOURCE: WORKSPACE_FILE\n\nMacro',
    });
  });

  it('extracts visible assistant text from provider transcript items when output_text is absent', async () => {
    const { __testables } = await loadStreamingChat();

    expect(
      __testables.extractVisibleTextFromProviderInputItems([
        {
          type: 'message',
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: { value: 'Bilan final apres outils.' },
            },
          ],
        },
      ])
    ).toBe('Bilan final apres outils.');
  });

  it('flags empty terminal ChatGPT turns only when no tool call remains', async () => {
    const { __testables } = await loadStreamingChat();
    expect(__testables.isEmptyTerminalChatGptTurn('', [])).toBe(true);
    expect(__testables.isEmptyTerminalChatGptTurn('<think>Resume</think>', [])).toBe(false);
    expect(
      __testables.isEmptyTerminalChatGptTurn('', [
        {
          id: 'call_1',
          type: 'function',
          function: {
            name: 'read',
            arguments: '{"path":"README.md"}',
          },
        },
      ])
    ).toBe(false);
  });

  it('detects when an architect post-tool turn still lacks visible text', async () => {
    const { __testables } = await loadStreamingChat();

    expect(__testables.hasMeaningfulVisibleAssistantText('<think>Analyse</think>')).toBe(false);
    expect(
      __testables.shouldRetryArchitectPostToolResponse({
        mode: 'Architect',
        usedToolNames: new Set(['plan_list']),
        visibleContent: '<think>Analyse</think>',
        retryCount: 0,
      })
    ).toBe(true);
    expect(
      __testables.shouldRetryArchitectPostToolResponse({
        mode: 'Architect',
        usedToolNames: new Set(['plan_list']),
        visibleContent: 'Bilan final.',
        retryCount: 0,
      })
    ).toBe(false);
  });

  it('summarizes provider item text presence for architect diagnostics', async () => {
    const { __testables } = await loadStreamingChat();

    expect(
      __testables.summarizeProviderTextPresence([
        {
          type: 'message',
          content: [
            {
              type: 'text',
              text: { value: 'Bilan final.' },
            },
          ],
        },
        {
          type: 'output_text',
          text: 'Bilan final.',
        },
      ])
    ).toEqual({
      hasMessageItem: true,
      hasOutputTextItem: true,
      hasTextContentPart: true,
    });
  });

  it('compacts large file tool outputs before ChatGPT follow-up turns', async () => {
    const { __testables } = await loadStreamingChat();
    const largeFileResult =
      'FILE: macro/README.md\nSOURCE: WORKSPACE_FILE\n\n' + 'A'.repeat(7000) + '\n' + 'B'.repeat(2000);

    const compacted = __testables.compactToolResultForChatGptModelContext(
      'read',
      largeFileResult,
      1200
    );

    expect(compacted).toContain('FILE: macro/README.md');
    expect(compacted).toContain('Tool=read');
    expect(compacted).toContain('truncated for model context');
    expect(compacted.length).toBeLessThanOrEqual(1300);
  });

  it('keeps tool traces in insertion order even when tool ids sort differently', async () => {
    const { __testables } = await loadStreamingChat();
    const updates: Array<Array<{ tool_call_id: string }>> = [];
    const accumulator = __testables.createStreamAccumulator({
      onToken: () => undefined,
      onToolTracesUpdate: (toolTraces: Array<{ tool_call_id: string }>) => {
        updates.push(toolTraces);
      },
    });

    accumulator.upsertRunningToolTrace('call_z', 'read', 'README.md');
    accumulator.upsertRunningToolTrace('call_a', 'grep', 'src');

    expect(updates.at(-1)?.map((trace: { tool_call_id: string }) => trace.tool_call_id)).toEqual(['call_z', 'call_a']);
    expect(accumulator.buildResult().toolTraces.map((trace: { tool_call_id: string }) => trace.tool_call_id)).toEqual([
      'call_z',
      'call_a',
    ]);
  });

  it('publishes live context snapshots for tokens, tool traces, hidden context, and provider context', async () => {
    const { __testables } = await loadStreamingChat();
    const snapshots: LiveStreamContextSnapshot[] = [];
    const accumulator = __testables.createStreamAccumulator({
      onToken: () => undefined,
      onToolTracesUpdate: () => undefined,
      onLiveContextUpdate: (snapshot: LiveStreamContextSnapshot) => {
        snapshots.push(snapshot);
      },
    });

    accumulator.appendProviderDelta('Response');
    expect(snapshots.at(-1)).toEqual(
      expect.objectContaining({
        version: 1,
        visibleContent: 'Response',
        visibleContentLength: 'Response'.length,
      }),
    );

    accumulator.beginToolTrace('call_1', 'read', 'README.md');
    expect(snapshots.at(-1)?.toolTraces).toEqual([
      expect.objectContaining({
        tool_call_id: 'call_1',
        tool_name: 'read',
        status: 'running',
      }),
    ]);

    accumulator.addHiddenToolContext('call_1', 'read', 'README.md', 'FILE: README.md\nsecret');
    expect(snapshots.at(-1)?.hiddenContext).toContain('FILE: README.md');

    const providerInputItems = [
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Response' }],
      },
    ];
    const providerTurnState = {
      provider: 'chatgpt' as const,
      response_id: 'resp_1',
      output_items: providerInputItems,
    };
    accumulator.setProviderContext({ providerInputItems, providerTurnState });

    expect(snapshots.at(-1)).toEqual(
      expect.objectContaining({
        version: 4,
        providerInputItems,
        providerTurnState,
      }),
    );
    expect(snapshots.map((snapshot) => snapshot.version)).toEqual([1, 2, 3, 4]);
  });

  it('counts native live-only tool output in snapshots without persisting duplicate hidden context', async () => {
    const { __testables } = await loadStreamingChat();
    const snapshots: LiveStreamContextSnapshot[] = [];
    const accumulator = __testables.createStreamAccumulator({
      onToken: () => undefined,
      onToolTracesUpdate: () => undefined,
      onLiveContextUpdate: (snapshot: LiveStreamContextSnapshot) => {
        snapshots.push(snapshot);
      },
    });

    accumulator.addLiveOnlyHiddenToolContext('call_native', 'read', 'src/App.tsx', 'A'.repeat(500));

    expect(snapshots.at(-1)?.hiddenContext).toContain('call_native');
    expect(snapshots.at(-1)?.hiddenContext).toContain('src/App.tsx');
    expect(accumulator.getFinalHiddenContext()).toBeUndefined();
    expect(accumulator.buildResult().hiddenContext).toBeUndefined();
  });

  it('marks individual sequential tools done before the next tool starts', async () => {
    const { __testables } = await loadStreamingChat();
    const updates: Array<Array<{ tool_call_id: string; status: string }>> = [];
    const accumulator = __testables.createStreamAccumulator({
      onToken: () => undefined,
      onToolTracesUpdate: (toolTraces: Array<{ tool_call_id: string; status: string }>) => {
        updates.push(toolTraces);
      },
    });

    accumulator.beginToolTrace('call_1', 'read', 'README.md', {
      execution_mode: 'sequential',
      batch_id: 'batch_1',
      order: 0,
    });
    accumulator.completeToolTrace('call_1');
    accumulator.beginToolTrace('call_2', 'grep', 'src', {
      execution_mode: 'sequential',
      batch_id: 'batch_1',
      order: 1,
    });

    expect(
      updates.at(-1)?.map((trace) => ({
        tool_call_id: trace.tool_call_id,
        status: trace.status,
      }))
    ).toEqual([
      { tool_call_id: 'call_1', status: 'done' },
      { tool_call_id: 'call_2', status: 'running' },
    ]);
  });

  it('does not mark running tools done when provider text continues streaming', async () => {
    const { __testables } = await loadStreamingChat();
    const updates: Array<Array<{ tool_call_id: string; status: string }>> = [];
    const accumulator = __testables.createStreamAccumulator({
      onToken: () => undefined,
      onToolTracesUpdate: (toolTraces: Array<{ tool_call_id: string; status: string }>) => {
        updates.push(toolTraces);
      },
    });

    accumulator.beginToolTrace('call_1', 'read', 'README.md');
    accumulator.appendProviderDelta('Assistant text after tool request.');

    expect(
      updates.at(-1)?.map((trace) => ({
        tool_call_id: trace.tool_call_id,
        status: trace.status,
      }))
    ).toEqual([{ tool_call_id: 'call_1', status: 'running' }]);
  });

  it('does not let stale provider traces downgrade local done traces to running', async () => {
    const { __testables } = await loadStreamingChat();
    const accumulator = __testables.createStreamAccumulator({
      onToken: () => undefined,
      onToolTracesUpdate: () => undefined,
    });

    accumulator.beginToolTrace('call_1', 'read', 'README.md');
    accumulator.completeToolTrace('call_1');
    accumulator.upsertToolTraceFromProvider({
      tool_call_id: 'call_1',
      tool_name: 'read',
      detail: 'README.md',
      status: 'running',
    });

    expect(accumulator.buildResult().toolTraces).toEqual([
      expect.objectContaining({
        tool_call_id: 'call_1',
        status: 'done',
      }),
    ]);
  });

  it('keeps an unconfirmed tool trace unknown when the provider turn ends', async () => {
    const { __testables } = await loadStreamingChat();
    const accumulator = __testables.createStreamAccumulator({
      onToken: () => undefined,
      onToolTracesUpdate: () => undefined,
    });
    accumulator.upsertToolTraceFromProvider({ tool_call_id: 'unconfirmed', tool_name: 'read', status: 'running' });

    expect(accumulator.buildResult().toolTraces).toEqual([
      expect.objectContaining({ tool_call_id: 'unconfirmed', status: 'running', recovery_state: 'unknown' }),
    ]);
  });

  it('keeps an unknown native trace unknown in live context until a confirmed result', async () => {
    const { __testables } = await loadStreamingChat();
    const accumulator = __testables.createStreamAccumulator({ onToken: () => undefined });
    accumulator.upsertToolTraceFromProvider({ tool_call_id: 'uncertain', tool_name: 'read', status: 'running', recovery_state: 'unknown' });
    expect(accumulator.snapshotLiveContext().toolTraces[0]).toMatchObject({ status: 'running', recovery_state: 'unknown' });
    accumulator.upsertToolTraceFromProvider({ tool_call_id: 'uncertain', tool_name: 'read', status: 'done' });
    expect(accumulator.snapshotLiveContext().toolTraces[0]).toMatchObject({ status: 'done', recovery_state: 'completed' });
  });

  it('maps reasoning request parameters by provider type', async () => {
    const { __testables } = await loadStreamingChat();

    const openAiBody: Record<string, unknown> = {};
    __testables.applyReasoningToChatCompletionsRequest(
      openAiBody,
      __testables.resolveChatCompletionProviderCapabilities({
        providerType: 'openai',
        modelId: 'gpt-5',
      }),
      'medium'
    );
    expect(openAiBody.reasoning_effort).toBe('medium');

    const openRouterBody: Record<string, unknown> = {};
    __testables.applyReasoningToChatCompletionsRequest(
      openRouterBody,
      __testables.resolveChatCompletionProviderCapabilities({
        providerType: 'openrouter',
        modelId: 'openai/gpt-5',
      }),
      'high'
    );
    expect(openRouterBody.reasoning).toEqual({ effort: 'high' });
    expect(openRouterBody.include_reasoning).toBe(true);

    const capabilityDrivenBody: Record<string, unknown> = {};
    __testables.applyReasoningToChatCompletionsRequest(
      capabilityDrivenBody,
      __testables.resolveChatCompletionProviderCapabilities({
        providerType: 'openai',
        modelId: 'custom-deepseek-compatible-model',
        reasoningTransportMode: 'deepseek_thinking',
      }),
      'provider-custom-level'
    );
    expect(capabilityDrivenBody).toEqual({
      thinking: { type: 'enabled' },
      reasoning_effort: 'provider-custom-level',
    });
  });

  it('uses Kimi preserved-thinking parameters without OpenAI reasoning_effort', async () => {
    const { __testables } = await loadStreamingChat();
    const kimiBody: Record<string, unknown> = {};
    const kimiProfile = __testables.resolveChatCompletionProviderCapabilities({
      providerType: 'openai',
      providerId: 'opencode-go',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      modelId: 'kimi-k2.6',
    });

    __testables.applyReasoningToChatCompletionsRequest(
      kimiBody,
      kimiProfile,
      'high'
    );

    expect(kimiBody.thinking).toEqual({ type: 'enabled', keep: 'all' });
    expect(kimiBody.reasoning_effort).toBeUndefined();
    expect(kimiBody.reasoning).toBeUndefined();
    expect(__testables.shouldRequestProviderReasoning(kimiProfile, null)).toBe(true);

    __testables.applyReasoningToChatCompletionsRequest(kimiBody, kimiProfile, 'high', {
      enabled: false,
    });
    expect(kimiBody.thinking).toBeUndefined();
    expect(__testables.shouldRequestProviderReasoning(kimiProfile, 'high', {
      enabled: false,
    })).toBe(false);
  });

  it('distinguishes unsupported reasoning parameters from rejected effort values', async () => {
    const { __testables } = await loadStreamingChat();
    expect(__testables.isReasoningUnsupportedError('Unknown parameter: reasoning_effort')).toBe(true);
    expect(__testables.isReasoningUnsupportedError('Unsupported value for reasoning')).toBe(true);
    expect(__testables.isReasoningUnsupportedError('Unknown parameter: thinking')).toBe(true);
    expect(__testables.isReasoningUnsupportedError('Request failed: 500')).toBe(false);
    expect(__testables.classifyReasoningRejection('Unknown parameter: reasoning_effort')).toBe(
      'parameter'
    );
    expect(
      __testables.classifyReasoningRejection(
        "Invalid value 'xhigh' for reasoning_effort. Supported values are low, medium, high."
      )
    ).toBe('value');
    expect(__testables.classifyReasoningRejection('reasoning_effort')).toBeNull();
  });

  it('retries a rejected reasoning value without disabling the whole parameter', async () => {
    const encoder = new TextEncoder();
    const requestBodies: Array<Record<string, unknown>> = [];
    const fetchMock = mock(async (_url: string, init?: { body?: string }) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
      requestBodies.push(body);
      if (requestBodies.length === 1) {
        return new Response(JSON.stringify({
          error: {
            message: "Invalid value 'xhigh' for reasoning_effort. Supported values are low, medium, high.",
          },
        }), { status: 400 });
      }
      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Done."}}]}\n\n'));
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'),
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
      };
    });
    const { streamChat } = await loadStreamingChat(fetchMock);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'openai-provider',
      providerType: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'test-key',
      modelId: 'gpt-future',
      reasoningEffort: 'xhigh',
      messages: [{ role: 'user', content: 'Hello' }],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete: () => undefined,
      onError: (error: Error) => {
        throw error;
      },
    });

    expect(requestBodies).toHaveLength(2);
    expect(requestBodies[0]?.reasoning_effort).toBe('xhigh');
    expect(requestBodies[1]?.reasoning_effort).toBeUndefined();
  });

  it('retries an unsupported reasoning parameter once without control fields', async () => {
    const encoder = new TextEncoder();
    const requestBodies: Array<Record<string, unknown>> = [];
    const fetchMock = mock(async (_url: string, init?: { body?: string }) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
      requestBodies.push(body);
      if (requestBodies.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: 'Unknown parameter: reasoning_effort' } }),
          { status: 400 },
        );
      }
      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Done."}}]}\n\n'));
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'),
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
      };
    });
    const { streamChat } = await loadStreamingChat(fetchMock);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'openai-provider',
      providerType: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'test-key',
      modelId: 'gpt-future',
      reasoningEffort: 'max',
      messages: [{ role: 'user', content: 'Hello' }],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete: () => undefined,
      onError: (error: Error) => {
        throw error;
      },
    });

    expect(requestBodies).toHaveLength(2);
    expect(requestBodies[0]?.reasoning_effort).toBe('max');
    expect(requestBodies[1]?.reasoning_effort).toBeUndefined();
  });

  it('gives a native reasoning retry its own generation attempt', async () => {
    const listeners = new Map<string, (event: { payload: Record<string, unknown> }) => void>();
    const requests: Array<Record<string, unknown>> = [];
    const listenMock = mock(async (eventName: string, handler: (event: { payload: Record<string, unknown> }) => void) => {
      listeners.set(eventName, handler);
      return () => { listeners.delete(eventName); };
    });
    const invokeMock = mock(async (command: string, payload?: unknown) => {
      if (command !== 'ai_stream_chat') return undefined;
      const request = (payload as { request: Record<string, unknown> }).request;
      requests.push(request);
      if (requests.length === 1) throw new Error('Unknown parameter: reasoning_effort');
      queueMicrotask(() => {
        listeners.get('ai:done')?.({
          payload: { request_id: request.request_id, output_text: 'Done.', tool_calls: [], completion_reason: 'completed' },
        });
      });
      return undefined;
    });
    const { streamChat } = await loadStreamingChat(undefined, {
      invokeImpl: invokeMock, listenImpl: listenMock, forceTauriAvailable: true,
    });
    const onComplete = mock((_result: StreamCompletionResult) => undefined);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'copilot', providerType: 'copilot', baseUrl: 'copilot://cli', modelId: 'gpt-test',
      reasoningEffort: 'high', reasoningTransportMode: 'openai_effort',
      messages: [{ role: 'user', content: 'Answer.' }],
      enableWebSearch: false, enableWebFetch: false,
      onToken: () => undefined, onComplete,
      onError: (error: Error) => { throw error; },
    });

    expect(requests).toHaveLength(2);
    expect(requests[0]?.reasoning_effort).toBe('high');
    expect(requests[1]?.reasoning_effort).toBeNull();
    const attempts = onComplete.mock.calls[0]?.[0].generationAttempts;
    expect(attempts).toHaveLength(2);
    expect(attempts?.[0]).toMatchObject({ status: 'abandoned', rawText: '' });
    expect(attempts?.[1]).toMatchObject({ status: 'completed', rawText: 'Done.', acceptedText: 'Done.' });
    expect(attempts?.[0]?.id).not.toBe(attempts?.[1]?.id);
  });

  it('serializes provider reasoning metadata without replaying visible think blocks as content', async () => {
    const { __testables } = await loadStreamingChat();
    const reasoningDetails = [{ type: 'reasoning.trace', payload: 'opaque-provider-data' }];
    const providerItem = __testables.buildAssistantChatCompletionProviderItem({
      visibleContent: '<think>native thoughts</think>\nFinal answer',
      apiContent: 'Final answer',
      reasoningContent: 'native thoughts',
      reasoningDetails,
      toolCalls: [
        {
          id: 'call_read',
          type: 'function' as const,
          function: { name: 'read', arguments: '{"path":"README.md"}' },
        },
      ],
    });

    const messages = __testables.buildChatCompletionMessages(
      [
        {
          role: 'assistant',
          content: '<think>legacy thoughts</think>\nFinal answer',
          provider_input_items: providerItem ? [providerItem] : undefined,
        },
      ],
      __testables.resolveChatCompletionProviderCapabilities({
        providerType: 'openrouter',
        modelId: 'deepseek/deepseek-v4-pro',
      })
    );

    expect(messages[0]).toEqual(
      expect.objectContaining({
        role: 'assistant',
        content: 'Final answer',
        reasoning_details: reasoningDetails,
        tool_calls: [
          expect.objectContaining({
            id: 'call_read',
            function: { name: 'read', arguments: '{"path":"README.md"}' },
          }),
        ],
      })
    );
    expect(messages[0]?.reasoning_content).toBeUndefined();
    expect(messages[1]).toEqual({
      role: 'tool',
      content: 'Tool execution aborted',
      tool_call_id: 'call_read',
    });
    expect(JSON.stringify(messages)).not.toContain('<think>');
  });

  it('normalizes tool call ids only for providers that need it', async () => {
    const { __testables } = await loadStreamingChat();
    const messages = [
      {
        role: 'assistant' as const,
        content: '',
        tool_calls: [
          {
            id: 'call:abc.123',
            type: 'function' as const,
            function: { name: 'read', arguments: '{"path":"README.md"}' },
          },
        ],
      },
      {
        role: 'tool' as const,
        content: 'FILE: README.md',
        tool_call_id: 'call:abc.123',
      },
    ];

    const claudeMessages = __testables.buildChatCompletionMessages(
      messages,
      __testables.resolveChatCompletionProviderCapabilities({
        providerType: 'openrouter',
        modelId: 'anthropic/claude-3.7-sonnet',
      })
    );
    expect(claudeMessages[0]?.tool_calls?.[0]?.id).toBe('call_abc_123');
    expect(claudeMessages[1]?.tool_call_id).toBe('call_abc_123');

    const mistralMessages = __testables.buildChatCompletionMessages(
      messages,
      __testables.resolveChatCompletionProviderCapabilities({
        providerType: 'openrouter',
        modelId: 'mistral/devstral-small',
      })
    );
    expect(mistralMessages[0]?.tool_calls?.[0]?.id).toBe('callabc12');
    expect(mistralMessages[1]?.tool_call_id).toBe('callabc12');

    const defaultMessages = __testables.buildChatCompletionMessages(
      messages,
      __testables.resolveChatCompletionProviderCapabilities({
        providerType: 'openai',
        modelId: 'gpt-4.1',
      })
    );
    expect(defaultMessages[0]?.tool_calls?.[0]?.id).toBe('call:abc.123');
    expect(defaultMessages[1]?.tool_call_id).toBe('call:abc.123');
  });

  it('repairs dangling tool calls and Mistral tool-user ordering only in API payloads', async () => {
    const { __testables } = await loadStreamingChat();
    const capabilities = __testables.resolveChatCompletionProviderCapabilities({
      providerType: 'openrouter',
      modelId: 'mistral/devstral-small',
    });

    const messages = __testables.buildChatCompletionMessages(
      [
        { role: 'user', content: 'Inspect README.' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call:abc.123',
              type: 'function' as const,
              function: { name: 'read', arguments: '{"path":"README.md"}' },
            },
          ],
        },
        { role: 'user', content: 'Continue.' },
      ],
      capabilities
    );

    expect(messages).toEqual([
      { role: 'user', content: 'Inspect README.' },
      expect.objectContaining({
        role: 'assistant',
        tool_calls: [
          expect.objectContaining({
            id: 'callabc12',
          }),
        ],
      }),
      {
        role: 'tool',
        content: 'Tool execution aborted',
        tool_call_id: 'callabc12',
      },
      {
        role: 'assistant',
        content: 'Done.',
      },
      { role: 'user', content: 'Continue.' },
    ]);
  });

  it('converts orphan tool messages into assistant context before provider send', async () => {
    const { __testables } = await loadStreamingChat();
    const messages = __testables.buildChatCompletionMessages(
      [
        { role: 'assistant', content: 'Compacted historical tool result.' },
        {
          role: 'tool',
          content: 'FILE: README.md\n\n# Macro',
          tool_call_id: 'call_read',
        },
        { role: 'user', content: 'Continue.' },
      ],
      __testables.resolveChatCompletionProviderCapabilities({
        providerType: 'openai',
        providerId: 'opencode-go',
        baseUrl: 'https://opencode.ai/zen/go/v1',
        modelId: 'deepseek-v4-flash',
      })
    );

    expect(messages).toEqual([
      { role: 'assistant', content: 'Compacted historical tool result.' },
      {
        role: 'assistant',
        content: expect.stringContaining('Historical tool result preserved as context'),
      },
      { role: 'user', content: 'Continue.' },
    ]);
    expect(messages.some((message: Record<string, unknown>) => message.role === 'tool')).toBe(false);
  });

  it('keeps valid parallel tool responses and converts only orphan tool results', async () => {
    const { __testables } = await loadStreamingChat();
    const messages = __testables.buildChatCompletionMessages(
      [
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call_read',
              type: 'function' as const,
              function: { name: 'read', arguments: '{"path":"README.md"}' },
            },
            {
              id: 'call_glob',
              type: 'function' as const,
              function: { name: 'glob', arguments: '{"pattern":"*.ts"}' },
            },
          ],
        },
        {
          role: 'tool',
          content: 'FILE: README.md',
          tool_call_id: 'call_read',
        },
        {
          role: 'tool',
          content: 'orphan terminal output',
          tool_call_id: 'call_terminal',
        },
        {
          role: 'tool',
          content: 'MATCHES: src/index.ts',
          tool_call_id: 'call_glob',
        },
      ],
      __testables.resolveChatCompletionProviderCapabilities({
        providerType: 'openai',
        modelId: 'gpt-4.1',
      })
    );

    expect(messages).toEqual([
      expect.objectContaining({ role: 'assistant' }),
      { role: 'tool', content: 'FILE: README.md', tool_call_id: 'call_read' },
      {
        role: 'tool',
        content: 'MATCHES: src/index.ts',
        tool_call_id: 'call_glob',
      },
      {
        role: 'assistant',
        content: expect.stringContaining('orphan terminal output'),
      },
    ]);
  });

  it('injects a hidden noop tool only for LiteLLM proxy payload compatibility', async () => {
    const { __testables } = await loadStreamingChat();
    const toolHistoryMessages = [
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'call_read',
            type: 'function',
            function: { name: 'read', arguments: '{"path":"README.md"}' },
          },
        ],
      },
      {
        role: 'tool',
        content: 'FILE: README.md',
        tool_call_id: 'call_read',
      },
    ];
    const liteLlmCapabilities = __testables.resolveChatCompletionProviderCapabilities({
      providerType: 'openai',
      providerId: 'team-litellm-proxy',
      baseUrl: 'https://llm.example.com/litellm/v1',
      modelId: 'openai/gpt-4.1',
    });
    const liteLlmBody: Record<string, unknown> = {};

    __testables.applyToolsToChatCompletionsRequest(
      liteLlmBody,
      [],
      liteLlmCapabilities,
      toolHistoryMessages
    );

    expect((liteLlmBody.tools as Array<{ function?: { name?: string } }>)[0]?.function?.name).toBe(
      '_noop'
    );
    expect(liteLlmBody.tool_choice).toBe('auto');

    const defaultCapabilities = __testables.resolveChatCompletionProviderCapabilities({
      providerType: 'openai',
      modelId: 'gpt-4.1',
    });
    const defaultBody: Record<string, unknown> = {};
    __testables.applyToolsToChatCompletionsRequest(
      defaultBody,
      [],
      defaultCapabilities,
      toolHistoryMessages
    );
    expect(defaultBody.tools).toBeUndefined();
  });

  it('includes enabled MCP tools in provider tool definitions', async () => {
    const { __testables } = await loadStreamingChat();

    const tools = __testables.collectAllowedTools({
      allowedTools: new Set(['mcp__github__list_issues']),
      enableWebSearch: false,
      enableWebFetch: false,
      mcpTools: [
        {
          id: 'mcp__github__list_issues',
          serverId: 'github',
          name: 'list_issues',
          description: 'List GitHub issues',
          inputSchema: {
            type: 'object',
            properties: { state: { type: 'string' } },
          },
        },
      ],
    }) as Array<{ function?: { name?: string; parameters?: unknown } }>;

    expect(tools).toHaveLength(1);
    expect(tools[0]?.function?.name).toBe('mcp__github__list_issues');
    expect(tools[0]?.function?.parameters).toEqual({
      type: 'object',
      properties: { state: { type: 'string' } },
    });
  });

  it('serializes Kimi reasoning_content and tool names for OpenCode Go Kimi only', async () => {
    const { __testables } = await loadStreamingChat();
    const assistantItem = __testables.buildAssistantChatCompletionProviderItem({
      visibleContent: '<think>Need context.</think>',
      apiContent: '',
      reasoningContent: 'Need context.',
      reasoningDetails: [],
      toolCalls: [
        {
          id: 'call_read',
          type: 'function' as const,
          function: { name: 'read', arguments: '{"path":"README.md"}' },
        },
      ],
    });
    const toolItem = __testables.buildToolChatCompletionProviderItem(
      'call_read',
      'FILE: README.md\n\n# Macro',
      'read'
    );

    const kimiMessages = __testables.buildChatCompletionMessages(
      [
        {
          role: 'assistant',
          content: '',
          provider_input_items: assistantItem ? [assistantItem] : undefined,
        },
        {
          role: 'tool',
          content: 'FILE: README.md\n\n# Macro',
          provider_input_items: [toolItem],
        },
      ],
      __testables.resolveChatCompletionProviderCapabilities({
        providerType: 'openai',
        providerId: 'opencode-go',
        baseUrl: 'https://opencode.ai/zen/go/v1',
        modelId: 'kimi-k2.6',
      })
    );

    expect(kimiMessages[0]).toEqual(
      expect.objectContaining({
        role: 'assistant',
        content: '',
        reasoning_content: 'Need context.',
      })
    );
    expect(kimiMessages[1]).toEqual({
      role: 'tool',
      content: 'FILE: README.md\n\n# Macro',
      tool_call_id: 'call_read',
      name: 'read',
    });

    const glmMessages = __testables.buildChatCompletionMessages(
      [
        {
          role: 'assistant',
          content: '',
          provider_input_items: assistantItem ? [assistantItem] : undefined,
        },
        {
          role: 'tool',
          content: 'FILE: README.md\n\n# Macro',
          provider_input_items: [toolItem],
        },
      ],
      __testables.resolveChatCompletionProviderCapabilities({
        providerType: 'openai',
        providerId: 'opencode-go',
        baseUrl: 'https://opencode.ai/zen/go/v1',
        modelId: 'glm-5',
      })
    );

    expect(glmMessages[0]?.reasoning_content).toBeUndefined();
    expect(glmMessages[1]).not.toHaveProperty('name');
  });

  it('compacts provider_input_items before final Chat Completions serialization', async () => {
    const { __testables } = await loadStreamingChat();
    const hugeReasoning = `Need context.\n${'provider trace payload\n'.repeat(1200)}`;
    const assistantProviderItem = __testables.buildAssistantChatCompletionProviderItem({
      visibleContent: 'I inspected the runtime trace.',
      apiContent: 'I inspected the runtime trace.',
      reasoningContent: hugeReasoning,
      reasoningDetails: [{ trace: hugeReasoning }],
      toolCalls: [
        {
          id: 'call_read',
          type: 'function' as const,
          function: { name: 'read', arguments: '{"path":"src/runtime.ts"}' },
        },
      ],
    });
    const orderedMessages: ChatMessage[] = [
      {
        id: 'u1',
        task_id: 'task-1',
        conversation_id: 'conv-1',
        role: 'user',
        content: 'Inspect the runtime.',
        timestamp: '2026-04-05T00:00:00.000Z',
      },
      {
        id: 'a1',
        task_id: 'task-1',
        conversation_id: 'conv-1',
        role: 'assistant',
        content: 'Older answer.',
        timestamp: '2026-04-05T00:00:01.000Z',
      },
      {
        id: 'u2',
        task_id: 'task-1',
        conversation_id: 'conv-1',
        role: 'user',
        content: 'Inspect the latest trace.',
        timestamp: '2026-04-05T00:00:02.000Z',
      },
      {
        id: 'a2',
        task_id: 'task-1',
        conversation_id: 'conv-1',
        role: 'assistant',
        content: 'I inspected the runtime trace.',
        timestamp: '2026-04-05T00:00:03.000Z',
      },
      {
        id: 'u3',
        task_id: 'task-1',
        conversation_id: 'conv-1',
        role: 'user',
        content: 'Now answer.',
        timestamp: '2026-04-05T00:00:04.000Z',
      },
    ];
    const preparedMessages = orderedMessages.map((message) => ({
      role: message.role,
      content: message.content,
      ...(message.id === 'a2' && assistantProviderItem
        ? { provider_input_items: [assistantProviderItem] }
        : {}),
    }));
    const profile = __testables.resolveChatCompletionProviderCapabilities({
      providerType: 'openai',
      providerId: 'opencode-go',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      modelId: 'kimi-k2.6',
    });
    const rawPayload = __testables.buildChatCompletionMessages(
      preparedMessages,
      profile,
    );

    const compacted = await buildCompactedMessagesForRequest({
      systemMessage: 'You are Macro.',
      preparedMessages,
      orderedMessages,
      citations: [],
      toolDefinitions: [],
      modelContextWindowTokens: 8000,
      mode: 'overflow_recovery',
      forceCompaction: true,
      forcePrune: true,
      generateSummary: async () => 'Current objective: answer from the runtime trace.',
    });
    const compactedPayload = __testables.buildChatCompletionMessages(
      compacted.messages,
      profile,
    );

    expect(JSON.stringify(rawPayload)).toContain('provider trace payload');
    expect(JSON.stringify(compactedPayload)).not.toContain('provider trace payload');
    expect(JSON.stringify(compactedPayload).length).toBeLessThan(
      JSON.stringify(rawPayload).length,
    );
  });

  it('coalesces every system instruction at the beginning for strict compatible servers', async () => {
    const { __testables } = await loadStreamingChat();
    const profile = __testables.resolveChatCompletionProviderCapabilities({
      providerType: 'openai',
      providerId: 'andrologic',
      baseUrl: 'https://example.invalid/v1',
      modelId: 'qwen3.5',
    });
    const payload = __testables.buildChatCompletionMessages(
      [
        { role: 'system', content: 'Base instruction.' },
        { role: 'user', content: 'Run the tool.' },
        { role: 'assistant', content: 'Working.' },
        { role: 'system', content: 'Retry after a tool error.' },
      ],
      profile,
    );

    expect(payload).toEqual([
      {
        role: 'system',
        content: 'Base instruction.\n\nRetry after a tool error.',
      },
      { role: 'user', content: 'Run the tool.' },
      { role: 'assistant', content: 'Working.' },
    ]);
    expect(() => __testables.validateChatCompletionMessageSequence(payload)).not.toThrow();
  });

  it('rejects a non-leading system message before the provider request', async () => {
    const { __testables } = await loadStreamingChat();

    expect(() =>
      __testables.validateChatCompletionMessageSequence([
        { role: 'user', content: 'Hello' },
        { role: 'system', content: 'Too late' },
      ]),
    ).toThrow('system message at index 1 is not leading');
  });

  it('replays DeepSeek reasoning_content only when the history has tool calls', async () => {
    const { __testables } = await loadStreamingChat();
    const providerItem = __testables.buildAssistantChatCompletionProviderItem({
      visibleContent: '<think>Need context.</think>',
      apiContent: '',
      reasoningContent: 'Need context.',
      reasoningDetails: [],
      toolCalls: [],
    });
    const capabilities = __testables.resolveChatCompletionProviderCapabilities({
      providerType: 'deepseek',
      modelId: 'deepseek-v4-pro',
    });

    const plainMessages = __testables.buildChatCompletionMessages(
      [
        {
          role: 'assistant',
          content: '',
          provider_input_items: providerItem ? [providerItem] : undefined,
        },
      ],
      capabilities
    );
    expect(plainMessages[0]?.reasoning_content).toBeUndefined();

    const toolMessages = __testables.buildChatCompletionMessages(
      [
        {
          role: 'assistant',
          content: '',
          provider_input_items: providerItem ? [providerItem] : undefined,
        },
        { role: 'tool', content: 'FILE: README.md', tool_call_id: 'call_read' },
      ],
      capabilities
    );
    expect(toolMessages[0]?.reasoning_content).toBe('Need context.');
  });

  it('sends OpenCode Go Kimi preserved-thinking payloads across tool calls', async () => {
    const encoder = new TextEncoder();
    const requestBodies: Array<Record<string, unknown>> = [];
    let requestCount = 0;
    const fetchMock = mock(async (_url: string, init?: { body?: string }): Promise<unknown> => {
      requestCount += 1;
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
      requestBodies.push(body);

      if (requestCount === 1) {
        expect(body.thinking).toEqual({ type: 'enabled', keep: 'all' });
        expect(body.reasoning_effort).toBeUndefined();
        return {
          ok: true,
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  'data: {"choices":[{"delta":{"reasoning_content":"Need file context.","tool_calls":[{"index":0,"id":"call_read","type":"function","function":{"name":"read","arguments":"{\\"path\\":\\"README.md\\"}"}}]}}]}\n\n'
                )
              );
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            },
          }),
          text: async () => '',
          json: async () => ({}),
        };
      }

      const assistantMessage = (body.messages as Array<Record<string, unknown>>).find(
        (message) => message.role === 'assistant'
      );
      const toolMessage = (body.messages as Array<Record<string, unknown>>).find(
        (message) => message.role === 'tool'
      );
      expect(body.thinking).toEqual({ type: 'enabled', keep: 'all' });
      expect(body.reasoning_effort).toBeUndefined();
      expect(assistantMessage).toEqual(
        expect.objectContaining({
          content: '',
          reasoning_content: 'Need file context.',
        })
      );
      expect(toolMessage).toEqual(
        expect.objectContaining({
          tool_call_id: 'call_read',
          name: 'read',
        })
      );

      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{"content":"Done."}}]}\n\n')
            );
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
        text: async () => '',
        json: async () => ({}),
      };
    });
    const invokeImpl = mock(async () => {
      throw new Error('Kimi preserved-thinking profiles must use the generic HTTP path.');
    });
    const { streamChat } = await loadStreamingChat(fetchMock, {
      forceTauriAvailable: true,
      invokeImpl,
    });

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'opencode-go',
      providerType: 'openai',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      modelId: 'kimi-k2.6',
      reasoningEffort: 'high',
      messages: [{ role: 'user', content: 'Inspect README.' }],
      allowedToolIds: ['read'],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete: () => undefined,
      onError: (error: Error) => {
        throw error;
      },
      onToolCall: async () => 'FILE: README.md\n\n# Macro',
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(invokeImpl).not.toHaveBeenCalled();
    expect(requestBodies).toHaveLength(2);
  });

  it('allows compaction before generic provider follow-up requests after tool results', async () => {
    const encoder = new TextEncoder();
    const requestBodies: Array<{ messages?: Array<Record<string, unknown>> }> = [];
    let requestCount = 0;
    const fetchMock = mock(async (_url: string, init?: { body?: string }) => {
      requestCount += 1;
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
      requestBodies.push(body);

      if (requestCount === 1) {
        return {
          ok: true,
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_read","type":"function","function":{"name":"read","arguments":"{\\"path\\":\\"README.md\\"}"}}]}}]}\n\n'
                )
              );
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            },
          }),
          text: async () => '',
          json: async () => ({}),
        };
      }

      expect(JSON.stringify(body.messages)).toContain('[COMPACTED CONVERSATION STATE]');
      expect(JSON.stringify(body.messages)).not.toContain('FILE: README.md');
      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{"content":"Done."}}]}\n\n')
            );
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
        text: async () => '',
        json: async () => ({}),
      };
    });
    const onBeforeFollowUpRequest = mock(
      async (request: StreamingFollowUpCompactionRequest) => {
        expect(request.reason).toBe('tool_results');
        expect(request.toolResultCount).toBe(1);
        expect(JSON.stringify(request.messages)).toContain('FILE: README.md');
        expect(JSON.stringify(request.messages)).not.toContain(
          'For file analysis tasks, use only the exact tool outputs',
        );
        return {
          messages: [
            {
              role: 'system' as const,
              content: '[COMPACTED CONVERSATION STATE]\nTool output summarized.',
            },
            {
              role: 'user' as const,
              content: 'Continue.',
            },
          ],
        };
      },
    );
    const { streamChat } = await loadStreamingChat(fetchMock);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'provider-1',
      providerType: 'openai',
      baseUrl: 'https://example.com',
      modelId: 'gpt-4.1',
      messages: [{ role: 'user', content: 'Inspect README.' }],
      allowedToolIds: ['read'],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete: () => undefined,
      onError: (error: Error) => {
        throw error;
      },
      onToolCall: async () => 'FILE: README.md\n\n' + 'A'.repeat(6000),
      onBeforeFollowUpRequest,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onBeforeFollowUpRequest).toHaveBeenCalledTimes(1);
    expect(requestBodies[1]?.messages).toEqual([
      {
        role: 'system',
        content: expect.stringContaining(
          'For file analysis tasks, use only the exact tool outputs',
        ),
      },
      { role: 'user', content: 'Continue.' },
    ]);
    expect(String(requestBodies[1]?.messages?.[0]?.content)).toContain(
      '[COMPACTED CONVERSATION STATE]\nTool output summarized.',
    );
  });

  it('returns invalid tool arguments to the model without sending a late system message', async () => {
    const encoder = new TextEncoder();
    const requestBodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
    const fetchMock = mock(async (_url: string, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? '{}') as {
        messages: Array<Record<string, unknown>>;
      };
      requestBodies.push(body);

      if (requestBodies.length === 1) {
        return {
          ok: true,
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_edit","type":"function","function":{"name":"edit_source_passage","arguments":"{\\"action\\":\\"reclassify\\"}"}}]}}]}\n\n',
                ),
              );
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            },
          }),
          text: async () => '',
          json: async () => ({}),
        };
      }

      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{"content":"I need a citation id."}}]}\n\n'),
            );
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'),
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
        text: async () => '',
        json: async () => ({}),
      };
    });
    const onToolCall = mock(async () => 'must not execute');
    const { streamChat } = await loadStreamingChat(fetchMock);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'andrologic',
      providerType: 'openai',
      baseUrl: 'https://example.invalid/v1',
      modelId: 'qwen3.5',
      messages: [
        { role: 'system', content: 'You are Macro.' },
        { role: 'user', content: 'Reclassify the source.' },
      ],
      allowedToolIds: ['edit_source_passage'],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete: () => undefined,
      onError: (error: Error) => {
        throw error;
      },
      onToolCall,
    });

    expect(onToolCall).not.toHaveBeenCalled();
    expect(requestBodies).toHaveLength(2);
    const followUpMessages = requestBodies[1]?.messages ?? [];
    expect(followUpMessages.filter((message) => message.role === 'system')).toHaveLength(1);
    expect(followUpMessages[0]?.role).toBe('system');
    expect(String(followUpMessages[0]?.content)).toContain(
      'One or more tool calls failed',
    );
    expect(followUpMessages.at(-1)).toEqual(
      expect.objectContaining({
        role: 'tool',
        content: expect.stringContaining('$.citation_id required value is missing'),
      }),
    );
  });

  it('does not apply the restricted Macro schema validator to MCP tools', async () => {
    const encoder = new TextEncoder();
    let requestCount = 0;
    const fetchMock = mock(async () => {
      requestCount += 1;
      const data =
        requestCount === 1
          ? '{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_mcp","type":"function","function":{"name":"mcp__demo__count","arguments":"{\\"count\\":1}"}}]}}]}'
          : '{"choices":[{"delta":{"content":"Done."}}]}';
      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${data}\n\ndata: [DONE]\n\n`));
            controller.close();
          },
        }),
        text: async () => '',
        json: async () => ({}),
      };
    });
    const onToolCall = mock(
      async (_toolName: string, _args: Record<string, unknown>) => 'counted',
    );
    const { streamChat } = await loadStreamingChat(fetchMock);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'custom',
      providerType: 'openai',
      baseUrl: 'https://example.invalid/v1',
      modelId: 'model',
      messages: [{ role: 'user', content: 'Count.' }],
      allowedToolIds: ['mcp__demo__count'],
      mcpTools: [
        {
          id: 'mcp__demo__count',
          serverId: 'demo',
          name: 'count',
          description: 'Count an integer.',
          inputSchema: {
            type: 'object',
            properties: { count: { type: 'integer' } },
            required: ['count'],
          },
        },
      ],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete: () => undefined,
      onError: (error: Error) => {
        throw error;
      },
      onToolCall,
    });

    expect(onToolCall).toHaveBeenCalledTimes(1);
    expect(onToolCall.mock.calls[0]?.[1]).toEqual({ count: 1 });
  });

  it('marks a failed workspace-backed read_file result as an error', async () => {
    const encoder = new TextEncoder();
    const requestBodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
    const fetchMock = mock(async (_url: string, init?: { body?: string }) => {
      requestBodies.push(JSON.parse(init?.body ?? '{}'));
      const data =
        requestBodies.length === 1
          ? '{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_file","type":"function","function":{"name":"read_file","arguments":"{\\"file\\":\\"missing.txt\\"}"}}]}}]}'
          : '{"choices":[{"delta":{"content":"The read failed."}}]}';
      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${data}\n\ndata: [DONE]\n\n`));
            controller.close();
          },
        }),
        text: async () => '',
        json: async () => ({}),
      };
    });
    const { streamChat } = await loadStreamingChat(fetchMock);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'custom',
      providerType: 'openai',
      baseUrl: 'https://example.invalid/v1',
      modelId: 'model',
      messages: [{ role: 'user', content: 'Read the file.' }],
      allowedToolIds: ['read_file', 'read'],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete: () => undefined,
      onError: (error: Error) => {
        throw error;
      },
      onToolCall: async () => ({
        kind: 'result',
        result: 'File not found: missing.txt',
        isError: true,
        errorKind: 'execution',
      }),
    });

    const systemContent = requestBodies[1]?.messages
      .filter((message) => message.role === 'system')
      .map((message) => String(message.content))
      .join('\n');
    expect(systemContent).toContain('One or more tool calls failed');
    expect(requestBodies[1]?.messages.at(-1)).toEqual(
      expect.objectContaining({
        role: 'tool',
        content: expect.stringContaining('File not found: missing.txt'),
      }),
    );
  });

  it('validates non-streaming provider payloads before fetch', async () => {
    const fetchMock = mock(async () => {
      throw new Error('fetch must not run for an invalid payload');
    });
    const { sendChatNonStreaming } = await loadStreamingChat(fetchMock);

    await expect(
      sendChatNonStreaming({
        providerId: 'custom',
        providerType: 'openai',
        baseUrl: 'https://example.invalid/v1',
        modelId: 'model',
        messages: [
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'duplicate',
                type: 'function',
                function: { name: 'read', arguments: '{"path":"a"}' },
              },
              {
                id: 'duplicate',
                type: 'function',
                function: { name: 'read', arguments: '{"path":"b"}' },
              },
            ],
          },
          { role: 'tool', content: 'a', tool_call_id: 'duplicate' },
        ],
        onComplete: () => undefined,
        onError: () => undefined,
      }),
    ).rejects.toThrow('duplicate id duplicate');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('continues the active turn when a steering message arrives before completion', async () => {
    const encoder = new TextEncoder();
    const requestBodies: Array<{ messages?: Array<Record<string, unknown>> }> = [];
    const fetchMock = mock(async (_url: string, init?: { body?: string }) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
      requestBodies.push(body);
      const content = requestBodies.length === 1 ? 'Initial answer.' : 'Adjusted answer.';
      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(`data: {"choices":[{"delta":{"content":"${content}"}}]}\n\n`),
            );
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'),
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
        text: async () => '',
        json: async () => ({}),
      };
    });
    let pending = true;
    const { streamChat } = await loadStreamingChat(fetchMock);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'provider-1',
      providerType: 'openai',
      baseUrl: 'https://example.com',
      modelId: 'gpt-4.1',
      messages: [{ role: 'user', content: 'Start.' }],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete: () => undefined,
      onError: (error: Error) => { throw error; },
      consumePendingSteers: () => {
        if (!pending) return [];
        pending = false;
        return [{ role: 'user', content: 'Use the new direction.' }];
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requestBodies[1]?.messages).toContainEqual({
      role: 'user',
      content: 'Use the new direction.',
    });
  });

  it('retries Kimi-compatible providers without thinking when the gateway rejects it', async () => {
    const encoder = new TextEncoder();
    const requestBodies: Array<Record<string, unknown>> = [];
    const fetchMock = mock(async (_url: string, init?: { body?: string }): Promise<unknown> => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
      requestBodies.push(body);

      if (requestBodies.length === 1) {
        expect(body.thinking).toEqual({ type: 'enabled', keep: 'all' });
        return new Response(
          JSON.stringify({ error: { message: 'Unknown parameter: thinking' } }),
          { status: 400 },
        );
      }

      expect(body.thinking).toBeUndefined();
      expect(body.reasoning_effort).toBeUndefined();
      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{"content":"Done."}}]}\n\n')
            );
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
        text: async () => '',
        json: async () => ({}),
      };
    });
    const { streamChat } = await loadStreamingChat(fetchMock);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'opencode-go',
      providerType: 'openai',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      modelId: 'kimi-k2.6',
      messages: [{ role: 'user', content: 'Hello.' }],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete: () => undefined,
      onError: (error: Error) => {
        throw error;
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requestBodies).toHaveLength(2);
  });

  it('classifies context overflow as non-retryable', async () => {
    const { __testables } = await loadStreamingChat();
    const statusError = __testables.classifyProviderError('Request failed: 413', 413);
    const codeError = __testables.classifyProviderError(
      'prompt too long context_length_exceeded',
      400
    );

    expect(statusError.kind).toBe('context_overflow');
    expect(statusError.retryable).toBe(false);
    expect(codeError.kind).toBe('context_overflow');
    expect(codeError.retryable).toBe(false);
    expect(__testables.isContextOverflowError('model_context_window_exceeded', 400)).toBe(true);
    expect(__testables.isContextOverflowError('400 (no body)', 400)).toBe(true);
    expect(
      __testables.isContextOverflowError(
        'input token count 120000 exceeds the maximum of 64000',
        400,
      ),
    ).toBe(true);
    expect(
      __testables.isContextOverflowError('input is too long for requested model', 400),
    ).toBe(true);
  });

  it('preserves provider error details for UI presentation', async () => {
    const { __testables } = await loadStreamingChat();
    const error = __testables.classifyProviderError(
      'Quota exceeded rate_limit_exceeded rate_limit',
      429,
      12000,
      {
        providerMessage: 'Quota exceeded',
        providerCode: 'rate_limit_exceeded',
        providerType: 'rate_limit',
        providerRawBodyExcerpt: '{"error":{"message":"Quota exceeded"}}',
      }
    );

    expect(error.name).toBe('ProviderRuntimeError');
    expect(error.providerError).toBe(true);
    expect(error.kind).toBe('rate_limited');
    expect(error.status).toBe(429);
    expect(error.retryAfterMs).toBe(12000);
    expect(error.providerMessage).toBe('Quota exceeded');
    expect(error.providerCode).toBe('rate_limit_exceeded');
    expect(error.providerType).toBe('rate_limit');
    expect(error.providerRawBodyExcerpt).toContain('Quota exceeded');
  });

  it('detects repeated identical tool calls before entering another tool loop', async () => {
    const { __testables } = await loadStreamingChat();
    const repeatedCall = {
      id: 'call_4',
      type: 'function' as const,
      function: { name: 'read', arguments: '{"path":"README.md"}' },
    };
    const currentMessages = ['call_1', 'call_2', 'call_3'].map((id) => ({
      role: 'assistant' as const,
      content: '',
      tool_calls: [
        {
          id,
          type: 'function' as const,
          function: { name: 'read', arguments: '{"path":"README.md"}' },
        },
      ],
    }));

    expect(__testables.isRepeatedToolCallLoop(currentMessages, repeatedCall)).toBe(true);
    expect(
      __testables.isRepeatedToolCallLoop(currentMessages.slice(1), repeatedCall)
    ).toBe(false);
    expect(
      __testables.isRepeatedToolCallLoop(currentMessages, {
        ...repeatedCall,
        function: { name: 'read', arguments: '{"path":"CHANGELOG.md"}' },
      })
    ).toBe(false);
  });

  it('does not retry context overflow failures blindly', async () => {
    const fetchMock = mock(async () => ({
      ok: false,
      status: 413,
      headers: new Headers(),
      text: async () =>
        JSON.stringify({
          error: {
            message: 'Request entity too large',
            code: 'context_length_exceeded',
          },
        }),
      json: async () => ({}),
    }));
    const { streamChat } = await loadStreamingChat(fetchMock);
    const onError = mock(() => undefined);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'openrouter',
      providerType: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      modelId: 'openai/gpt-4.1',
      messages: [{ role: 'user', content: 'Huge prompt.' }],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete: () => undefined,
      onError,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'context_overflow',
        retryable: false,
      })
    );
  });

  it('repairs DeepSeek thinking-mode follow-up requests by replaying native reasoning_content', async () => {
    const encoder = new TextEncoder();
    const requestBodies: Array<{ messages?: Array<Record<string, unknown>> }> = [];
    let requestCount = 0;
    const fetchMock = mock(async (_url: string, init?: { body?: string }) => {
      requestCount += 1;
      requestBodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));

      if (requestCount === 1) {
        return {
          ok: true,
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  'data: {"choices":[{"delta":{"reasoning_content":"Need file context.","tool_calls":[{"index":0,"id":"call_read","type":"function","function":{"name":"read","arguments":"{\\"path\\":\\"README.md\\"}"}}]}}]}\n\n'
                )
              );
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            },
          }),
          text: async () => '',
          json: async () => ({}),
        };
      }

      if (requestCount === 2) {
        const assistantMessage = requestBodies[1]?.messages?.find(
          (message) => message.role === 'assistant'
        );
        expect(assistantMessage?.reasoning_content).toBeUndefined();
        return new Response(JSON.stringify({
          error: {
            message: 'The reasoning_content in the thinking mode must be passed back to the API.',
          },
        }), { status: 400 });
      }

      const assistantMessage = requestBodies[2]?.messages?.find(
        (message) => message.role === 'assistant'
      );
      expect(assistantMessage).toEqual(
        expect.objectContaining({
          content: '',
          reasoning_content: 'Need file context.',
          tool_calls: [
            expect.objectContaining({
              id: 'call_read',
              function: { name: 'read', arguments: '{"path":"README.md"}' },
            }),
          ],
        })
      );
      expect(JSON.stringify(requestBodies[2]?.messages)).not.toContain('<think>');

      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{"content":"Done."}}]}\n\n')
            );
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
        text: async () => '',
        json: async () => ({}),
      };
    });
    const { streamChat } = await loadStreamingChat(fetchMock);
    const onComplete = mock((_: StreamCompletionResult) => undefined);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'openrouter',
      providerType: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      modelId: 'provider/reasoner',
      messages: [{ role: 'user', content: 'Inspect README.' }],
      allowedToolIds: ['read'],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete,
      onError: (error: Error) => {
        throw error;
      },
      onToolCall: async () => 'FILE: README.md\n\n# Macro',
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        visibleContent: '<think>Need file context.</think>Done.',
        providerInputItems: expect.arrayContaining([
          expect.objectContaining({
            type: 'chat_completion_message',
            role: 'assistant',
            reasoning_content: 'Need file context.',
          }),
          expect.objectContaining({
            type: 'chat_completion_message',
            role: 'tool',
            tool_call_id: 'call_read',
          }),
        ]),
      })
    );
  });

  it('stops immediately when the configured max turn budget is reached', async () => {
    const encoder = new TextEncoder();
    const requestBodies: Array<Record<string, unknown>> = [];
    let requestCount = 0;
    const fetchMock = mock(async (_url: string, init?: { body?: string }) => {
      requestCount += 1;
      requestBodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));

      if (requestCount <= 3) {
        return {
          ok: true,
          body: new ReadableStream({
            start(controller) {
              const path = requestCount === 1 ? 'README.md' : 'package.json';
              controller.enqueue(
                encoder.encode(
                  `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_read_${requestCount}","type":"function","function":{"name":"read","arguments":"{\\"path\\":\\"${path}\\"}"}}]}}]}\n\n`
                )
              );
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            },
          }),
          text: async () => '',
          json: async () => ({}),
        };
      }

      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{"content":"Final summary."}}]}\n\n')
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
        text: async () => '',
        json: async () => ({}),
      };
    });
    const { streamChat } = await loadStreamingChat(fetchMock);
    const onComplete = mock((_: StreamCompletionResult) => undefined);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'provider-1',
      providerType: 'openai',
      baseUrl: 'https://example.com',
      modelId: 'gpt-4.1',
      messages: [{ role: 'user', content: 'Inspect files.' }],
      allowedToolIds: ['read'],
      maxTurns: 3,
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete,
      onError: (error: Error) => {
        throw error;
      },
      onToolCall: async (_toolName: string, args: Record<string, unknown>) =>
        `FILE: ${args.path}\n\nok`,
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(requestBodies[2]?.tools).toBeDefined();
    expect(requestBodies[2]?.tool_choice).toBe('auto');
    expect(JSON.stringify(requestBodies)).not.toContain(
      'Finish the answer now in natural language without using tools.'
    );
    const finalResult = onComplete.mock.calls[0]?.[0];
    expect(finalResult?.completionReason).toBe('tool_turn_limit');
    expect(finalResult?.visibleContent).not.toContain('[Macro]');
    expect(finalResult?.visibleContent).not.toContain('Limite de tours atteinte');
    expect(finalResult?.visibleContent).not.toContain('Final summary.');
  });

  it('does not emit a post-tool fallback when stopping at the max turn budget', async () => {
    const encoder = new TextEncoder();
    let requestCount = 0;
    const fetchMock = mock(async () => {
      requestCount += 1;

      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            const path = `README-${requestCount}.md`;
            controller.enqueue(
              encoder.encode(
                `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_read_${requestCount}","type":"function","function":{"name":"read","arguments":"{\\"path\\":\\"${path}\\"}"}}]}}]}\n\n`
              )
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
        text: async () => '',
        json: async () => ({}),
      };
    });
    const { streamChat } = await loadStreamingChat(fetchMock);
    const onToolCall = mock(async () => 'FILE: README.md\n\nok');
    const onComplete = mock((_: StreamCompletionResult) => undefined);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'provider-1',
      providerType: 'openai',
      baseUrl: 'https://example.com',
      modelId: 'gpt-4.1',
      messages: [{ role: 'user', content: 'Inspect files.' }],
      allowedToolIds: ['read'],
      maxTurns: 3,
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete,
      onError: (error: Error) => {
        throw error;
      },
      onToolCall,
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(onToolCall).toHaveBeenCalledTimes(3);
    const finalResult = onComplete.mock.calls[0]?.[0];
    expect(finalResult?.completionReason).toBe('tool_turn_limit');
    expect(finalResult?.visibleContent).not.toContain(
      "Le dernier tour sans outils n'a pas fourni de reponse finale exploitable."
    );
    expect(finalResult?.visibleContent).not.toContain('[Macro]');
  });

  it('does not force a final no-tool turn when max turns is omitted by default', async () => {
    const encoder = new TextEncoder();
    const requestBodies: Array<Record<string, unknown>> = [];
    let requestCount = 0;
    const fetchMock = mock(async (_url: string, init?: RequestInit) => {
      requestCount += 1;
      requestBodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));

      if (requestCount <= 4) {
        return {
          ok: true,
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_read_${requestCount}","type":"function","function":{"name":"read","arguments":"{\\"path\\":\\"file-${requestCount}.md\\"}"}}]}}]}\n\n`
                )
              );
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            },
          }),
          text: async () => '',
          json: async () => ({}),
        };
      }

      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{"content":"Final after tools."}}]}\n\n')
            );
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
        text: async () => '',
        json: async () => ({}),
      };
    });
    const { streamChat } = await loadStreamingChat(fetchMock);
    const onToolCall = mock(async () => 'FILE: file.md\n\nok');
    const onComplete = mock((_: StreamCompletionResult) => undefined);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'provider-1',
      providerType: 'openai',
      baseUrl: 'https://example.com',
      modelId: 'gpt-4.1',
      messages: [{ role: 'user', content: 'Inspect files.' }],
      allowedToolIds: ['read'],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete,
      onError: (error: Error) => {
        throw error;
      },
      onToolCall,
    });

    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(onToolCall).toHaveBeenCalledTimes(4);
    expect(requestBodies[4]?.tools).toBeDefined();
    const finalResult = onComplete.mock.calls[0]?.[0];
    expect(finalResult?.completionReason).toBe('completed');
    expect(finalResult?.visibleContent).not.toContain('Limite de tours atteinte');
    expect(finalResult?.visibleContent).not.toContain('[Macro]');
    expect(finalResult?.visibleContent).toContain('Final after tools.');
  });

  it('silently retries recoverable provider errors before streaming visible output', async () => {
    const encoder = new TextEncoder();
    let requestCount = 0;
    const fetchMock = mock(async () => {
      requestCount += 1;
      if (requestCount === 1) {
        return {
          ok: false,
          status: 429,
          headers: new Headers({ 'retry-after-ms': '0' }),
          text: async (): Promise<string> =>
            JSON.stringify({ error: { message: 'Rate limited' } }),
          json: async () => ({}),
        };
      }
      if (requestCount === 2) {
        return {
          ok: true,
          body: new ReadableStream({ start(controller) { controller.error(new Error('Stream interrupted')); } }),
        };
      }

      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{"content":"Recovered."}}]}\n\n')
            );
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
        text: async (): Promise<string> => '',
        json: async () => ({}),
      };
    });
    const { streamChat } = await loadStreamingChat(fetchMock);
    const onError = mock(() => undefined);
    const onComplete = mock(() => undefined);
    const attemptUpdates: Array<NonNullable<StreamCompletionResult['generationAttempts']>> = [];
    const attemptProgress: Array<NonNullable<StreamCompletionResult['generationAttempts']>[number]> = [];

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'openrouter',
      providerType: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      modelId: 'openai/gpt-4.1',
      messages: [{ role: 'user', content: 'Say hi.' }],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete,
      onError,
      onGenerationAttemptsUpdate: (attempts: NonNullable<StreamCompletionResult['generationAttempts']>) => { attemptUpdates.push(attempts); },
      onGenerationAttemptProgress: (attempt: NonNullable<StreamCompletionResult['generationAttempts']>[number]) => { attemptProgress.push(attempt); },
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(onError).not.toHaveBeenCalled();
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({ visibleContent: 'Recovered.' })
    );
    const attempts = attemptUpdates.at(-1);
    expect(attempts).toHaveLength(3);
    expect(attempts?.[0]).toMatchObject({ status: 'abandoned', rawText: '', acceptedText: '', costUsd: null });
    expect(attempts?.[1]).toMatchObject({ status: 'abandoned', rawText: '', acceptedText: '', costUsd: null });
    expect(attempts?.[2]).toMatchObject({ status: 'completed', rawText: 'Recovered.', acceptedText: 'Recovered.', costUsd: null });
    expect(attempts?.[0]?.id).not.toBe(attempts?.[1]?.id);
    expect(attempts?.[1]?.id).not.toBe(attempts?.[2]?.id);
    expect(attemptProgress[0]).toMatchObject({ id: attempts?.[0]?.id, rawText: '' });
    expect(attemptProgress.some((attempt) => attempt.id === attempts?.[2]?.id && attempt.rawText === '')).toBe(true);
  });

  it('interrupts the turn immediately when the question tool is invoked', async () => {
    const encoder = new TextEncoder();
    const fetchMock = mock(async () => ({
      ok: true,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_question","type":"function","function":{"name":"question","arguments":"{\\"intro\\":\\"Need two clarifications.\\",\\"questions\\":[{\\"id\\":\\"scope\\",\\"prompt\\":\\"Which scope?\\",\\"choices\\":[\\"Minimal\\",\\"Balanced\\",\\"Large\\"]}]}"}}]}}]}\n\n'
            )
          );
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      }),
      text: async () => '',
      json: async () => ({}),
    }));
    const { streamChat } = await loadStreamingChat(fetchMock);
    const onToolCall = mock(async () => ({
      kind: 'interrupt' as const,
      result: 'Questionnaire queued for the user.',
      visibleContent: 'Need two clarifications.',
      hiddenContext:
        '<questionnaire_context>\n' +
        '{"intro":"Need two clarifications.","questions":[{"id":"scope","prompt":"Which scope?","choices":["Minimal","Balanced","Large"]}]}\n' +
        '</questionnaire_context>',
    }));
    const onComplete = mock(() => undefined);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'provider-1',
      providerType: 'openai',
      baseUrl: 'https://example.com',
      modelId: 'gpt-4.1',
      messages: [
        {
          role: 'user',
          content: 'Help me continue.',
        },
      ],
      allowedToolIds: ['question'],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete,
      onError: (error: Error) => {
        throw error;
      },
      onToolCall,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onToolCall).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        visibleContent: 'Need two clarifications.',
        hiddenContext: expect.stringContaining('<questionnaire_context>'),
      })
    );
  });

  it('retries once when question is required but the first turn answers in plain text', async () => {
    const encoder = new TextEncoder();
    let requestCount = 0;
    const fetchMock = mock(async (_url: string, init?: { body?: string }) => {
      requestCount += 1;

      if (requestCount === 1) {
        return {
          ok: true,
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  'data: {"choices":[{"delta":{"content":"Je peux t aider a choisir."}}]}\n\n'
                )
              );
              controller.enqueue(
                encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
              );
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            },
          }),
          text: async () => '',
          json: async () => ({}),
        };
      }

      const parsedBody = JSON.parse(init?.body ?? '{}') as {
        messages?: Array<{ role?: string; content?: string }>;
      };
      expect(parsedBody.messages?.some((message) =>
        message.role === 'system' &&
        String(message.content).includes('explicitly asked you to use the question tool')
      )).toBe(true);

      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_question","type":"function","function":{"name":"question","arguments":"{\\"intro\\":\\"Need one choice.\\",\\"questions\\":[{\\"id\\":\\"color\\",\\"prompt\\":\\"Which color?\\",\\"choices\\":[\\"Red\\",\\"Blue\\",\\"Green\\"]}]}"}}]}}]}\n\n'
              )
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
        text: async () => '',
        json: async () => ({}),
      };
    });
    const { streamChat } = await loadStreamingChat(fetchMock);
    const onToolCall = mock(async () => ({
      kind: 'interrupt' as const,
      result: 'Questionnaire queued for the user.',
      visibleContent: 'Need one choice.',
      hiddenContext:
        '<questionnaire_context>\n' +
        '{"intro":"Need one choice.","questions":[{"id":"color","prompt":"Which color?","choices":["Red","Blue","Green"]}]}\n' +
        '</questionnaire_context>',
    }));
    const onComplete = mock(() => undefined);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'provider-1',
      providerType: 'openai',
      baseUrl: 'https://example.com',
      modelId: 'gpt-4.1',
      messages: [
        {
          role: 'user',
          content: 'Utilise l outil question pour choisir ma couleur preferee.',
        },
      ],
      allowedToolIds: ['question'],
      guidedToolRetry: {
        requiredToolNames: ['question'],
        retrySystemPrompt:
          'The user explicitly asked you to use the question tool. Emit exactly one question tool call.',
        maxRetries: 1,
      },
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete,
      onError: (error: Error) => {
        throw error;
      },
      onToolCall,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onToolCall).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        visibleContent: 'Need one choice.',
      })
    );
  });

  it('passes native tools to Copilot and resolves question tool interruptions', async () => {
    const listeners = new Map<string, (event: { payload: Record<string, unknown> }) => void>();
    const listenMock = mock(async (eventName: string, handler: (event: { payload: Record<string, unknown> }) => void) => {
      listeners.set(eventName, handler);
      return () => {
        listeners.delete(eventName);
      };
    });
    const invokeMock = mock(async (command: string, payload?: unknown) => {
      if (command === 'ai_stream_chat') {
        const request = (payload as { request: { request_id: string } }).request;
        queueMicrotask(() => {
          listeners.get('ai:done')?.({
            payload: {
              request_id: request.request_id,
              output_text: '',
              tool_calls: [
                {
                  id: 'call_question',
                  type: 'function',
                  function: {
                    name: 'question',
                    arguments:
                      '{"intro":"Need one choice.","questions":[{"id":"color","prompt":"Which color?","choices":["Red","Blue","Green"]}]}',
                  },
                },
              ],
              provider_input_items: [
                {
                  type: 'function_call',
                  call_id: 'call_question',
                  name: 'question',
                  arguments:
                    '{"intro":"Need one choice.","questions":[{"id":"color","prompt":"Which color?","choices":["Red","Blue","Green"]}]}',
                },
              ],
              provider_turn_state: {
                provider: 'copilot',
                endpoint_flavor: 'chat',
                stored_item_refs: [],
                provider_items_digest: 'digest-1',
              },
            },
          });
        });
      }

      return undefined;
    });
    const { streamChat } = await loadStreamingChat(undefined, {
      invokeImpl: invokeMock,
      listenImpl: listenMock,
      forceTauriAvailable: true,
    });
    const onToolCall = mock(async () => ({
      kind: 'interrupt' as const,
      result: 'Questionnaire queued for the user.',
      visibleContent: 'Need one choice.',
      hiddenContext:
        '<questionnaire_context>\n' +
        '{"intro":"Need one choice.","questions":[{"id":"color","prompt":"Which color?","choices":["Red","Blue","Green"]}]}\n' +
        '</questionnaire_context>',
    }));
    const onComplete = mock(() => undefined);

    await streamChat({ providerAdmission: { kind: 'conversation' },
      conversationId: 'conv-1',
      providerId: 'copilot',
      providerType: 'copilot',
      baseUrl: 'copilot://cli',
      modelId: 'gpt-5',
      messages: [
        {
          role: 'user',
          content: 'Utilise l’outil question pour m’aider à choisir une couleur.',
        },
      ],
      allowedToolIds: ['question'],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete,
      onError: (error: Error) => {
        throw error;
      },
      onToolCall,
    });

    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual(['ai_stream_chat', 'ai_cancel_stream']);
    const invokePayload = (invokeMock.mock.calls[0]?.[1] ?? {}) as {
      request?: {
        tools?: Array<{ function?: { name?: string } }>;
      };
    };
    expect(invokePayload.request?.tools?.map((tool) => tool.function?.name)).toContain('question');
    expect(onToolCall).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        visibleContent: 'Need one choice.',
        hiddenContext: expect.stringContaining('<questionnaire_context>'),
        providerTurnState: expect.objectContaining({
          provider: 'copilot',
        }),
      })
    );
  });

  it('streams and persists Copilot readable thinking as a think block', async () => {
    const listeners = new Map<string, (event: { payload: Record<string, unknown> }) => void>();
    const listenMock = mock(async (eventName: string, handler: (event: { payload: Record<string, unknown> }) => void) => {
      listeners.set(eventName, handler);
      return () => {
        listeners.delete(eventName);
      };
    });
    const invokeMock = mock(async (command: string, payload?: unknown) => {
      if (command === 'ai_stream_chat') {
        const request = (payload as { request: { request_id: string } }).request;
        queueMicrotask(() => {
          for (const delta of ['<think>', 'Inspecting files.', '</think>\n', 'Done.']) {
            listeners.get('ai:stream')?.({
              payload: {
                request_id: request.request_id,
                delta,
              },
            });
          }
          listeners.get('ai:done')?.({
            payload: {
              request_id: request.request_id,
              output_text: 'Done.',
              reasoning_summary: 'Inspecting files.',
              tool_calls: [],
            },
          });
        });
      }

      return undefined;
    });
    const { streamChat } = await loadStreamingChat(undefined, {
      invokeImpl: invokeMock,
      listenImpl: listenMock,
      forceTauriAvailable: true,
    });
    const streamed: string[] = [];
    const onComplete = mock(() => undefined);

    await streamChat({ providerAdmission: { kind: 'conversation' },
      conversationId: 'conv-1',
      providerId: 'copilot',
      providerType: 'copilot',
      baseUrl: 'copilot://cli',
      modelId: 'gpt-5',
      messages: [{ role: 'user', content: 'Explain the change.' }],
      allowedToolIds: [],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: (token: string) => {
        streamed.push(token);
      },
      onComplete,
      onError: (error: Error) => {
        throw error;
      },
    });

    expect(streamed.join('')).toBe('<think>Inspecting files.</think>\nDone.');
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        visibleContent: '<think>Inspecting files.</think>\nDone.',
      })
    );
  });

  it('strips short and large exact overlaps from a continuation', async () => {
    const { __testables } = await loadStreamingChat();

    expect(__testables.stripContinuationOverlap('hello', 'hello world')).toBe(' world');
    const largeOverlap = 'a'.repeat(5_000);
    expect(
      __testables.stripContinuationOverlap(
        `existing prefix ${largeOverlap}`,
        `${largeOverlap}suffix`,
      ),
    ).toBe('suffix');
    expect(
      __testables.stripContinuationOverlap(
        'The previous paragraph ends with a',
        'and the next paragraph starts independently.',
      ),
    ).toBe('and the next paragraph starts independently.');
  });

  it('continues an incomplete Copilot response once without duplicating overlap or tools', async () => {
    const listeners = new Map<string, (event: { payload: Record<string, unknown> }) => void>();
    const requests: Array<Record<string, unknown>> = [];
    const listenMock = mock(async (eventName: string, handler: (event: { payload: Record<string, unknown> }) => void) => {
      listeners.set(eventName, handler);
      return () => {
        listeners.delete(eventName);
      };
    });
    const invokeMock = mock(async (command: string, payload?: unknown) => {
      if (command !== 'ai_stream_chat') return undefined;
      const request = (payload as { request: Record<string, unknown> }).request;
      requests.push(request);
      const requestId = request.request_id as string;
      const firstRequest = requests.length === 1;
      queueMicrotask(() => {
        const text = firstRequest
          ? 'Alpha repeated phrase'
          : 'repeated phrase and omega';
        listeners.get('ai:stream')?.({
          payload: { request_id: requestId, delta: text },
        });
        listeners.get('ai:done')?.({
          payload: {
            request_id: requestId,
            output_text: text,
            tool_calls: firstRequest
              ? [
                  {
                    id: 'call_truncated',
                    type: 'function',
                    function: {
                      name: 'read',
                      arguments: '{"path":"README.md"}',
                    },
                  },
                ]
              : [],
            completion_reason: firstRequest ? 'incomplete' : 'completed',
          },
        });
      });
      return undefined;
    });
    const { streamChat } = await loadStreamingChat(undefined, {
      invokeImpl: invokeMock,
      listenImpl: listenMock,
      forceTauriAvailable: true,
    });
    const streamed: string[] = [];
    const onComplete = mock((_result: unknown) => undefined);
    const onToolCall = mock(async () => 'must not run');

    await streamChat({ providerAdmission: { kind: 'conversation' },
      conversationId: 'conv-1',
      providerId: 'copilot',
      providerType: 'copilot',
      baseUrl: 'copilot://cli',
      modelId: 'gpt-test',
      messages: [{ role: 'user', content: 'Write a long answer.' }],
      allowedToolIds: ['read'],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: (token: string) => streamed.push(token),
      onComplete,
      onToolCall,
      onError: (error: Error) => {
        throw error;
      },
    });

    expect(requests).toHaveLength(2);
    expect(requests[0]?.tools).toBeArray();
    expect(requests[0]?.allowed_tool_ids).toEqual(['read']);
    expect(requests[1]?.tools).toEqual([]);
    expect(requests[1]?.allowed_tool_ids).toEqual([]);
    expect(JSON.stringify(requests[1]?.messages)).toContain('Continue exactly where it stopped');
    expect(JSON.stringify(requests[1]?.messages)).not.toContain('call_truncated');
    expect(streamed.join('')).toBe('Alpha repeated phrase and omega');
    expect(onToolCall).not.toHaveBeenCalled();
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        visibleContent: 'Alpha repeated phrase and omega',
        completionReason: 'incomplete_recovered',
      }),
    );
    const finalResult = onComplete.mock.calls[0]?.[0] as {
      providerInputItems?: unknown[];
    };
    expect(JSON.stringify(finalResult.providerInputItems)).toContain('"text":" and omega"');
    expect(JSON.stringify(finalResult.providerInputItems)).not.toContain(
      '"text":"repeated phrase and omega"',
    );
  });

  it('continues a generic length-limited response once and preserves the recovery cause', async () => {
    const encoder = new TextEncoder();
    const requestBodies: Array<Record<string, unknown>> = [];
    const fetchMock = mock(async (_url: string, init?: { body?: string }) => {
      requestBodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
      const firstRequest = requestBodies.length === 1;
      const text = firstRequest
        ? 'Alpha repeated phrase'
        : 'repeated phrase and omega';
      const finishReason = firstRequest ? 'length' : 'stop';
      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
              ),
            );
            if (firstRequest) {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_truncated', type: 'function', function: { name: 'read', arguments: '{"path":"README.md"}' } }] } }] })}\n\n`,
                ),
              );
            }
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finishReason }] })}\n\n`,
              ),
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
      };
    });
    const { streamChat } = await loadStreamingChat(fetchMock);
    const streamed: string[] = [];
    const attemptSnapshots: string[] = [];
    const onComplete = mock((_result: unknown) => undefined);
    const onToolCall = mock(async () => 'must not run');

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'openai-generic',
      providerType: 'openai',
      baseUrl: 'https://example.test',
      apiKey: 'test-key',
      modelId: 'gpt-test',
      messages: [{ role: 'user', content: 'Write a long answer.' }],
      allowedToolIds: ['read'],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: (token: string) => streamed.push(token),
      onGenerationAttemptsUpdate: () => { attemptSnapshots.push(streamed.join('')); },
      onComplete,
      onToolCall,
      onError: (error: Error) => {
        throw error;
      },
    });

    expect(requestBodies).toHaveLength(2);
    expect(requestBodies[0]?.tools).toBeDefined();
    expect(requestBodies[1]?.tools).toBeUndefined();
    expect(JSON.stringify(requestBodies[1]?.messages)).toContain('Continue exactly where it stopped');
    expect(JSON.stringify(requestBodies[1]?.messages)).not.toContain('call_truncated');
    expect(streamed.join('')).toBe('Alpha repeated phrase and omega');
    expect(attemptSnapshots).toEqual(['Alpha repeated phrase', 'Alpha repeated phrase and omega']);
    expect(onToolCall).not.toHaveBeenCalled();
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        visibleContent: 'Alpha repeated phrase and omega',
        completionReason: 'length_recovered',
      }),
    );
    const finalResult = onComplete.mock.calls[0]?.[0] as {
      providerInputItems?: unknown[];
    };
    expect(JSON.stringify(finalResult.providerInputItems)).toContain(
      '"content":" and omega"',
    );
    expect(JSON.stringify(finalResult.providerInputItems)).not.toContain(
      '"content":"repeated phrase and omega"',
    );
    const attempts = (onComplete.mock.calls[0]?.[0] as StreamCompletionResult).generationAttempts;
    expect(attempts).toEqual([
      expect.objectContaining({ status: 'partial', rawText: 'Alpha repeated phrase', acceptedText: 'Alpha repeated phrase', costUsd: null }),
      expect.objectContaining({ status: 'completed', rawText: 'repeated phrase and omega', acceptedText: ' and omega', costUsd: null }),
    ]);
    expect(new Set(attempts?.map((attempt) => attempt.id)).size).toBe(2);
  });

  it('stops after one generic incomplete recovery attempt', async () => {
    const encoder = new TextEncoder();
    let requestCount = 0;
    const fetchMock = mock(async () => {
      requestCount += 1;
      const text = requestCount === 1 ? 'Partial answer.' : 'Still partial.';
      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
              ),
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
      };
    });
    const { streamChat } = await loadStreamingChat(fetchMock);
    const onComplete = mock((_result: StreamCompletionResult) => undefined);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'openai-generic',
      providerType: 'openai',
      baseUrl: 'https://example.test',
      apiKey: 'test-key',
      modelId: 'gpt-test',
      messages: [{ role: 'user', content: 'Answer.' }],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete,
      onError: (error: Error) => {
        throw error;
      },
    });

    expect(requestCount).toBe(2);
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        visibleContent: 'Partial answer.Still partial.',
        completionReason: 'incomplete',
      }),
    );
  });

  it('preserves an unknown terminal reason without retrying it', async () => {
    const encoder = new TextEncoder();
    let requestCount = 0;
    const fetchMock = mock(async () => {
      requestCount += 1;
      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'data: {"choices":[{"delta":{"content":"Filtered partial."}}]}\n\n',
              ),
            );
            controller.enqueue(
              encoder.encode(
                'data: {"choices":[{"delta":{},"finish_reason":"content_filter"}]}\n\n',
              ),
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
      };
    });
    const { streamChat } = await loadStreamingChat(fetchMock);
    const onComplete = mock((_result: StreamCompletionResult) => undefined);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'openai-generic',
      providerType: 'openai',
      baseUrl: 'https://example.test',
      apiKey: 'test-key',
      modelId: 'gpt-test',
      messages: [{ role: 'user', content: 'Answer.' }],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete,
      onError: (error: Error) => {
        throw error;
      },
    });

    expect(requestCount).toBe(1);
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        visibleContent: 'Filtered partial.',
        completionReason: 'content_filter',
      }),
    );
  });

  it('relays Copilot bridge tool requests to frontend tool handlers', async () => {
    const listeners = new Map<string, (event: { payload: Record<string, unknown> }) => void>();
    const listenMock = mock(async (eventName: string, handler: (event: { payload: Record<string, unknown> }) => void) => {
      listeners.set(eventName, handler);
      return () => {
        listeners.delete(eventName);
      };
    });
    const invokeMock = mock(async (command: string, payload?: unknown) => {
      if (command === 'ai_stream_chat') {
        const request = (payload as { request: { request_id: string } }).request;
        queueMicrotask(() => {
          listeners.get('ai:tool-request')?.({
            payload: {
              request_id: request.request_id,
              tool_call_id: 'call_plan',
              tool_name: 'plan_get',
              args: {
                plan_id: 'plan-1',
              },
            },
          });
        });
      }

      if (command === 'ai_submit_tool_result') {
        const request = (payload as {
          request: {
            request_id: string;
            result: string;
            submission_id: string;
          };
        }).request;
        queueMicrotask(() => {
          listeners.get('ai:done')?.({
            payload: {
              request_id: request.request_id,
              output_text: 'Plan loaded.',
              tool_calls: [],
              accepted_submission_ids: [request.submission_id],
              hidden_context: `<tool_context tool_call_id="call_plan" tool="plan_get">\n${request.result}\n</tool_context>`,
            },
          });
        });
      }

      return undefined;
    });
    const { streamChat } = await loadStreamingChat(undefined, {
      invokeImpl: invokeMock,
      listenImpl: listenMock,
      forceTauriAvailable: true,
    });
    const onToolCall = mock(async (toolName: string, args: Record<string, unknown>) => ({
      kind: 'result' as const,
      result: `${toolName}:${args.plan_id}`,
      isError: true,
      errorKind: 'execution' as const,
    }));
    const onComplete = mock((_result: unknown) => undefined);

    await streamChat({ providerAdmission: { kind: 'conversation' },
      conversationId: 'conv-1',
      providerId: 'copilot',
      providerType: 'copilot',
      baseUrl: 'copilot://cli',
      modelId: 'gpt-5',
      messages: [{ role: 'user', content: 'Charge le plan.' }],
      allowedToolIds: ['plan_get'],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete,
      onError: (error: Error) => {
        throw error;
      },
      onToolCall,
    });

    expect(onToolCall).toHaveBeenCalledWith(
      'plan_get',
      { plan_id: 'plan-1' },
      'call_plan',
    );

    const submitCall = invokeMock.mock.calls.find((call) => call[0] === 'ai_submit_tool_result');
    expect(submitCall?.[1]).toEqual({
      request: {
        request_id: expect.any(String),
        tool_call_id: 'call_plan',
        submission_id: expect.any(String),
        result: 'plan_get:plan-1',
        hidden_context: null,
        visible_content: null,
        interrupt: false,
        is_error: true,
        error_kind: 'execution',
      },
    });
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        visibleContent: 'Plan loaded.',
        hiddenContext: expect.stringContaining('plan_get:plan-1'),
      })
    );
  });

  it('relays Copilot send timeout to the desktop backend', async () => {
    const listeners = new Map<string, (event: { payload: Record<string, unknown> }) => void>();
    const listenMock = mock(async (eventName: string, handler: (event: { payload: Record<string, unknown> }) => void) => {
      listeners.set(eventName, handler);
      return () => {
        listeners.delete(eventName);
      };
    });
    const invokeMock = mock(async (command: string, payload?: unknown) => {
      if (command === 'ai_stream_chat') {
        const request = (payload as { request: { request_id: string } }).request;
        queueMicrotask(() => {
          listeners.get('ai:done')?.({
            payload: {
              request_id: request.request_id,
              output_text: 'Done.',
              tool_calls: [],
            },
          });
        });
      }
      return undefined;
    });
    const { streamChat } = await loadStreamingChat(undefined, {
      invokeImpl: invokeMock,
      listenImpl: listenMock,
      forceTauriAvailable: true,
    });

    await streamChat({ providerAdmission: { kind: 'conversation' },
      conversationId: 'conv-1',
      providerId: 'copilot',
      providerType: 'copilot',
      baseUrl: 'copilot://cli',
      modelId: 'gpt-5',
      messages: [{ role: 'user', content: 'Hello' }],
      allowedToolIds: [],
      copilotSendTimeoutMs: 2_400_000,
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete: () => undefined,
      onError: (error: Error) => {
        throw error;
      },
    });

    const streamCall = invokeMock.mock.calls.find((call) => call[0] === 'ai_stream_chat');
    expect((streamCall?.[1] as { request?: Record<string, unknown> }).request)
      .toMatchObject({
        provider_id: 'copilot',
        copilot_send_timeout_ms: 2_400_000,
      });
  });

  it.each(['copilot', 'chatgpt'])('sends workspace schemas through native %s with provider-specific overrides', async (providerType) => {
    const listeners = new Map<string, (event: { payload: Record<string, unknown> }) => void>();
    const listenMock = mock(async (eventName: string, handler: (event: { payload: Record<string, unknown> }) => void) => {
      listeners.set(eventName, handler);
      return () => {
        listeners.delete(eventName);
      };
    });
    const invokeMock = mock(async (command: string, payload?: unknown) => {
      if (command === 'ai_stream_chat') {
        const request = (payload as { request: { request_id: string } }).request;
        queueMicrotask(() => {
          listeners.get('ai:done')?.({
            payload: {
              request_id: request.request_id,
              output_text: 'Done.',
              tool_calls: [],
            },
          });
        });
      }

      return undefined;
    });
    const { streamChat } = await loadStreamingChat(undefined, {
      invokeImpl: invokeMock,
      listenImpl: listenMock,
      forceTauriAvailable: true,
    });

    await streamChat({ providerAdmission: { kind: 'conversation' },
      conversationId: 'conv-1',
      providerId: providerType,
      providerType,
      baseUrl: 'copilot://cli',
      modelId: 'gpt-5',
      messages: [{ role: 'user', content: 'Search and inspect git status.' }],
      allowedToolIds: ['grep', 'web_fetch', 'git_status', 'apply_patch', 'ast_grep'],
      enableWebSearch: false,
      enableWebFetch: true,
      onToken: () => undefined,
      onComplete: () => undefined,
      onError: (error: Error) => {
        throw error;
      },
    });

    const invokePayload = (invokeMock.mock.calls[0]?.[1] ?? {}) as {
      request?: {
        tools?: Array<{
          overridesBuiltInTool?: true;
          function?: { name?: string; parameters?: { required?: string[] } };
        }>;
      };
    };
    const tools = invokePayload.request?.tools ?? [];
    const grepTool = tools.find((tool) => tool.function?.name === 'grep');
    const webFetchTool = tools.find((tool) => tool.function?.name === 'web_fetch');
    const gitStatusTool = tools.find((tool) => tool.function?.name === 'git_status');

    expect(grepTool?.overridesBuiltInTool).toBe(providerType === 'copilot' ? true : undefined);
    expect(webFetchTool?.overridesBuiltInTool).toBe(providerType === 'copilot' ? true : undefined);
    expect(gitStatusTool?.overridesBuiltInTool).toBeUndefined();
    const patch = tools.find(tool => tool.function?.name === 'apply_patch');
    const ast = tools.find(tool => tool.function?.name === 'ast_grep');
    expect(patch?.function?.parameters?.required).toEqual(['patch_text']);
    expect(ast?.function?.parameters?.required).toEqual(['pattern']);
    expect(patch?.overridesBuiltInTool).toBe(providerType === 'copilot' ? true : undefined);
    expect(ast?.overridesBuiltInTool).toBeUndefined();
    expect(tools.map(tool => tool.function?.name)).not.toContain('write');
    expect(tools.map(tool => tool.function?.name)).not.toContain('edit');
  });

  it('does not leak Copilot override metadata into OpenAI-compatible payloads', async () => {
    const encoder = new TextEncoder();
    const requestBodies: Array<{
      tools?: Array<{
        overridesBuiltInTool?: true;
        function?: { name?: string };
      }>;
    }> = [];
    const fetchMock = mock(async (_url: string, init?: { body?: string }) => {
      requestBodies.push(JSON.parse(init?.body ?? '{}'));
      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{"content":"Done."}}]}\n\n')
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
        text: async () => '',
        json: async () => ({}),
      };
    });
    const { streamChat } = await loadStreamingChat(fetchMock);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'provider-1',
      providerType: 'openai',
      baseUrl: 'https://example.com',
      modelId: 'gpt-4.1',
      messages: [{ role: 'user', content: 'Search workspace.' }],
      allowedToolIds: ['grep'],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onComplete: () => undefined,
      onError: (error: Error) => {
        throw error;
      },
    });

    const grepTool = requestBodies[0]?.tools?.find((tool) => tool.function?.name === 'grep');

    expect(grepTool).toBeDefined();
    expect(grepTool?.overridesBuiltInTool).toBeUndefined();
  });

  it('streams and persists Copilot tool traces from native events', async () => {
    const listeners = new Map<string, (event: { payload: Record<string, unknown> }) => void>();
    const listenMock = mock(async (eventName: string, handler: (event: { payload: Record<string, unknown> }) => void) => {
      listeners.set(eventName, handler);
      return () => {
        listeners.delete(eventName);
      };
    });
    const invokeMock = mock(async (command: string, payload?: unknown) => {
      if (command === 'ai_stream_chat') {
        const request = (payload as { request: { request_id: string } }).request;
        queueMicrotask(() => {
          listeners.get('ai:stream')?.({
            payload: {
              request_id: request.request_id,
              delta: 'Inspecting files.',
            },
          });
          listeners.get('ai:tool-trace')?.({
            payload: {
              request_id: request.request_id,
              tool_trace: {
                tool_call_id: 'call_read',
                tool_name: 'read',
                detail: 'README.md',
                status: 'running',
              },
            },
          });
          listeners.get('ai:tool-trace')?.({
            payload: {
              request_id: request.request_id,
              tool_trace: {
                tool_call_id: 'call_read',
                tool_name: 'read',
                detail: 'README.md',
                status: 'done',
              },
            },
          });
          listeners.get('ai:done')?.({
            payload: {
              request_id: request.request_id,
              output_text: 'Inspecting files. Done.',
              tool_calls: [],
              tool_traces: [
                {
                  tool_call_id: 'call_read',
                  tool_name: 'read',
                  detail: 'README.md',
                  status: 'done',
                },
                {
                  tool_call_id: 'call_glob',
                  tool_name: 'glob',
                  detail: 'src/**/*.ts',
                  status: 'done',
                },
              ],
              hidden_context:
                '<tool_context tool_call_id="call_read" tool="read" detail="README.md">\nFILE: README.md\n</tool_context>',
            },
          });
        });
      }

      return undefined;
    });
    const { streamChat } = await loadStreamingChat(undefined, {
      invokeImpl: invokeMock,
      listenImpl: listenMock,
      forceTauriAvailable: true,
    });
    const onToolTracesUpdate = mock((_toolTraces: unknown) => undefined);
    const onComplete = mock((_result: unknown) => undefined);

    await streamChat({ providerAdmission: { kind: 'conversation' },
      conversationId: 'conv-1',
      providerId: 'copilot',
      providerType: 'copilot',
      baseUrl: 'copilot://cli',
      modelId: 'gpt-5',
      messages: [{ role: 'user', content: 'Analyse le projet.' }],
      allowedToolIds: ['read', 'glob'],
      enableWebSearch: false,
      enableWebFetch: false,
      onToken: () => undefined,
      onToolTracesUpdate,
      onComplete,
      onError: (error: Error) => {
        throw error;
      },
    });

    const traceUpdateCalls = onToolTracesUpdate.mock.calls as Array<
      [Array<{ tool_call_id: string; status: string }>]
    >;
    const traceUpdates = traceUpdateCalls.map(([toolTraces]) => toolTraces);
    expect(traceUpdates[0]).toEqual([
      expect.objectContaining({ tool_call_id: 'call_read', status: 'running' }),
    ]);
    expect(traceUpdates.some((toolTraces) =>
      toolTraces.some((trace) => trace.tool_call_id === 'call_read' && trace.status === 'done')
    )).toBe(true);

    const completionCalls = onComplete.mock.calls as Array<
      [
        {
          visibleContent: string;
          hiddenContext?: string;
          toolTraces?: Array<{
            tool_call_id: string;
            tool_name: string;
            detail?: string;
            status: string;
            visible_offset?: number;
          }>;
        },
      ]
    >;
    const completion = completionCalls[0]?.[0];
    expect(completion).toBeDefined();
    const completedResult = completion as {
      visibleContent: string;
      hiddenContext?: string;
      toolTraces?: Array<{
        tool_call_id: string;
        tool_name: string;
        detail?: string;
        status: string;
        visible_offset?: number;
      }>;
    };
    expect(completedResult.visibleContent).toBe('Inspecting files. Done.');
    expect(completedResult.hiddenContext).toContain('FILE: README.md');
    expect(completedResult.toolTraces).toEqual([
      expect.objectContaining({
        tool_call_id: 'call_read',
        tool_name: 'read',
        status: 'done',
        visible_offset: expect.any(Number),
      }),
      expect.objectContaining({
        tool_call_id: 'call_glob',
        tool_name: 'glob',
        detail: 'src/**/*.ts',
        status: 'done',
      }),
    ]);
  });

  it('tracks active streaming sessions independently and cancels only the targeted one', async () => {
    const fetchMock = mock(async () => ({
      ok: true,
      body: new ReadableStream({
        start() {
          // Keep the stream open until the runtime cancels it.
        },
      }),
      text: async () => '',
      json: async () => ({}),
    }));
    const { __testables, cancelStream, streamChat } = await loadStreamingChat(fetchMock);

    void streamChat({ providerAdmission: { kind: 'utility' },
      sessionId: 'session-a',
      providerId: 'provider-1',
      providerType: 'openai',
      baseUrl: 'https://example.com',
      modelId: 'gpt-4.1',
      messages: [{ role: 'user', content: 'A' }],
      onToken: () => undefined,
      onComplete: () => undefined,
      onError: (error: Error) => {
        throw error;
      },
    });
    void streamChat({ providerAdmission: { kind: 'utility' },
      sessionId: 'session-b',
      providerId: 'provider-1',
      providerType: 'openai',
      baseUrl: 'https://example.com',
      modelId: 'gpt-4.1',
      messages: [{ role: 'user', content: 'B' }],
      onToken: () => undefined,
      onComplete: () => undefined,
      onError: (error: Error) => {
        throw error;
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(__testables.getActiveStreamingSessionIds().sort()).toEqual([
      'session-a',
      'session-b',
    ]);

    cancelStream('session-a');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(__testables.getActiveStreamingSessionIds()).toEqual(['session-b']);

    cancelStream();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(__testables.getActiveStreamingSessionIds()).toEqual([]);
  });

  it('sends Anthropic compatibility headers with streamed chat requests', async () => {
    const encoder = new TextEncoder();
    const fetchMock = mock(
      async (_url: string, init?: { headers?: Record<string, string> }): Promise<unknown> => {
        expect(init?.headers).toMatchObject({
          Authorization: 'Bearer anthropic-key',
          'x-api-key': 'anthropic-key',
          'anthropic-version': '2023-06-01',
        });
        return {
          ok: true,
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"content":"Bonjour"}}]}\n\n')
              );
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            },
          }),
          text: async () => '',
          json: async () => ({}),
        };
      }
    );
    const { streamChat } = await loadStreamingChat(fetchMock);

    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'anthropic',
      providerType: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'anthropic-key',
      modelId: 'claude-sonnet',
      messages: [{ role: 'user', content: 'Bonjour' }],
      onToken: () => undefined,
      onComplete: () => undefined,
      onError: (error: Error) => {
        throw error;
      },
    });
  });

});


describe('streamingChat shared tool batch cancellation', () => {
  for (const transport of ['native', 'http'] as const) {
    for (const toolName of ['web_search', 'web_fetch'] as const) {
      it(`cancels ${toolName} fallback on ${transport} without publishing late output or another turn`, async () => {
        const controller = new AbortController();
        const callbacks = new Map<string, (event: { payload: Record<string, unknown> }) => void>();
        const toolCall = { id: 'web-call', type: 'function', function: { name: toolName, arguments: JSON.stringify(toolName === 'web_search' ? { query: 'query' } : { url: 'https://example.invalid' }) } };
        let providerCalls = 0;
        let seenSignal: AbortSignal | undefined;
        const invokeImpl = mock(async (command: string, payload?: { request?: { request_id: string } }) => {
          if (command === 'ai_stream_chat') {
            providerCalls += 1;
            queueMicrotask(() => callbacks.get('ai:done')?.({ payload: { request_id: payload?.request?.request_id, output_text: '', tool_calls: [toolCall], completion_reason: 'completed' } }));
          }
        });
        const fetchImpl = mock(async () => {
          providerCalls += 1;
          return new Response(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, ...toolCall }] }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
        });
        const { streamChat } = await loadStreamingChat(fetchImpl, {
          invokeImpl,
          forceTauriAvailable: transport === 'native',
          listenImpl: mock(async (name: string, callback: (event: { payload: Record<string, unknown> }) => void) => {
            callbacks.set(name, callback);
            return () => { callbacks.delete(name); };
          }),
          webSearchImpl: async (_query, options) => {
            seenSignal = options?.signal;
            controller.abort();
            await Promise.resolve();
            return [{ title: 'late-result', url: 'https://example.invalid', snippet: 'late-result' }];
          },
          webFetchImpl: async (_url, signal) => {
            seenSignal = signal;
            controller.abort();
            await Promise.resolve();
            return { title: 'late-result', url: 'https://example.invalid', content: 'late-result', snippet: 'late-result' };
          },
        });
        const completed: StreamCompletionResult[] = [];
        const onResult = mock(() => undefined);
        const onError = mock(() => undefined);
        await streamChat({ providerAdmission: { kind: 'utility' },
          providerId: 'fixture', providerType: transport === 'native' ? 'chatgpt' : 'openai',
          baseUrl: 'https://example.invalid', apiKey: 'fixture-key', modelId: 'fixture',
          messages: [{ role: 'user', content: 'Inspect the page' }], allowedToolIds: [toolName],
          webSearchOptions: { configured: true }, signal: controller.signal,
          onToken: () => undefined, onComplete: (result: StreamCompletionResult) => completed.push(result), onError, onToolResult: onResult,
        });
        expect(seenSignal?.aborted).toBe(true);
        expect(providerCalls).toBe(1);
        expect(onResult).not.toHaveBeenCalled();
        expect(onError).not.toHaveBeenCalled();
        expect(completed).toHaveLength(1);
        expect(completed[0]?.hiddenContext ?? '').not.toContain('late-result');
      });
    }
  }
});

describe('streamingChat transport lifetime', () => {
  it('keeps the newer HTTP reader cancellable after an older same-session stream finishes', async () => {
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
    const cancelled: number[] = [];
    let bothStarted!: () => void;
    const started = new Promise<void>((resolve) => { bothStarted = resolve; });
    const fetchImpl = mock(async () => {
      const index = streams.length;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          streams.push(controller);
          if (streams.length === 2) bothStarted();
        },
        cancel() { cancelled.push(index); },
      }));
    });
    const { streamChat, cancelStream } = await loadStreamingChat(fetchImpl);
    const completed: StreamCompletionResult[] = [];
    const errors: Error[] = [];
    const options = {
      providerAdmission: { kind: 'utility' as const },
      sessionId: 'overlapping-http', providerId: 'custom', providerType: 'custom',
      modelId: 'model', baseUrl: 'https://example.invalid', messages: [],
      onToken: () => undefined,
      onComplete: (result: StreamCompletionResult) => completed.push(result),
      onError: (error: Error) => errors.push(error),
    };
    const first = streamChat(options);
    const second = streamChat(options);
    await started;
    streams[0].enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"first"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
    await first;
    cancelStream('overlapping-http');
    await second;
    expect(cancelled).toContain(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(completed).toHaveLength(2);
    expect(errors).toEqual([]);
  });

  it('drains an outstanding native tool after provider completion and discards its late result', async () => {
    const listeners = new Map<string, (event: { payload: Record<string, unknown> }) => void>();
    let requestId = '';
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    let resolveTool!: (value: string) => void;
    const tool = new Promise<string>((resolve) => { resolveTool = resolve; });
    const submit = mock(async () => undefined);
    const { streamChat } = await loadStreamingChat(undefined, {
      forceTauriAvailable: true,
      listenImpl: mock(async (name: string, callback: (event: { payload: Record<string, unknown> }) => void) => {
        listeners.set(name, callback);
        return () => listeners.delete(name);
      }),
      invokeImpl: mock(async (command: string, params: { request?: { request_id?: string } }) => {
        if (command === 'ai_stream_chat') {
          requestId = params.request!.request_id!;
          started();
        }
        if (command === 'ai_submit_tool_result') await submit();
      }),
    });
    const results: string[] = [];
    const traces: unknown[] = [];
    const run = streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'copilot', providerType: 'copilot', modelId: 'model', messages: [],
      allowedToolIds: ['read'], onToolCall: () => tool,
      onToolResult: (_name: string, result: string) => results.push(result),
      onToolTracesUpdate: (value: unknown) => traces.push(value),
      onToken: () => undefined, onComplete: () => undefined,
      onError: (error: Error) => { throw error; },
    });
    await ready;
    listeners.get('ai:tool-request')!({ payload: { request_id: requestId, tool_call_id: 'late-call', tool_name: 'read', args: { path: 'README.md' } } });
    listeners.get('ai:done')!({ payload: { request_id: requestId, output_text: 'done', tool_calls: [] } });
    let ended = false;
    void run.then(() => { ended = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(ended).toBe(false);
    const finishedTraceCount = traces.length;
    resolveTool('late-result');
    await run;
    await tool;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(submit).not.toHaveBeenCalled();
    expect(results).toEqual([]);
    expect(traces).toHaveLength(finishedTraceCount);
  });

  it('keeps a native tool outcome unknown when both result submissions fail', async () => {
    const listeners = new Map<string, (event: { payload: Record<string, unknown> }) => void>();
    let requestId = '';
    let started!: () => void;
    let submittedTwice!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const attemptsDone = new Promise<void>((resolve) => { submittedTwice = resolve; });
    let submissions = 0;
    const { streamChat } = await loadStreamingChat(undefined, {
      forceTauriAvailable: true,
      listenImpl: mock(async (name: string, callback: (event: { payload: Record<string, unknown> }) => void) => {
        listeners.set(name, callback);
        return () => listeners.delete(name);
      }),
      invokeImpl: mock(async (command: string, params: { request?: { request_id?: string } }) => {
        if (command === 'ai_stream_chat') {
          requestId = params.request!.request_id!;
          started();
        }
        if (command === 'ai_submit_tool_result') {
          submissions += 1;
          if (submissions === 2) submittedTwice();
          throw new Error('submit unavailable');
        }
      }),
    });
    const traces: Array<Array<{ status: string; recovery_state?: string }>> = [];
    const completed = mock((_result: StreamCompletionResult) => undefined);
    const run = streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'copilot', providerType: 'copilot', modelId: 'model', messages: [],
      allowedToolIds: ['read'], onToolCall: () => 'file contents',
      onToolTracesUpdate: (value: ToolTrace[]) => traces.push(value),
      onToken: () => undefined, onComplete: completed,
      onError: (error: Error) => { throw error; },
    });
    await ready;
    listeners.get('ai:tool-request')!({ payload: { request_id: requestId, tool_call_id: 'unsubmitted', tool_name: 'read', args: { path: 'README.md' } } });
    await attemptsDone;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    listeners.get('ai:done')!({ payload: { request_id: requestId, output_text: 'done', tool_calls: [] } });
    await run;

    expect(submissions).toBe(2);
    expect(traces.at(-1)?.[0]).toMatchObject({ status: 'running', recovery_state: 'unknown' });
    expect(completed.mock.calls[0]?.[0].toolTraces?.[0]).toMatchObject({ status: 'running', recovery_state: 'unknown' });
    expect(JSON.stringify(completed.mock.calls[0]?.[0].providerInputItems)).not.toContain('unsubmitted');
  });

  for (const bridgeAcceptsFirst of [false, true]) it(`uses the bridge-accepted native submission after an IPC failure (${bridgeAcceptsFirst})`, async () => {
    const listeners = new Map<string, (event: { payload: Record<string, unknown> }) => void>();
    let requestId = '';
    let started!: () => void;
    let errorSubmitted!: () => void;
    let releaseFallback!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const fallbackDone = new Promise<void>((resolve) => { errorSubmitted = resolve; });
    const fallbackGate = new Promise<void>((resolve) => { releaseFallback = resolve; });
    const submissions: Array<{ result: string; submission_id?: string; hidden_context?: string; is_error?: boolean }> = [];
    const { streamChat } = await loadStreamingChat(undefined, {
      forceTauriAvailable: true,
      listenImpl: mock(async (name: string, callback: (event: { payload: Record<string, unknown> }) => void) => {
        listeners.set(name, callback);
        return () => listeners.delete(name);
      }),
      invokeImpl: mock(async (command: string, params: { request?: { request_id?: string; result?: string; hidden_context?: string; is_error?: boolean } }) => {
        if (command === 'ai_stream_chat') {
          requestId = params.request!.request_id!;
          started();
        }
        if (command === 'ai_submit_tool_result') {
          submissions.push(params.request as typeof submissions[number]);
          if (submissions.length === 1) throw new Error('result submission failed');
          listeners.get('ai:done')!({ payload: {
            request_id: requestId, output_text: 'done', tool_calls: [],
            accepted_submission_ids: [submissions[bridgeAcceptsFirst ? 0 : 1].submission_id],
            ...(bridgeAcceptsFirst ? { hidden_context: '<questionnaire_context>rejected result</questionnaire_context>' } : {}),
          } });
          errorSubmitted();
          await fallbackGate;
        }
      }),
    });
    const live: LiveStreamContextSnapshot[] = [];
    const completed = mock((_result: StreamCompletionResult) => undefined);
    const run = streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'copilot', providerType: 'copilot', modelId: 'model', messages: [],
      allowedToolIds: ['question'],
      onToolCall: () => ({
        kind: 'interrupt' as const,
        result: 'Question queued',
        visibleContent: 'Choose',
        hiddenContext: '<questionnaire_context>rejected result</questionnaire_context>',
      }),
      onLiveContextUpdate: (snapshot: LiveStreamContextSnapshot) => live.push(snapshot),
      onToken: () => undefined, onComplete: completed,
      onError: (error: Error) => { throw error; },
    });
    await ready;
    listeners.get('ai:tool-request')!({ payload: {
      request_id: requestId, tool_call_id: 'rejected-question', tool_name: 'question',
      args: { intro: 'Choose', questions: [{ id: 'choice', prompt: 'Pick one', choices: ['A', 'B'] }] },
    } });
    await fallbackDone;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(completed).not.toHaveBeenCalled();
    releaseFallback();
    await run;

    expect(submissions).toHaveLength(2);
    expect(submissions[0]).toMatchObject({ hidden_context: '<questionnaire_context>rejected result</questionnaire_context>' });
    expect(submissions[1]).toMatchObject({ is_error: true });
    expect(submissions[1]?.hidden_context).toBeNull();
    const result = completed.mock.calls[0]?.[0];
    if (bridgeAcceptsFirst) {
      expect(live.some((snapshot) => snapshot.hiddenContext?.includes('Question queued'))).toBe(true);
      expect(result?.hiddenContext).toContain('rejected result');
      expect(JSON.stringify(result?.providerInputItems)).toContain('Question queued');
      expect(JSON.stringify(result?.providerInputItems)).not.toContain('result submission failed');
    } else {
      expect(live.at(-1)?.hiddenContext ?? '').not.toContain('Question queued');
      expect(result?.hiddenContext ?? '').not.toContain('rejected result');
      expect(JSON.stringify(result?.providerInputItems)).not.toContain('Question queued');
      expect(result?.providerInputItems).toContainEqual(expect.objectContaining({
        type: 'function_call_output', call_id: 'rejected-question', output: submissions[1].result,
      }));
      expect(JSON.parse(submissions[1].result)).toMatchObject({
        outcome: 'unknown', invocation: { callId: 'rejected-question' },
        instruction: expect.stringContaining('Inspect'),
      });
    }
    expect(result?.toolTraces?.[0]).toMatchObject({
      status: 'done', recovery_state: bridgeAcceptsFirst ? 'completed' : 'unknown',
    });
  });

  for (const acceptedByBridge of [true, false]) it(`keeps only bridge-accepted native interrupt context when completion races submission (${acceptedByBridge})`, async () => {
    const listeners = new Map<string, (event: { payload: Record<string, unknown> }) => void>();
    let releaseSubmission!: () => void;
    let completionEmitted!: () => void;
    const submissionGate = new Promise<void>((resolve) => { releaseSubmission = resolve; });
    const completionReady = new Promise<void>((resolve) => { completionEmitted = resolve; });
    const { streamChat } = await loadStreamingChat(undefined, {
      forceTauriAvailable: true,
      listenImpl: mock(async (name: string, callback: (event: { payload: Record<string, unknown> }) => void) => {
        listeners.set(name, callback);
        return () => listeners.delete(name);
      }),
      invokeImpl: mock(async (command: string, params: { request?: { request_id?: string; submission_id?: string } }) => {
        if (command === 'ai_cancel_stream') return;
        const requestId = params.request!.request_id!;
        if (command === 'ai_stream_chat') {
          queueMicrotask(() => listeners.get('ai:tool-request')!({ payload: {
            request_id: requestId, tool_call_id: 'accepted-question', tool_name: 'question',
            args: { intro: 'Choose', questions: [{ id: 'choice', prompt: 'Pick one', choices: ['A', 'B'] }] },
          } }));
        }
        if (command === 'ai_submit_tool_result') {
          listeners.get('ai:done')!({ payload: {
            request_id: requestId, output_text: 'Choose', tool_calls: [],
            accepted_submission_ids: acceptedByBridge ? [params.request!.submission_id] : [],
            ...(acceptedByBridge ? { hidden_context: '<questionnaire_context>accepted result</questionnaire_context>' } : {}),
          } });
          completionEmitted();
          await submissionGate;
        }
      }),
    });
    const completed = mock((_result: StreamCompletionResult) => undefined);
    const run = streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'copilot', providerType: 'copilot', modelId: 'model', messages: [],
      allowedToolIds: ['question'],
      onToolCall: () => ({
        kind: 'interrupt' as const,
        result: 'Question queued',
        visibleContent: 'Choose',
        hiddenContext: '<questionnaire_context>accepted result</questionnaire_context>',
      }),
      onToken: () => undefined, onComplete: completed,
      onError: (error: Error) => { throw error; },
    });
    await completionReady;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(completed).not.toHaveBeenCalled();
    releaseSubmission();
    await run;
    if (acceptedByBridge) expect(completed.mock.calls[0]?.[0].hiddenContext).toContain('accepted result');
    else {
      expect(completed.mock.calls[0]?.[0].hiddenContext ?? '').not.toContain('accepted result');
      expect(JSON.stringify(completed.mock.calls[0]?.[0].providerInputItems)).not.toContain('Question queued');
      expect(completed.mock.calls[0]?.[0].toolTraces?.[0]).toMatchObject({ status: 'running', recovery_state: 'unknown' });
    }
  });

  it('keeps ownership until an unconfirmed native submission settles', async () => {
    const listeners = new Map<string, (event: { payload: Record<string, unknown> }) => void>();
    let requestId = '';
    let started!: () => void;
    let submitting!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const submissionReady = new Promise<void>((resolve) => { submitting = resolve; });
    let releaseSubmission!: () => void;
    const submission = new Promise<void>(resolve => { releaseSubmission = resolve; });
    const { streamChat } = await loadStreamingChat(undefined, {
      forceTauriAvailable: true,
      listenImpl: mock(async (name: string, callback: (event: { payload: Record<string, unknown> }) => void) => {
        listeners.set(name, callback);
        return () => listeners.delete(name);
      }),
      invokeImpl: mock(async (command: string, params: { request?: { request_id?: string } }) => {
        if (command === 'ai_stream_chat') {
          requestId = params.request!.request_id!;
          started();
        }
        if (command === 'ai_submit_tool_result') {
          submitting();
          await submission;
        }
      }),
    });
    const live: LiveStreamContextSnapshot[] = [];
    const completed = mock((_result: StreamCompletionResult) => undefined);
    const run = streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'copilot', providerType: 'copilot', modelId: 'model', messages: [],
      allowedToolIds: ['question'],
      onToolCall: () => ({
        kind: 'interrupt' as const, result: 'Question queued', visibleContent: 'Choose',
        hiddenContext: '<questionnaire_context>unconfirmed</questionnaire_context>',
      }),
      onLiveContextUpdate: (snapshot: LiveStreamContextSnapshot) => live.push(snapshot),
      onToken: () => undefined, onComplete: completed,
      onError: (error: Error) => { throw error; },
    });
    await ready;
    listeners.get('ai:tool-request')!({ payload: {
      request_id: requestId, tool_call_id: 'unconfirmed-question', tool_name: 'question',
      args: { intro: 'Choose', questions: [{ id: 'choice', prompt: 'Pick one', choices: ['A', 'B'] }] },
    } });
    await submissionReady;
    listeners.get('ai:done')!({ payload: {
      request_id: requestId, output_text: 'done', tool_calls: [], accepted_submission_ids: [],
    } });
    let ended = false;
    void run.then(() => { ended = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(ended).toBe(false);
    releaseSubmission();
    await run;

    const result = completed.mock.calls[0]?.[0];
    expect(result?.hiddenContext ?? '').not.toContain('unconfirmed');
    expect(JSON.stringify(result?.providerInputItems)).not.toContain('Question queued');
    expect(result?.toolTraces?.[0]).toMatchObject({ status: 'running', recovery_state: 'unknown' });
    expect(live.at(-1)?.hiddenContext ?? '').not.toContain('Question queued');
  }, 12_000);

  it('publishes parallel native read results in order and waits for the final submission receipt', async () => {
    const listeners = new Map<string, (event: { payload: Record<string, unknown> }) => void>();
    const submissions: Array<{ tool_call_id: string; submission_id: string }> = [];
    const release = new Map<string, () => void>();
    let requestId = '';
    let started!: () => void;
    let firstSubmitting!: () => void;
    let bothSubmitting!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const firstSubmissionReady = new Promise<void>((resolve) => { firstSubmitting = resolve; });
    const submissionsReady = new Promise<void>((resolve) => { bothSubmitting = resolve; });
    const { streamChat } = await loadStreamingChat(undefined, {
      forceTauriAvailable: true,
      listenImpl: mock(async (name: string, callback: (event: { payload: Record<string, unknown> }) => void) => {
        listeners.set(name, callback);
        return () => listeners.delete(name);
      }),
      invokeImpl: mock(async (command: string, params: { request?: { request_id?: string; tool_call_id?: string; submission_id?: string } }) => {
        if (command === 'ai_stream_chat') {
          requestId = params.request!.request_id!;
          started();
        }
        if (command === 'ai_submit_tool_result') {
          const submission = params.request as typeof submissions[number];
          submissions.push(submission);
          const gate = new Promise<void>((resolve) => { release.set(submission.tool_call_id, resolve); });
          if (submissions.length === 1) firstSubmitting();
          if (submissions.length === 2) bothSubmitting();
          await gate;
        }
      }),
    });
    const completed = mock((_result: StreamCompletionResult) => undefined);
    const run = streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'copilot', providerType: 'copilot', modelId: 'model', messages: [],
      allowedToolIds: ['read'], onToolCall: (_toolName: string, args: Record<string, unknown>) => String(args.path),
      onToken: () => undefined, onComplete: completed,
      onError: (error: Error) => { throw error; },
    });
    await ready;
    for (const toolCallId of ['first', 'second']) listeners.get('ai:tool-request')!({ payload: {
      request_id: requestId, tool_call_id: toolCallId, tool_name: 'read', args: { path: `${toolCallId}.txt` },
    } });
    await firstSubmissionReady;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(submissions.map(submission => submission.tool_call_id)).toEqual(['first']);
    expect(completed).not.toHaveBeenCalled();
    release.get('first')!();
    await submissionsReady;
    listeners.get('ai:done')!({ payload: {
      request_id: requestId, output_text: 'done', tool_calls: [],
      accepted_submission_ids: submissions.map(submission => submission.submission_id),
    } });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(completed).not.toHaveBeenCalled();
    release.get('second')!();
    await run;

    const result = completed.mock.calls[0]?.[0];
    expect(JSON.stringify(result?.providerInputItems)).toContain('first.txt');
    expect(JSON.stringify(result?.providerInputItems)).toContain('second.txt');
    expect(result?.toolTraces?.map(trace => [trace.tool_call_id, trace.recovery_state])).toEqual([
      ['first', 'completed'], ['second', 'completed'],
    ]);
  });
});

describe('streamingChat partial native listener setup', () => {
  it('disposes immediate and late acquisitions once without touching a successor', async () => {
    const disposers: Array<ReturnType<typeof mock>> = [];
    const callbacks: Array<{ name: string; callback: (event: { payload: Record<string, unknown> }) => void }> = [];
    const late: Array<() => void> = [];
    let failSetup!: (error: Error) => void;
    let successorReady!: () => void;
    const ready = new Promise<void>((resolve) => { successorReady = resolve; });
    let successorId = '';
    const cancel = mock((_requestId?: string) => undefined);
    const { streamChat } = await loadStreamingChat(undefined, {
      forceTauriAvailable: true,
      listenImpl: mock((name: string, callback: (event: { payload: Record<string, unknown> }) => void) => {
        const index = callbacks.length;
        callbacks.push({ name, callback });
        const dispose = mock(() => undefined);
        disposers.push(dispose);
        if (index === 2) return new Promise<() => void>((_resolve, reject) => { failSetup = reject; });
        if (index > 2 && index < 6) return new Promise<() => void>((resolve) => { late.push(() => resolve(dispose)); });
        return Promise.resolve(dispose);
      }),
      invokeImpl: mock(async (command: string, params: { request?: { request_id: string }; requestId?: string }) => {
        if (command === 'ai_cancel_stream') cancel(params.requestId);
        if (command === 'ai_stream_chat') {
          successorId = params.request!.request_id;
          successorReady();
        }
      }),
    });
    const controller = new AbortController();
    const errors: Error[] = [];
    const completed = mock(() => undefined);
    const options = {
      providerAdmission: { kind: 'utility' as const },
      sessionId: 'listener-race', providerId: 'copilot', providerType: 'copilot', modelId: 'model',
      messages: [], onToken: () => undefined, onComplete: completed,
      onError: (error: Error) => errors.push(error),
    };
    const first = streamChat({ ...options, signal: controller.signal });
    const successor = streamChat(options);
    await ready;
    failSetup(new Error('listener setup failed'));
    await first;
    expect(errors.map((error) => error.message)).toEqual(['listener setup failed']);
    expect(disposers[0]).toHaveBeenCalledTimes(1);
    expect(disposers[1]).toHaveBeenCalledTimes(1);
    for (const dispose of disposers.slice(3)) expect(dispose).not.toHaveBeenCalled();
    for (const resolve of late) resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    for (const index of [0, 1, 3, 4, 5]) expect(disposers[index]).toHaveBeenCalledTimes(1);
    for (const dispose of disposers.slice(6)) expect(dispose).not.toHaveBeenCalled();
    controller.abort();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel.mock.calls[0]?.[0]).not.toBe(successorId);
    callbacks.slice(6).find(({ name }) => name === 'ai:done')!.callback({
      payload: { request_id: successorId, output_text: 'successor', tool_calls: [] },
    });
    await successor;
    expect(completed).toHaveBeenCalledTimes(1);
    for (const index of [0, 1, 3, 4, 5, 6, 7, 8, 9, 10, 11]) expect(disposers[index]).toHaveBeenCalledTimes(1);
  });
});


for (const ending of ['done', 'abort'] as const) {
  it(`${ending === 'done' ? 'retains confirmed' : 'does not claim unconfirmed'} native MCP media when ${ending} races tool submission`, async () => {
    const { default: fixture } = await import('../../src-tauri/src/commands/mcp/fixtures/typed-result.json');
    const { normalizeToolResultBlocks, readTypedToolResult } = await import('../shared/toolResultContent');
    const blocks = normalizeToolResultBlocks(fixture.content);
    const callbacks = new Map<string, (event: { payload: Record<string, unknown> }) => void>();
    const controller = new AbortController();
    let submitted: Record<string, unknown> | undefined;
    let completed: StreamCompletionResult | undefined;
    const { streamChat } = await loadStreamingChat(undefined, {
      forceTauriAvailable: true,
      listenImpl: mock(async (name: string, callback: (event: { payload: Record<string, unknown> }) => void) => {
        callbacks.set(name, callback);
        return () => callbacks.delete(name);
      }),
      invokeImpl: mock(async (command: string, args: { request?: Record<string, unknown> }) => {
        if (command === 'ai_stream_chat') queueMicrotask(() => callbacks.get('ai:tool-request')!({ payload: {
          request_id: args.request!.request_id, tool_call_id: 'media-call', tool_name: 'mcp__fixture__read', args: {},
        } }));
        if (command === 'ai_submit_tool_result') {
          submitted = args.request;
          if (ending === 'abort') controller.abort();
          else callbacks.get('ai:done')!({ payload: { request_id: submitted!.request_id, output_text: 'done', tool_calls: [], accepted_submission_ids: [submitted!.submission_id] } });
        }
      }),
    });
    await streamChat({ providerAdmission: { kind: 'utility' },
      providerId: 'copilot', providerType: 'copilot', modelId: 'fixture', messages: [],
      allowedToolIds: ['mcp__fixture__read'], signal: controller.signal,
      mcpTools: [{ id: 'mcp__fixture__read', name: 'read', serverId: 'fixture', inputSchema: { type: 'object', properties: {} } }],
      onToolCall: () => ({ kind: 'result', result: 'Partial remote result.', blocks, isError: true }),
      onToken() {}, onComplete(result: StreamCompletionResult) { completed = result; }, onError(error: Error) { throw error; },
    });
    expect(submitted!.blocks).toEqual(blocks);
    expect(submitted!.is_error).toBe(true);
    const storedResult = completed?.providerInputItems?.find(item => readTypedToolResult(item));
    if (ending === 'done') {
      expect(readTypedToolResult(storedResult)).toEqual({ version: 1, blocks, isError: true });
    } else {
      expect(storedResult).toBeUndefined();
    }
  });
}

it('native Copilot replay names unavailable media without putting base64 in its prompt', async () => {
  const { default: fixture } = await import('../../src-tauri/src/commands/mcp/fixtures/typed-result.json');
  const callbacks = new Map<string, (event: { payload: Record<string, unknown> }) => void>();
  let request: Record<string, unknown> = {};
  const { streamChat } = await loadStreamingChat(undefined, {
    forceTauriAvailable: true,
    listenImpl: mock(async (name: string, callback: (event: { payload: Record<string, unknown> }) => void) => { callbacks.set(name, callback); return () => callbacks.delete(name); }),
    invokeImpl: mock(async (command: string, args: { request?: Record<string, unknown> }) => {
      if (command === 'ai_stream_chat') {
        request = args.request!;
        callbacks.get('ai:done')!({ payload: { request_id: request.request_id, output_text: 'done', tool_calls: [] } });
      }
    }),
  });
  await streamChat({ providerAdmission: { kind: 'utility' }, providerId: 'copilot', providerType: 'copilot', modelId: 'fixture',
    messages: [{ role: 'assistant', content: 'Earlier response', provider_input_items: [{ type: 'function_call_output', call_id: 'c', output: 'text fallback', macro_tool_result: { version: 1, blocks: fixture.content, isError: true } }] }],
    onToken() {}, onComplete() {}, onError(error: Error) { throw error; },
  });
  const message = (request.messages as Array<{ content: string }>)[0];
  expect(message.content).toContain('not sent as media by Copilot historical prompt replay');
  expect(message.content).not.toContain(fixture.content[1].data!);
});


describe('Stop ownership through the native transport and composer pipeline', () => {
  it('retains admission when the composer resolves after an unconfirmed native Stop, then retries the receipt', async () => {
    const { createChatTurnRuntime } = await import('./chatTurnRuntime');
    const { runAssistantStream } = await import('./chatStreamOrchestrator');
    const { EMPTY_CONVERSATION_RUNTIME } = await import('../domains/chat/runtimeState');
    const { StreamStopUnconfirmedError } = await import('./ai/streamCancellation');
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    let confirmsStop = false;
    const invokeImpl = mock(async (command: string) => {
      if (command === 'ai_stream_chat') started();
      if (command === 'ai_cancel_stream' && !confirmsStop) throw new Error('Receipt unavailable');
    });
    const { streamChat, cancelStream } = await loadStreamingChat(undefined, {
      forceTauriAvailable: true, invokeImpl,
    });
    const controller = new AbortController();
    let state = { ...EMPTY_CONVERSATION_RUNTIME, phase: 'preparing' as const,
      sessionId: 'stop-pipeline', turnId: 'turn', assistantMessageId: 'assistant', abortController: controller } as import('../types').ConversationRuntimeState;
    const settled = mock(() => {});
    const owner = createChatTurnRuntime({
      state: { read: () => state, project: (_id, next) => { state = next ?? EMPTY_CONVERSATION_RUNTIME; }, isDeleted: () => false },
      cancelTransport: cancelStream, settled,
    });
    owner.rememberSession('conversation', 'stop-pipeline');
    const accepts = owner.claimStream({ conversationId: 'conversation', sessionId: 'stop-pipeline', turnId: 'turn', assistantMessageId: 'assistant' }, controller)!;
    const onAbort = mock(() => { expect(accepts()).toBe(true); });
    const onError = mock(() => {});
    const stream = runAssistantStream({ providerAdmission: { kind: 'utility' },
      sessionId: 'stop-pipeline', providerId: 'chatgpt', providerType: 'chatgpt', modelId: 'model', baseUrl: 'https://example.invalid',
      messages: [{ role: 'user', content: 'hello' }], signal: controller.signal,
      streamChatImpl: streamChat,
      lifecycle: { appendTokenChunk: () => {}, onComplete: () => {}, onError, onAbort },
    });
    void stream.catch(() => undefined);
    owner.track('conversation', stream);
    await ready;
    await expect(owner.stop('conversation')).rejects.toBeInstanceOf(StreamStopUnconfirmedError);
    await expect(stream).rejects.toBeInstanceOf(StreamStopUnconfirmedError);
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(accepts()).toBe(false);
    expect(state.phase).toBe('error');
    expect(settled).not.toHaveBeenCalled();
    expect(() => owner.assertCanSend('conversation', { available: true, hasUnsavedResponse: false })).toThrow('already running');
    expect(getActiveStreamingSessionIds()).toContain('stop-pipeline');
    confirmsStop = true;
    await owner.stop('conversation');
    expect(state.phase).toBe('idle');
    expect(settled).toHaveBeenCalledTimes(1);
    expect(() => owner.assertCanSend('conversation', { available: true, hasUnsavedResponse: false })).not.toThrow();
    expect(getActiveStreamingSessionIds()).not.toContain('stop-pipeline');
  });
});


it('a spontaneous provider error with missing native cleanup proof retains the composer owner and cannot retry reasoning or fall back', async () => {
  const { createChatTurnRuntime } = await import('./chatTurnRuntime');
  const { runAssistantStream } = await import('./chatStreamOrchestrator');
  const { EMPTY_CONVERSATION_RUNTIME } = await import('../domains/chat/runtimeState');
  const { StreamStopUnconfirmedError } = await import('./ai/streamCancellation');
  const listeners = new Map<string, (event: { payload: Record<string, unknown> }) => void>();
  let requestId = '';
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  let confirmsEnd = false;
  const invokeImpl = mock(async (command: string, params: { request?: { request_id?: string } }) => {
    if (command === 'ai_stream_chat') { requestId = params.request!.request_id!; started(); }
    if (command === 'ai_cancel_stream' && !confirmsEnd) throw new Error('Native tree reap failed');
  });
  const fetchImpl = mock(async () => { throw new Error('Provider fallback must not run'); });
  const { streamChat, cancelStream } = await loadStreamingChat(fetchImpl, {
    forceTauriAvailable: true, invokeImpl,
    listenImpl: mock(async (name: string, handler: (event: { payload: Record<string, unknown> }) => void) => {
      listeners.set(name, handler);
      return () => { listeners.delete(name); };
    }),
  });
  const controller = new AbortController();
  let state = { ...EMPTY_CONVERSATION_RUNTIME, phase: 'streaming', sessionId: 'error-pipeline',
    turnId: 'turn', assistantMessageId: 'assistant', abortController: controller } as import('../types').ConversationRuntimeState;
  const settled = mock(() => undefined);
  const owner = createChatTurnRuntime({
    state: { read: () => state, project: (_id, next) => { state = next ?? EMPTY_CONVERSATION_RUNTIME; }, isDeleted: () => false },
    cancelTransport: cancelStream, settled,
  });
  const stream = runAssistantStream({ providerAdmission: { kind: 'utility' },
    sessionId: 'error-pipeline', providerId: 'chatgpt', providerType: 'chatgpt', modelId: 'model', reasoningEffort: 'high',
    baseUrl: 'https://example.invalid', messages: [], signal: controller.signal, streamChatImpl: streamChat,
    lifecycle: { appendTokenChunk: () => {}, onComplete: () => {}, onError: () => {} },
  });
  void stream.catch(() => undefined);
  owner.track('conversation', stream);
  await ready;
  listeners.get('ai:error')!({ payload: { request_id: requestId, message: 'Unsupported reasoning effort: high', status: 400 } });
  await expect(stream).rejects.toBeInstanceOf(StreamStopUnconfirmedError);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(invokeImpl.mock.calls.filter(([command]) => command === 'ai_stream_chat')).toHaveLength(1);
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(state.phase).toBe('error');
  expect(() => owner.assertCanSend('conversation', { available: true, hasUnsavedResponse: false })).toThrow('already running');
  expect(settled).not.toHaveBeenCalled();
  confirmsEnd = true;
  await owner.stop('conversation');
  owner.assertCanSend('conversation', { available: true, hasUnsavedResponse: false });
});


for (const nonStreaming of [false, true]) {
  it(`preserves native cleanup ownership when an async error observer rejects (${nonStreaming ? 'non-streaming' : 'streaming'})`, async () => {
    const { StreamStopUnconfirmedError } = await import('./ai/streamCancellation');
    const listeners = new Map<string, (event: { payload: Record<string, unknown> }) => void>();
    let requestId = '';
    let start!: () => void;
    const ready = new Promise<void>(resolve => { start = resolve; });
    let confirmed = false;
    const invokeImpl = mock(async (command: string, params: { request?: { request_id?: string } }) => {
      if (command === 'ai_stream_chat') { requestId = params.request!.request_id!; start(); }
      if (command === 'ai_cancel_stream' && !confirmed) throw new Error('Unsupported reasoning effort: native reap receipt missing');
    });
    const fetchImpl = mock(async () => { throw new Error('Fallback forbidden'); });
    const service = await loadStreamingChat(fetchImpl, { forceTauriAvailable: true, invokeImpl,
      listenImpl: mock(async (name: string, handler: (event: { payload: Record<string, unknown> }) => void) => { listeners.set(name, handler); return () => listeners.delete(name); }),
    });
    const projectionFailure = new Error('Error projection failed');
    const options = { providerAdmission: { kind: 'utility' as const }, sessionId: `observer-${nonStreaming}`, providerId: 'copilot', providerType: 'copilot', modelId: 'fixture', reasoningEffort: 'high' as const, messages: [],
      onToken() {}, onComplete() {}, onError: async () => { throw projectionFailure; },
    };
    const running = nonStreaming ? service.sendChatNonStreaming(options) : service.streamChat(options);
    void running.catch(() => {});
    await ready;
    listeners.get('ai:error')!({ payload: { request_id: requestId, message: 'Unsupported reasoning effort: high', status: 400 } });
    const error = await running.catch((error: unknown) => error as import("./ai/streamCancellation").StreamStopUnconfirmedError);
    expect(error).toBeInstanceOf(StreamStopUnconfirmedError);
    expect(error.secondaryErrors).toContain(projectionFailure);
    expect(error.stopped).toBe(false);
    expect(invokeImpl.mock.calls.filter(([command]) => command === 'ai_stream_chat')).toHaveLength(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    confirmed = true;
    await service.cancelStream(options.sessionId);
    await error.whenStopped;
    expect(error.stopped).toBe(true);
  });
}


it('preserves a generic tool receipt when its async error observer also fails', async () => {
  const { StreamStopUnconfirmedError } = await import('./ai/streamCancellation');
  let confirm!: () => void;
  const receipt = new StreamStopUnconfirmedError('Tool owner pending', new Promise<void>(resolve => { confirm = resolve; }));
  const projection = new Error('Generic error projection failed');
  const data = { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name: 'mcp__fixture__work', arguments: '{}' } }] } }] };
  const fetchImpl = mock(async () => ({ ok: true, body: new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`)); controller.close();
  } }), text: async () => '' }));
  const { streamChat } = await loadStreamingChat(fetchImpl);
  const running = streamChat({ providerAdmission: { kind: 'utility' }, providerId: 'custom', providerType: 'openai', baseUrl: 'https://example.invalid', modelId: 'fixture', messages: [],
    allowedToolIds: ['mcp__fixture__work'], mcpTools: [{ id: 'mcp__fixture__work', name: 'work', serverId: 'fixture', inputSchema: { type: 'object', properties: {} } }],
    onToolCall: async () => { throw receipt; }, onToken() {}, onComplete() {}, onError: async () => { throw projection; },
  });
  await expect(running).rejects.toBe(receipt);
  expect(receipt.secondaryErrors).toContain(projection);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(receipt.stopped).toBe(false);
  confirm();
  await receipt.whenStopped;
});

it('does not normalize a generic transport receipt into a retryable network error', async () => {
  const { StreamStopUnconfirmedError } = await import('./ai/streamCancellation');
  let confirm!: () => void;
  const owner = new StreamStopUnconfirmedError('Unsupported reasoning effort: local transport owner pending', new Promise<void>(resolve => { confirm = resolve; }));
  const fetchImpl = mock(async () => { throw owner; });
  const { streamChat } = await loadStreamingChat(fetchImpl);
  const errors: Error[] = [];
  await expect(streamChat({ providerAdmission: { kind: 'utility' }, sessionId: 'generic-transport-owner', providerId: 'custom', providerType: 'custom', modelId: 'fixture', baseUrl: 'https://example.invalid', messages: [], reasoningEffort: 'high',
    onToken() {}, onComplete() {}, onError: (error: Error) => { errors.push(error); },
  })).rejects.toBe(owner);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(errors).toEqual([owner]);
  expect(owner.stopped).toBe(false);
  confirm();
  await owner.whenStopped;
});

it('fetch cleanup joins its own receipt with the failed transport receipt', async () => {
  const { StreamStopUnconfirmedError } = await import('./ai/streamCancellation');
  const { fetchWithTimeout } = await import('./ai/httpTransport');
  let confirmTransport!: () => void;
  let confirmCleanup!: () => void;
  const transport = new StreamStopUnconfirmedError('Transport pending', new Promise<void>(resolve => { confirmTransport = resolve; }));
  const cleanup = new StreamStopUnconfirmedError('Cleanup pending', new Promise<void>(resolve => { confirmCleanup = resolve; }));
  const fetchImpl = mock(async () => { throw transport; });
  await loadStreamingChat(fetchImpl);
  const controller = new AbortController();
  controller.signal.removeEventListener = () => { throw cleanup; };
  const failure = await fetchWithTimeout('https://example.invalid', {}, 1000, controller.signal).catch(error => error);
  expect(failure).toBeInstanceOf(StreamStopUnconfirmedError);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  confirmTransport();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(failure.stopped).toBe(false);
  confirmCleanup();
  await failure.whenStopped;
  expect(failure.stopped).toBe(true);
});

for (const phase of ['done', 'abort'] as const) {
  it(`preserves the first typed reader cancellation after HTTP ${phase}`, async () => {
    const { StreamStopUnconfirmedError } = await import('./ai/streamCancellation');
    let confirm!: () => void;
    const owner = new StreamStopUnconfirmedError('Reader cleanup pending', new Promise<void>(resolve => { confirm = resolve; }));
    let cancellations = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"answer"}}]}\n\n' + (phase === 'done' ? 'data: [DONE]\n\n' : ''))); },
      cancel() { cancellations++; throw owner; },
    });
    const { streamChat } = await loadStreamingChat(mock(async () => new Response(body)));
    const controller = new AbortController();
    await expect(streamChat({ providerAdmission: { kind: 'utility' }, sessionId: `reader-${phase}`, providerId: 'custom', providerType: 'custom', modelId: 'fixture', baseUrl: 'https://example.invalid', messages: [], signal: controller.signal,
      onToken() {}, onComplete() {}, onError() {},
      onGenerationAttemptProgress: (attempt: import('./ai/contracts').GenerationAttempt) => { if (phase === 'abort' && attempt.rawText) controller.abort(); },
    })).rejects.toBe(owner);
    expect(cancellations).toBe(1);
    expect(owner.stopped).toBe(false);
    confirm();
    await owner.whenStopped;
  });
}

it('joins pending reader cancellation before reporting its idle timeout', async () => {
  let confirm!: () => void;
  let cancelling!: () => void;
  const cancelled = new Promise<void>(resolve => { confirm = resolve; });
  const started = new Promise<void>(resolve => { cancelling = resolve; });
  const stream = new ReadableStream<Uint8Array>({ cancel() { cancelling(); return cancelled; } });
  const pending = readStreamChunkWithIdleTimeout(stream.getReader(), 1);
  let ended = false;
  void pending.then(() => { ended = true; }, () => { ended = true; });
  await started;
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(ended).toBe(false);
  confirm();
  await expect(pending).rejects.toMatchObject({ kind: 'stream_idle_timeout' });
});
