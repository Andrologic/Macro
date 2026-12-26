import type { ProviderAdmission } from '../ipc/chatAdmission';
import type { ChatMessage, ToolRiskLevel } from '../../types';
import type { PrepareAssistantStreamParams } from '../chatStreamContracts';
import {
  createAssistantPlaceholderMessage, createUserMessage, deleteMessagesAfter,
} from '../chatPersistenceService';
import { toServiceError } from '../contracts/errors';
import type {
  ChatSendInput, ChatSendPorts, ChatSendResult, ChatSendSnapshot,
  SendLease,
} from './contracts';

/** One send operation. The caller captures selections and checks shutdown synchronously. */
export async function sendMessage<Launch>(
  input: ChatSendInput,
  snapshot: ChatSendSnapshot,
  ports: ChatSendPorts<Launch>,
): Promise<ChatSendResult> {
  const { owner, messages, preparation, configuration, projection, stream } = ports;
  const conversationId = input.conversationId;
  const { content, images, hiddenContext, providerInputItems, internalAgentProfile } = input;
  const contextRefs = input.contextRefs ?? snapshot.composerContextRefs;
  const clearComposerRevision = input.contextRefs === undefined ? snapshot.composerRevision : undefined;
  const { mode, provider } = snapshot;
  const executionContext = snapshot.executionContext;
  const authorizePilotEffect = async () => {
    if (!input.pilotTarget) return;
    if (!preparation.authorizePilotEffect) throw new Error('Pilot authorization is unavailable.');
    await preparation.authorizePilotEffect(conversationId);
  };
  const abortController = new AbortController();
  let lease: SendLease | null = null;
  let providerAdmission: Exclude<ProviderAdmission, { kind: 'utility' }> = { kind: 'conversation' };
  let handedToStream = false;
  let completeMetadata: (() => Promise<void>) | undefined;
  let assistantMessageId: string | null = null;
  let launchError: unknown = null;
  let releaseAdmission: (() => void) | undefined;
  let admission: Promise<void> | undefined;
  const startedAt = Date.now();
  const timeline = (phase: string, context: Record<string, unknown> = {}) =>
    projection.timeline(phase, { requestId: lease?.sessionId ?? null, elapsedMs: Date.now() - startedAt, ...context });
  const cancelled = (): ChatSendResult => ({
    status: 'cancelled', conversationId, turnId: lease?.turnId ?? '',
    userMessageId: null, assistantMessageId: null,
  });
  const ownsTurn = (id = conversationId) => {
    const runtime = owner.read(id);
    return lease !== null && !preparation.isDeleted(id) && !abortController.signal.aborted &&
      runtime.sessionId === lease.sessionId && runtime.turnId === lease.turnId &&
      runtime.abortController === abortController;
  };
  const isCurrent = (id = conversationId) => ownsTurn(id) && owner.read(id).phase === 'preparing' &&
    (!snapshot.blueprintId || preparation.isBlueprintCurrent?.(snapshot.blueprintId, id) === true);
  let turnRiskLevel: ToolRiskLevel | undefined;
  const setPreparing = (id: string, current: SendLease, assistantId: string | null = null) =>
    owner.set(id, {
      phase: 'preparing', ...current, turnRiskLevel, assistantMessageId: assistantId, lastError: null,
    }, { globalLastError: null });
  const sentWithoutAssistant = (message: ChatMessage): ChatSendResult => ({
    status: 'sent', conversationId, turnId: lease?.turnId ?? '',
    userMessageId: message.id, assistantMessageId: null,
  });
  const publishUser = (message: ChatMessage) => projection.publishUser(message, {
    images, contextRefs, clearComposerRevision,
  });
  const saveUser = async (current: SendLease) => {
    let message: ChatMessage;
    if (input.persistedUserMessage && (input.persistedUserMessage.conversation_id !== conversationId ||
        input.persistedUserMessage.turn_id !== current.turnId || input.persistedUserMessage.role !== 'user')) {
      throw new Error('The saved message does not belong to this submission.');
    }
    const messageId = input.persistedUserMessage?.id ?? input.userMessageId ?? (images?.length ? crypto.randomUUID() : undefined);
    if (messageId && images?.length) {
      if (!messages.saveImages) throw new Error('Image persistence is unavailable.');
      await authorizePilotEffect();
      if (!isCurrent()) throw new DOMException('Send cancelled before saving images.', 'AbortError');
      messages.assertUserWrite?.(conversationId, contextRefs);
      messages.saveImages(messageId, images);
      if (!isCurrent()) throw new DOMException('Send cancelled before saving text.', 'AbortError');
    }
    await authorizePilotEffect();
    if (!isCurrent()) throw new DOMException('Send cancelled before saving text.', 'AbortError');
    messages.assertUserWrite?.(conversationId, contextRefs);
    try {
      message = input.persistedUserMessage ?? await createUserMessage(messages.persistence, {
        id: messageId, conversationId, turnId: current.turnId,
        content, hiddenContext, providerInputItems, contextRefs,
      });
    } catch (error) {
      const saved = messageId ? await messages.readUser?.(conversationId, messageId) : undefined;
      if (!saved || saved.id !== messageId || saved.role !== 'user' || saved.conversation_id !== conversationId || saved.turn_id !== current.turnId) {
        throw new Error(`Failed to save the message before sending: ${toServiceError(error).message}`);
      }
      message = saved;
    }
    if (messageId && message.id !== messageId) throw new Error('The saved message has a different identity.');
    await messages.onUserPersisted?.(message);
    return message;
  };

  try {
    preparation.assertCanSend(conversationId);
    lease = { sessionId: preparation.createSessionId(), turnId: input.submissionTurnId ?? preparation.createTurnId(), abortController };
    const current = lease;
    owner.rememberSession(conversationId, current.sessionId);
    timeline('send_requested', { conversationId });
    setPreparing(conversationId, current);
    preparation.onTurnCaptured?.(conversationId, current);
    admission = new Promise<void>(resolve => { releaseAdmission = resolve; });
    owner.track(conversationId, admission);
    if (mode === 'Chat') {
      providerAdmission = await ports.admission.begin(conversationId, current.turnId, current.sessionId);
      if (!isCurrent()) return cancelled();
    }
    await messages.ensureLoaded(conversationId);
    if (!isCurrent()) return cancelled();
    timeline('messages_ready', { conversationId });
    if (mode === 'Architect' && !snapshot.blueprintId) {
      throw new Error('Select a blueprint before sending an Architect message.');
    }

    if (abortController.signal.aborted || preparation.isDeleted(conversationId)) return cancelled();
    const scopedConfiguration = await configuration.load({
      conversationId, projectIds: executionContext.projectIds, focusProjectId: executionContext.focusedProjectId, mode,
    });
    if (!isCurrent()) return cancelled();
    if (scopedConfiguration) {
      turnRiskLevel = scopedConfiguration.riskLevel;
      setPreparing(conversationId, current);
    }
    const scopedModel = snapshot.modelSelectionCaptured
      ? null : configuration.selectScoped(scopedConfiguration, snapshot, internalAgentProfile);
    const providerId = scopedModel?.providerId ?? provider.selectedProviderId;
    const modelId = scopedModel?.modelId ?? provider.selectedModelId;
    const reasoningEffort = scopedModel ? scopedModel.reasoningEffort : provider.selectedReasoningEffort;
    const expectedModel = input.pilotTarget?.expectedModel;
    if (expectedModel && (providerId !== expectedModel.providerId || modelId !== expectedModel.modelId ||
        (reasoningEffort ?? null) !== expectedModel.reasoningEffort)) {
      throw new Error('The model changed before sending.');
    }
    await authorizePilotEffect();
    if (!isCurrent()) return cancelled();
    projection.persistSelection(mode, conversationId);
    if (provider.isLoading) throw new Error('Provider settings are still loading.');
    if (!providerId || !modelId) throw new Error('Select a provider and model before sending a message.');
    const providerConfig = provider.providerConfigs.find((candidate) => candidate.id === providerId);
    if (!providerConfig || !providerConfig.isEnabled) {
      throw new Error(scopedModel
        ? 'The model configured for this project uses an unavailable provider.'
        : 'Provider configuration not found.');
    }
    const apiKey = providerConfig.isLocal || configuration.hasAuthSession(providerConfig)
      ? providerConfig.apiKey : await configuration.resolveApiKey(providerId);
    if (!isCurrent()) return cancelled();
    const providerForUse = { ...providerConfig, apiKey, apiKeyLoaded: providerConfig.apiKeyLoaded || apiKey !== undefined };
    const model = { providerId, modelId, reasoningEffort, providerType: providerForUse.providerType, baseUrl: providerForUse.baseUrl, apiKey };
    const userCountBeforeSend = messages.list(conversationId).filter((message) => message.role === 'user').length;
    const persistedUserMessage = await saveUser(current);
    const returnSavedUser = () => {
      publishUser(persistedUserMessage);
      return sentWithoutAssistant(persistedUserMessage);
    };
    if (!isCurrent()) return returnSavedUser();
    if (input.questionIntent) {
      if (providerAdmission.kind !== 'globalChat') throw new Error('Questionnaire admission scope changed.');
      await ports.admission.handoffQuestion(providerAdmission.context, conversationId, persistedUserMessage.id, input.questionIntent);
      if (!isCurrent()) return returnSavedUser();
    }
    if (messages.hasInterruptedApproval(conversationId)) {
      await authorizePilotEffect();
      await messages.clearApprovalRecovery(conversationId)
        .catch((error) => projection.approvalRecoveryError(toServiceError(error).message));
      if (!isCurrent()) return returnSavedUser();
      projection.clearSecurity(conversationId);
    }
    if (!isCurrent()) {
      return returnSavedUser();
    }
    publishUser(persistedUserMessage);
    if (userCountBeforeSend === 0 && !snapshot.blueprintId && !input.pilotTarget) {
      const generate = () => preparation.generateMetadata({ ...model, conversationId, firstUserContent: content,
        providerAdmission, signal: abortController.signal });
      // Global metadata uses the same provider context after the main work
      // joins, while its admitted parent still prevents a competing freeze.
      if (providerAdmission.kind === 'globalChat') completeMetadata = generate;
      else void generate().catch(() => {});
    }
    try {
      const request: PrepareAssistantStreamParams = {
        providerAdmission,
        conversationId, replyToMessageId: persistedUserMessage.id, userContent: content,
        modeAtSend: mode, providerId, modelId, reasoningEffort,
        providerConfig: providerForUse, internalAgentProfile, executionContext,
        scopedTurnConfigurationOverride: scopedConfiguration,
        providerSupportsNativeToolCalling: configuration.supportsNativeToolCalling(providerId, modelId),
      };
      await authorizePilotEffect();
      if (!isCurrent()) return sentWithoutAssistant(persistedUserMessage);
      await input.pilotTarget?.beforeAssistantPrepare?.();
      if (!isCurrent()) return sentWithoutAssistant(persistedUserMessage);
      await authorizePilotEffect();
      if (!isCurrent()) return sentWithoutAssistant(persistedUserMessage);
      const launch = await stream.prepare(request);
      let transferredResources = false;
      try {
      if (!isCurrent()) return sentWithoutAssistant(persistedUserMessage);
      timeline('compaction_done', { conversationId, providerId, providerType: providerForUse.providerType });
      let assistant: ChatMessage;
      try {
        await authorizePilotEffect();
        if (!isCurrent()) return sentWithoutAssistant(persistedUserMessage);
        assistant = await createAssistantPlaceholderMessage(messages.persistence, {
          conversationId, turnId: current.turnId,
        });
      } catch (error) {
        throw new Error(`Failed to create the assistant message before streaming: ${toServiceError(error).message}`);
      }
      if (!isCurrent()) {
        if (owner.latestSession(conversationId) === current.sessionId && messages.canDeleteAfter?.(conversationId) !== false) {
          await deleteMessagesAfter(messages.persistence, conversationId, persistedUserMessage.id).catch(() => undefined);
        }
        return sentWithoutAssistant(persistedUserMessage);
      }
      assistantMessageId = assistant.id;
      projection.publishAssistant(assistant, mode);
      if (!isCurrent()) return sentWithoutAssistant(persistedUserMessage);
      setPreparing(conversationId, current, assistant.id);
      timeline('provider_stream_start_requested', { conversationId, providerId, providerType: providerForUse.providerType });
      await authorizePilotEffect();
      if (!isCurrent()) return sentWithoutAssistant(persistedUserMessage);
      await messages.beforeAssistantStart?.(assistant);
      if (!isCurrent()) return sentWithoutAssistant(persistedUserMessage);
      await authorizePilotEffect();
      if (!isCurrent()) return sentWithoutAssistant(persistedUserMessage);
      transferredResources = true;
      await stream.start({
        ...request, completeMetadata, sessionId: current.sessionId, assistantMessage: assistant,
        abortController,
        pilotActionToken: input.pilotTarget?.actionToken,
        providerSupportsNativeToolCalling: configuration.supportsNativeToolCalling(providerId, modelId),
      }, launch);
      handedToStream = true;
      await messages.onAssistantStarted?.(assistant);
      } finally { if (!transferredResources) stream.releasePrepared?.(launch); }
    } catch (error) {
      if (!ownsTurn()) return sentWithoutAssistant(persistedUserMessage);
      launchError = error;
      throw error;
    }
    if (!current.turnId) throw new Error('Conversation turn was not created before sending.');
    return { status: 'sent', conversationId, turnId: current.turnId, userMessageId: persistedUserMessage.id, assistantMessageId };
  } catch (error) {
    const normalized = toServiceError(error);
    if (abortController.signal.aborted) return cancelled();
    if (lease) {
      const result = projection.launchError(conversationId, lease.sessionId, assistantMessageId, normalized);
      if (!result.applied) {
        if (launchError) throw normalized;
        return cancelled();
      }
    } else projection.sendError(normalized.message);
    throw normalized;
  } finally {
    try {
      if (!handedToStream && providerAdmission.kind === 'globalChat') {
        if (completeMetadata) await Promise.allSettled([Promise.resolve().then(completeMetadata)]);
        await ports.admission.closePreparation(providerAdmission.context, conversationId);
      }
    } finally {
      releaseAdmission?.();
    }
  }
}
