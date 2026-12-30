import { isDemoBuild } from '../demoMode';
import { createLifecycleScope, type LifecycleContext } from '../services/lifecycleScope';
import { create } from 'zustand';
import { listen, type UnlistenFn } from '../services/tauriRuntimeBridge';
import {
  ProviderConfig,
  AIProvider,
  AIModel,
  ProviderSettings,
  ReasoningEffort,
  ReasoningCapability,
} from '../types';
import * as tauriIpc from '../services/tauriIpc';
import {
  enrichModelWithCatalogContextLimits,
  mergeProviderModelContextLimitOverlays,
  mergeProviderModelContextLimits,
} from '../services/providerModelContextLimits';
import { refreshModelContextCatalog } from '../services/modelContextCatalog';
import { findProviderConfig, loadAIConfigFile } from '../services/aiConfig';
import { getReasoningCapabilityForModel, getValidReasoningEffort } from '../services/reasoningCatalog';
import {
  isLinkedProviderType,
  providerHasAuthSession,
  providerHasUsableCredentials,
} from '../services/providerCredentials';
import { devLogger } from '../utils/devLogger';
import { MACRO_AI_DEFAULT_MODEL_ID, MACRO_AI_PROVIDER_ID } from '../config/macroAi';
import { createKeyedSerialQueue } from '../services/serialQueue';

export { isLinkedProviderType, providerHasAuthSession };

// Resolve IPC functions only when an action runs. Eagerly destructuring this
// namespace reads the services chunk while the production chunk graph is still
// initializing.
const ipcIsTauriAvailable = (): boolean => tauriIpc.isTauriAvailable();
const ipcRevealProviderApiKey = (providerId: string) =>
  tauriIpc.revealProviderApiKey(providerId);
const ipcListProviderConfigs = () => tauriIpc.listProviderConfigs();
const ipcListProviderModels = (providerId: string) => tauriIpc.listProviderModels(providerId);
const ipcGetProviderSettings = (providerId: string) => tauriIpc.getProviderSettings(providerId);
const ipcUpdateProviderConfig = (
  params: Parameters<typeof tauriIpc.updateProviderConfig>[0],
) => tauriIpc.updateProviderConfig(params);
const ipcCreateProviderConfig = (
  params: Parameters<typeof tauriIpc.createProviderConfig>[0],
) => tauriIpc.createProviderConfig(params);

const isZeroPrice = (value?: string | null): boolean => {
  if (value === null || value === undefined) return false;
  const numeric = Number(value);
  return !Number.isNaN(numeric) && numeric === 0;
};

const isFreePricing = (pricing?: { prompt?: string; completion?: string; request?: string }): boolean => {
  if (!pricing) return false;
  const promptFree = isZeroPrice(pricing.prompt);
  const completionFree = isZeroPrice(pricing.completion);
  const requestFree = pricing.request == null ? true : isZeroPrice(pricing.request);
  return promptFree && completionFree && requestFree;
};

const computeIsFreeModel = (model: AIModel): boolean => {
  if (model.id.endsWith(':free')) return true;
  return isFreePricing(model.pricing);
};

const sortModelsByName = (models: AIModel[]): AIModel[] =>
  [...models].sort((left, right) =>
    (left.name || left.id).localeCompare(right.name || right.id, undefined, { sensitivity: 'base' })
  );

type ProviderModelRefreshReason =
  | 'boot'
  | 'model_picker'
  | 'provider_selection'
  | 'model_selection'
  | 'pre_send'
  | 'manual';

const MODEL_REFRESH_SELECTION_COOLDOWN_MS = 5 * 60 * 1000;
const MODEL_CONTEXT_METADATA_STALE_MS = 5 * 60 * 1000;
const modelRefreshInFlightByProviderId = new Map<string, Promise<AIModel[]>>();
const lastModelRefreshStartedAtByProviderId = new Map<string, number>();
let providerConfigMutationVersion = 0;
let providerConfigLoadVersion = 0;
const providerConnectionRequestVersionById = new Map<string, number>();
const providerSettingsRequestVersionById = new Map<string, number>();
const providerModelScanGenerationById = new Map<string, number>();
// Preferences invalidate model snapshots without cancelling auth or connection work.
const providerModelPreferenceVersionById = new Map<string, number>();
const providerTransportMutations = new Set<string>();
const providerConfigsNeedingReload = new Set<string>();
export const isProviderTransportUnavailable = (providerId: string): boolean =>
  providerTransportMutations.has(providerId) || providerConfigsNeedingReload.has(providerId);
const providerModelPersistenceQueueById = new Map<string, Promise<void>>();
const enqueueProviderMutation = createKeyedSerialQueue<string>();

const activeProviderModelReadsById = new Map<string, Set<() => void>>();

const beginProviderModelRead = (
  providerId: string,
  setLoading: (loading: boolean) => void,
  onFinish?: () => void,
): (() => void) => {
  const reads = activeProviderModelReadsById.get(providerId) ?? new Set<() => void>();
  const finish = () => {
    if (!reads.delete(finish)) return;
    if (reads.size === 0 && activeProviderModelReadsById.get(providerId) === reads) {
      activeProviderModelReadsById.delete(providerId);
    }
    onFinish?.();
    setLoading(activeProviderModelReadsById.size > 0);
  };
  reads.add(finish);
  activeProviderModelReadsById.set(providerId, reads);
  setLoading(true);
  return finish;
};

const finishProviderModelReads = (providerId: string): void => {
  for (const finish of [...(activeProviderModelReadsById.get(providerId) ?? [])]) finish();
};

const invalidateProviderModelScans = (providerId: string): number => {
  const nextGeneration = (providerModelScanGenerationById.get(providerId) ?? 0) + 1;
  providerModelScanGenerationById.set(providerId, nextGeneration);
  modelRefreshInFlightByProviderId.delete(providerId);
  lastModelRefreshStartedAtByProviderId.delete(providerId);
  finishProviderModelReads(providerId);
  return nextGeneration;
};

const invalidateProviderModelPreferenceReads = (providerId: string): void => {
  providerModelPreferenceVersionById.set(
    providerId,
    (providerModelPreferenceVersionById.get(providerId) ?? 0) + 1,
  );
  modelRefreshInFlightByProviderId.delete(providerId);
  lastModelRefreshStartedAtByProviderId.delete(providerId);
  finishProviderModelReads(providerId);
};

// Authentication changes invalidate reads started both before and during the transition.
const beginProviderAuthTransition = (providerId: string): number => {
  providerConfigMutationVersion += 1;
  return invalidateProviderModelScans(providerId);
};

const enqueueProviderModelPersistence = <T>(
  providerId: string,
  persist: () => Promise<T>,
): Promise<T> => {
  const previous = providerModelPersistenceQueueById.get(providerId) ?? Promise.resolve();
  const result = previous.catch(() => undefined).then(persist);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  providerModelPersistenceQueueById.set(providerId, tail);
  void tail.finally(() => {
    if (providerModelPersistenceQueueById.get(providerId) === tail) {
      providerModelPersistenceQueueById.delete(providerId);
    }
  });
  return result;
};

const persistProviderModelsIfCurrent = async (
  providerId: string,
  models: tauriIpc.DbProviderModelInput[],
  lifecycle?: LifecycleContext,
): Promise<boolean> => {
  const generation = providerModelScanGenerationById.get(providerId) ?? 0;
  return enqueueProviderModelPersistence(providerId, async () => {
    lifecycle?.assertActive();
    if (isProviderTransportUnavailable(providerId) || (providerModelScanGenerationById.get(providerId) ?? 0) !== generation) {
      return false;
    }
    await tauriIpc.upsertProviderModels({ providerId, models });
    return (providerModelScanGenerationById.get(providerId) ?? 0) === generation;
  });
};

const startProviderSettingsRequest = (providerId: string): number => {
  const nextVersion = (providerSettingsRequestVersionById.get(providerId) ?? 0) + 1;
  providerSettingsRequestVersionById.set(providerId, nextVersion);
  return nextVersion;
};

const NATIVE_TOOL_CALLING_PROVIDER_TYPES = new Set(['chatgpt', 'copilot', 'openai', 'openrouter']);
const LOCAL_PROVIDER_TYPES = new Set(['ollama', 'lmstudio']);
const PROVIDER_CONFIGURATION_REQUIRES_DESKTOP_IPC =
  'Provider configuration requires the Macro desktop Tauri runtime. Remote mode is not available in Macro 0.1.';

const requireProviderConfigurationIpc = (): void => {
  if (!ipcIsTauriAvailable()) {
    throw new Error(PROVIDER_CONFIGURATION_REQUIRES_DESKTOP_IPC);
  }
};

const supportsNativeToolCallingForProviderType = (providerType?: string | null): boolean =>
  !!providerType && NATIVE_TOOL_CALLING_PROVIDER_TYPES.has(providerType);

const inferIsLocalProvider = (providerType: string, requestedIsLocal: boolean): boolean =>
  requestedIsLocal || LOCAL_PROVIDER_TYPES.has(providerType);

const applyNativeToolCallingToProviderConfig = (config: ProviderConfig): ProviderConfig => ({
  ...config,
  nativeToolCalling: supportsNativeToolCallingForProviderType(config.providerType),
});

const applyNativeToolCallingToProvider = (provider: AIProvider, providerType?: string): AIProvider => ({
  ...provider,
  nativeToolCalling: supportsNativeToolCallingForProviderType(providerType),
});

const normalizeDbModel = (model: tauriIpc.DbAiModel, providerType?: string): AIModel => {
  const reasoningCapability = getReasoningCapabilityForModel({
    providerType,
    providerId: model.provider_id,
    modelId: model.model_id,
    ...(model.is_manual
      ? {
          manualReasoningEfforts: model.reasoning_efforts,
          manualDefaultReasoningEffort: model.default_reasoning_effort,
        }
      : {
          supportedReasoningEfforts: model.reasoning_efforts,
          defaultReasoningEffort: model.default_reasoning_effort,
        }),
  });
  const normalized: AIModel = {
    id: model.model_id,
    name: model.name,
    provider_id: model.provider_id,
    description: model.description ?? undefined,
    owned_by: model.owned_by ?? undefined,
    pricing: {
      prompt: model.pricing_prompt ?? undefined,
      completion: model.pricing_completion ?? undefined,
      request: model.pricing_request ?? undefined,
    },
    reasoningCapability,
    reasoningEfforts: reasoningCapability.reasoningEfforts,
    defaultReasoningEffort: reasoningCapability.defaultReasoningEffort,
    isEnabled: model.is_enabled,
    isManual: model.is_manual,
    contextWindowTokens: model.context_window_tokens ?? undefined,
    inputLimitTokens: model.input_limit_tokens ?? undefined,
    outputLimitTokens: model.output_limit_tokens ?? undefined,
    contextWindowSource:
      (model.context_window_source as AIModel['contextWindowSource'] | null) ??
      (model.context_window_tokens
        ? model.is_manual
          ? 'user_override'
          : 'model_metadata'
        : undefined),
    contextLimitsUpdatedAt: model.context_limits_updated_at ?? undefined,
    first_seen_at: model.first_seen_at,
    last_seen_at: model.last_seen_at,
    db_id: model.id,
    nativeToolCalling: supportsNativeToolCallingForProviderType(providerType),
  };
  return { ...normalized, isFree: computeIsFreeModel(normalized) };
};

const enrichModelsWithCatalogContextLimits = (
  models: AIModel[],
  params: {
    providerType?: string | null;
    providerId?: string | null;
    baseUrl?: string | null;
  }
): AIModel[] =>
  models.map((model) =>
    enrichModelWithCatalogContextLimits(model, params),
  );

const toDbProviderModelInput = (model: AIModel): tauriIpc.DbProviderModelInput => ({
  model_id: model.id,
  name: model.name || model.id,
  description: model.description ?? null,
  owned_by: model.owned_by ?? null,
  pricing_prompt: model.pricing?.prompt ?? null,
  pricing_completion: model.pricing?.completion ?? null,
  pricing_request: model.pricing?.request ?? null,
  reasoning_efforts:
    model.reasoningCapability?.reasoningEfforts ?? model.reasoningEfforts ?? null,
  default_reasoning_effort:
    model.reasoningCapability?.defaultReasoningEffort ?? model.defaultReasoningEffort ?? null,
  context_window_tokens: model.contextWindowTokens ?? null,
  input_limit_tokens: model.inputLimitTokens ?? null,
  output_limit_tokens: model.outputLimitTokens ?? null,
  context_window_source: model.contextWindowSource ?? null,
  context_limits_updated_at: model.contextLimitsUpdatedAt ?? null,
});

const modelContextFieldsChanged = (left: AIModel, right: AIModel): boolean =>
  left.contextWindowTokens !== right.contextWindowTokens ||
  left.inputLimitTokens !== right.inputLimitTokens ||
  left.outputLimitTokens !== right.outputLimitTokens ||
  left.contextWindowSource !== right.contextWindowSource ||
  left.contextLimitsUpdatedAt !== right.contextLimitsUpdatedAt;

const modelContextMetadataIsStale = (model: AIModel): boolean => {
  if (!model.contextLimitsUpdatedAt) return true;
  const updatedAt = Date.parse(model.contextLimitsUpdatedAt);
  return !Number.isFinite(updatedAt) || Date.now() - updatedAt > MODEL_CONTEXT_METADATA_STALE_MS;
};

const shouldRefreshModelContextMetadata = (model: AIModel | undefined): boolean => {
  if (!model) return true;
  if (model.contextWindowSource === 'user_override') return false;
  if (!model.contextWindowTokens || !model.contextWindowSource) return true;
  if (model.contextWindowSource === 'macro_fallback') return true;
  return model.contextWindowSource === 'provider_metadata' && modelContextMetadataIsStale(model);
};

const getFirstEnabledModelId = (models: AIModel[]): string | null => {
  const enabled = models.find((m) => m.isEnabled !== false);
  return enabled?.id ?? null;
};

const getReasoningUnsupportedKey = (providerId?: string | null, modelId?: string | null): string | null =>
  providerId && modelId ? `${providerId}::${modelId}` : null;

const getReasoningUnsupportedEffortKey = (
  providerId?: string | null,
  modelId?: string | null,
  effort?: string | null,
): string | null =>
  providerId && modelId && effort ? `${providerId}::${modelId}::${effort}` : null;

const getModelReasoningEfforts = (
  model: AIModel | undefined,
  params?: { unsupported?: Record<string, boolean>; providerId?: string | null }
): ReasoningEffort[] => {
  if (!model) return [];
  const runtimeKey = getReasoningUnsupportedKey(params?.providerId ?? model.provider_id, model.id);
  if (runtimeKey && params?.unsupported?.[runtimeKey]) {
    return [];
  }
  if (model.reasoningCapability?.configurable === false) return [];
  const efforts = model.reasoningCapability?.reasoningEfforts ?? model.reasoningEfforts ?? [];
  return efforts.filter((effort) => {
    const effortKey = getReasoningUnsupportedEffortKey(
      params?.providerId ?? model.provider_id,
      model.id,
      effort,
    );
    return !effortKey || !params?.unsupported?.[effortKey];
  });
};

const resolveSelectedReasoningEffort = (params: {
  providerId?: string | null;
  modelId?: string | null;
  modelsByProvider: Record<string, AIModel[]>;
  unsupported: Record<string, boolean>;
  requested?: string | null;
}): ReasoningEffort | null => {
  const { providerId, modelId, modelsByProvider, unsupported, requested } = params;
  if (!providerId || !modelId) return null;
  const model = (modelsByProvider[providerId] || []).find((entry) => entry.id === modelId);
  if (!model) return null;

  return getValidReasoningEffort(
    {
      reasoningEfforts: getModelReasoningEfforts(model, { unsupported, providerId }),
      defaultReasoningEffort:
        model.reasoningCapability?.defaultReasoningEffort ?? model.defaultReasoningEffort ?? null,
    },
    requested
  );
};

export const providerHasCredentials = (
  provider: Pick<
    ProviderConfig,
    'isEnabled' | 'isLocal' | 'apiKey' | 'hasStoredApiKey' | 'providerType' | 'authStatus'
  >
): boolean => providerHasUsableCredentials(provider);

const mergeLocalProviderConfig = async (
  providerConfigs: ProviderConfig[]
): Promise<ProviderConfig[]> => {
  const localConfig = await loadAIConfigFile();
  if (!localConfig?.providers) return providerConfigs;

  return providerConfigs.map((provider) => {
    if (isLinkedProviderType(provider.providerType)) {
      return provider;
    }

    const localProvider = findProviderConfig(localConfig, provider.id, provider.name);
    if (!localProvider) return provider;

    const hasExistingApiKey = !!provider.apiKey?.trim();
    const localApiKey = localProvider.apiKey?.trim();
    const localBaseUrl = localProvider.baseUrl?.trim();

    return applyNativeToolCallingToProviderConfig({
      ...provider,
      apiKey: hasExistingApiKey ? provider.apiKey : localApiKey || provider.apiKey,
      apiKeyLoaded: provider.apiKeyLoaded || !!(hasExistingApiKey ? provider.apiKey : localApiKey),
      isEnabled: provider.isEnabled || !!localApiKey,
      baseUrl: localBaseUrl || provider.baseUrl,
    });
  });
};

const mergeRuntimeProviderConfigState = (
  nextConfigs: ProviderConfig[],
  currentConfigs: ProviderConfig[]
): ProviderConfig[] => {
  const currentById = new Map(currentConfigs.map((config) => [config.id, config]));
  return nextConfigs.map((config) => {
    const current = currentById.get(config.id);
    if (!current) {
      return config;
    }

    return applyNativeToolCallingToProviderConfig({
      ...config,
      hasStoredApiKey: config.hasStoredApiKey || current.hasStoredApiKey,
      apiKey: current.apiKeyLoaded ? current.apiKey : config.apiKey,
      apiKeyLoaded: current.apiKeyLoaded || config.apiKeyLoaded || !!config.apiKey,
    });
  });
};

const normalizeDbProviderConfig = (config: tauriIpc.DbProviderConfig): ProviderConfig => {
  const normalized = {
    id: config.id,
    name: config.name,
    providerType: config.provider_type,
    baseUrl: config.base_url,
    apiKey: undefined,
    hasStoredApiKey: config.has_stored_api_key,
    apiKeyLoaded: false,
    isEnabled: config.is_enabled || config.has_stored_api_key,
    isLocal: config.is_local,
    authStatus:
      (config.auth_status as ProviderConfig['authStatus']) ??
      (config.provider_type === 'chatgpt'
        ? 'unauthenticated'
        : config.provider_type === 'copilot'
          ? 'login_required'
          : undefined),
    authSource: config.auth_source ?? undefined,
    planType: config.plan_type ?? undefined,
    accountLabel: config.account_label ?? undefined,
    tokenExpiresAt: config.token_expires_at ?? undefined,
  } satisfies ProviderConfig;

  return applyNativeToolCallingToProviderConfig({
    ...normalized,
    isEnabled: normalized.isEnabled || providerHasAuthSession(normalized),
  });
};

const toProviderStatus = (
  config: ProviderConfig,
  connectionStatus: 'online' | 'offline' | 'checking' | undefined = undefined
): AIProvider['status'] => {
  if (isLinkedProviderType(config.providerType)) {
    return providerHasAuthSession(config) ? 'online' : 'offline';
  }

  return connectionStatus === 'online' ? 'online' : 'offline';
};

const toAIProvider = (
  config: ProviderConfig,
  connectionStatus: 'online' | 'offline' | 'checking' | undefined = undefined
): AIProvider =>
  applyNativeToolCallingToProvider(
    {
      id: config.id,
      name: config.name,
      status: toProviderStatus(config, connectionStatus),
      baseUrl: config.baseUrl,
      isLocal: config.isLocal,
      isEnabled: config.isEnabled,
    },
    config.providerType
  );

const normalizeCreatedProviderConfig = (
  config: tauriIpc.DbProviderConfig,
  apiKey?: string
): ProviderConfig => {
  const trimmedApiKey = apiKey?.trim();
  return applyNativeToolCallingToProviderConfig({
    ...normalizeDbProviderConfig(config),
    apiKey: trimmedApiKey ? apiKey : undefined,
    apiKeyLoaded: !!trimmedApiKey,
  });
};

export type ProviderReachabilityStatus =
  | 'unknown'
  | 'checking'
  | 'reachable'
  | 'unreachable'
  | 'probe_unsupported';

export type ProviderReachabilityVerifiedBy =
  | 'models_endpoint'
  | 'chat_completions_probe'
  | 'chat_completion_runtime'
  | 'linked_auth';

export interface ProviderReachabilityRecord {
  status: ProviderReachabilityStatus;
  lastVerifiedAt?: string;
  lastVerifiedBy?: ProviderReachabilityVerifiedBy;
  lastError?: string;
  modelIdUsed?: string;
}

export interface ProviderConnectionTestResult {
  success: boolean;
  message: string;
  status: ProviderReachabilityStatus;
  source?: ProviderReachabilityVerifiedBy;
  modelIdUsed?: string;
}

const toLegacyConnectionStatus = (
  status: ProviderReachabilityStatus
): 'online' | 'offline' | 'checking' | undefined => {
  if (status === 'reachable') return 'online';
  if (status === 'unreachable') return 'offline';
  if (status === 'checking') return 'checking';
  return undefined;
};

const omitRuntimeStateKey = <T extends Record<string, unknown>>(input: T, providerId: string): T => {
  const { [providerId]: _removed, ...rest } = input;
  return rest as T;
};

const buildReachabilityRecord = (params: {
  status: ProviderReachabilityStatus;
  lastVerifiedBy?: ProviderReachabilityVerifiedBy;
  lastError?: string;
  modelIdUsed?: string;
}): ProviderReachabilityRecord => ({
  status: params.status,
  lastVerifiedAt:
    params.status === 'checking' || params.status === 'unknown'
      ? undefined
      : new Date().toISOString(),
  lastVerifiedBy: params.lastVerifiedBy,
  lastError: params.lastError,
  modelIdUsed: params.modelIdUsed,
});

const applyReachabilityState = <
  T extends Pick<ProviderStore, 'providerReachabilityById' | 'connectionStatus' | 'providers'>
>(
  state: T,
  providerId: string,
  next: ProviderReachabilityRecord | undefined
): Pick<ProviderStore, 'providerReachabilityById' | 'connectionStatus' | 'providers'> => {
  const providerReachabilityById = next
    ? { ...state.providerReachabilityById, [providerId]: next }
    : omitRuntimeStateKey(state.providerReachabilityById, providerId);
  const legacyStatus = next ? toLegacyConnectionStatus(next.status) : undefined;
  const connectionStatus = legacyStatus
    ? { ...state.connectionStatus, [providerId]: legacyStatus }
    : omitRuntimeStateKey(state.connectionStatus, providerId);

  return {
    providerReachabilityById,
    connectionStatus,
    providers: state.providers.map((provider) =>
      provider.id === providerId
        ? {
            ...provider,
            status: next?.status === 'reachable' ? 'online' : 'offline',
          }
        : provider
    ),
  };
};

const withReachabilityRecord = <
  T extends Pick<ProviderStore, 'providerReachabilityById' | 'connectionStatus' | 'providers'>
>(
  state: T,
  providerId: string,
  params: Parameters<typeof buildReachabilityRecord>[0]
): Pick<ProviderStore, 'providerReachabilityById' | 'connectionStatus' | 'providers'> =>
  applyReachabilityState(state, providerId, buildReachabilityRecord(params));

const clearProviderReachability = <
  T extends Pick<ProviderStore, 'providerReachabilityById' | 'connectionStatus' | 'providers'>
>(
  state: T,
  providerId: string
): Pick<ProviderStore, 'providerReachabilityById' | 'connectionStatus' | 'providers'> =>
  applyReachabilityState(state, providerId, undefined);

const invalidateRuntimeProviderReachability = <
  T extends Pick<ProviderStore, 'providerReachabilityById' | 'connectionStatus' | 'providers'>
>(
  state: T,
  providerId: string,
  providerType?: string | null
): Partial<Pick<ProviderStore, 'providerReachabilityById' | 'connectionStatus' | 'providers'>> =>
  isLinkedProviderType(providerType) ? {} : clearProviderReachability(state, providerId);

const getReachabilityProbeModels = (params: {
  providerId: string;
  selectedProviderId: string | null;
  selectedModelId: string | null;
  modelsByProvider: Record<string, AIModel[]>;
}): { preferredModelId: string | null; modelIds: string[] } => {
  const models = (params.modelsByProvider[params.providerId] || []).filter(
    (model) => model.isEnabled !== false
  );
  const preferredModelId =
    params.selectedProviderId === params.providerId ? params.selectedModelId : null;
  const modelIds = models
    .map((model) => model.id)
    .filter((modelId) => modelId !== preferredModelId);

  return { preferredModelId, modelIds };
};

const getErrorMessage = (error: unknown, fallback: string): string => {
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }

  if (typeof error === 'string' && error.trim()) {
    return error;
  }

  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) {
      return message;
    }
  }

  return fallback;
};

const createRequestId = () => {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }
  return `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
};

interface ProviderAuthErrorState {
  code: string;
  message: string;
}

interface CopilotDownloadState {
  requestId: string;
  phase: string;
  message: string;
  downloadedBytes: number;
  totalBytes: number | null;
}

interface CopilotAuthState {
  requestId: string;
  phase: string;
  message: string;
  verificationUrl: string | null;
  userCode: string | null;
}

const isCopilotConnected = (status?: tauriIpc.CopilotStatusDto | null): boolean =>
  !!status && status.runtime_status === 'ready' && status.auth_status === 'connected';

const getCopilotStatusMessage = (status: tauriIpc.CopilotStatusDto): string => {
  if (status.runtime_status === 'downloading') {
    return status.status_message || 'Downloading GitHub Copilot runtime...';
  }

  if (status.runtime_status === 'missing') {
    return 'GitHub Copilot is not installed in Macro yet.';
  }

  if (status.runtime_status === 'update_required') {
    return (
      status.error_message ||
      `GitHub Copilot needs a compatible ${status.min_cli_version}+ runtime before it can connect.`
    );
  }

  if (status.runtime_status === 'error') {
    return (
      status.error_message ||
      status.status_message ||
      'GitHub Copilot runtime is unavailable right now.'
    );
  }

  if (status.auth_status === 'connected') {
    return `GitHub Copilot connected${status.account_label ? ` (${status.account_label})` : ''}.`;
  }

  if (status.auth_status === 'login_required') {
    return 'Connect GitHub Copilot to finish setup.';
  }

  return (
    status.error_message ||
    status.status_message ||
    'GitHub Copilot is not available right now.'
  );
};

const getCopilotAuthError = (
  status: tauriIpc.CopilotStatusDto
): ProviderAuthErrorState | undefined => {
  if (
    status.auth_status === 'policy_blocked' ||
    status.auth_status === 'quota_or_auth_error' ||
    (status.auth_status === 'error' && status.runtime_status !== 'missing' && status.runtime_status !== 'update_required')
  ) {
    return {
      code: status.error_code || status.auth_status,
      message: getCopilotStatusMessage(status),
    };
  }

  if (status.runtime_status === 'error') {
    return {
      code: status.error_code || 'copilot_runtime_error',
      message: getCopilotStatusMessage(status),
    };
  }

  return undefined;
};

const applyCopilotStatusPatch = (
  state: ProviderStore,
  providerId: string,
  status: tauriIpc.CopilotStatusDto
): Partial<ProviderStore> => {
  const success = isCopilotConnected(status);
  const message = getCopilotStatusMessage(status);
  const authError = getCopilotAuthError(status);

  return {
    copilotStatusByProvider: {
      ...state.copilotStatusByProvider,
      [providerId]: status,
    },
    ...withReachabilityRecord(state, providerId, {
      status: success ? 'reachable' : 'unreachable',
      lastVerifiedBy: 'linked_auth',
      lastError: success ? undefined : message,
    }),
    authErrorsByProvider: {
      ...state.authErrorsByProvider,
      [providerId]: authError,
    },
    providerConfigs: state.providerConfigs.map((provider) =>
      provider.id === providerId
        ? applyNativeToolCallingToProviderConfig({
            ...provider,
            authStatus: status.auth_status as ProviderConfig['authStatus'],
            authSource: status.auth_source ?? undefined,
            accountLabel: status.account_label ?? undefined,
            isEnabled: success,
          })
        : provider
    ),
  };
};

type ModelScanResult =
  | { status: 'success' | 'cancelled'; models: AIModel[] }
  | { status: 'error'; message: string; fallback?: AIModel[] };

interface ProviderStore {
  // State
  providerConfigs: ProviderConfig[];
  initialProviderConfigStatus: 'pending' | 'ready' | 'error';
  providers: AIProvider[];
  modelsByProvider: Record<string, AIModel[]>;
  providerSettingsById: Record<string, ProviderSettings>;
  selectedProviderId: string | null;
  selectedModelId: string | null;
  selectedReasoningEffort: ReasoningEffort | null;
  isLoading: boolean;
  isLoadingModels: boolean;
  lastError: string | null;
  connectionStatus: Record<string, 'online' | 'offline' | 'checking'>;
  providerReachabilityById: Record<string, ProviderReachabilityRecord | undefined>;
  reasoningUnsupportedModelKeys: Record<string, boolean>;
  authErrorsByProvider: Record<string, ProviderAuthErrorState | undefined>;
  authRequestIdsByProvider: Record<string, string | undefined>;
  copilotStatusByProvider: Record<string, tauriIpc.CopilotStatusDto | undefined>;
  copilotDownloadStateByProvider: Record<string, CopilotDownloadState | undefined>;
  copilotAuthStateByProvider: Record<string, CopilotAuthState | undefined>;

  // Actions
  initialize: (lifecycle?: LifecycleContext, options?: { selectDefault?: boolean }) => Promise<void>;
  loadProviderConfigs: (options?: { throwOnError?: boolean; lifecycle?: LifecycleContext }) => Promise<void>;
  fetchModelsForProvider: (providerId: string) => Promise<AIModel[]>;
  loadProviderModels: (providerId: string, lifecycle?: LifecycleContext) => Promise<AIModel[]>;
  scanModelsForProvider: (providerId: string, lifecycle?: LifecycleContext) => Promise<AIModel[]>;
  scanModelsForProviderWithResult: (providerId: string, lifecycle?: LifecycleContext) => Promise<ModelScanResult>;
  refreshModelPickerCatalog: () => Promise<void>;
  refreshModelsForProviderIfNeeded: (
    providerId: string,
    reason: ProviderModelRefreshReason,
    lifecycle?: LifecycleContext
  ) => Promise<AIModel[]>;
  ensureSelectedModelContextMetadata: (
    providerId: string,
    modelId: string,
    reason: ProviderModelRefreshReason
  ) => Promise<AIModel[]>;
  refreshLoadedModelContextCatalog: (providerId?: string, lifecycle?: LifecycleContext) => Promise<void>;
  setProviderModelEnabled: (providerId: string, modelId: string, enabled: boolean) => Promise<void>;
  setAllProviderModelsEnabled: (providerId: string, enabled: boolean) => Promise<void>;
  addManualModel: (
    providerId: string,
    modelId: string,
    name: string,
    reasoning?: Pick<ReasoningCapability, 'reasoningEfforts' | 'defaultReasoningEffort'> | null,
  ) => Promise<void>;
  updateManualModel: (
    providerId: string,
    currentModelId: string,
    nextModelId: string,
    name: string,
    reasoning?: Pick<ReasoningCapability, 'reasoningEfforts' | 'defaultReasoningEffort'> | null,
  ) => Promise<void>;
  recordProviderModelContextOverflowLimit: (
    providerId: string,
    modelId: string,
    contextWindowTokens: number,
  ) => Promise<void>;
  resetProviderModelContextOverflowLimit: (
    providerId: string,
    modelId: string,
  ) => Promise<void>;
  setProviderModelContextWindowOverride: (
    providerId: string,
    modelId: string,
    contextWindowTokens: number | null,
  ) => Promise<void>;
  deleteManualModel: (providerId: string, modelId: string) => Promise<void>;
  loadProviderSettings: (providerId: string, lifecycle?: LifecycleContext) => Promise<ProviderSettings | null>;
  updateProviderSettings: (providerId: string, updates: Partial<ProviderSettings>) => Promise<void>;
  updateCopilotProvider: (
    providerId: string,
    updates: Partial<ProviderConfig>,
    copilotSendTimeoutMs: number,
  ) => Promise<void>;
  commitRestoredSelection: (
    selection: {
      providerId: string;
      modelId?: string | null;
      reasoningEffort?: ReasoningEffort | null;
    },
    options?: { isActive?: () => boolean; lifecycle?: LifecycleContext }
  ) => Promise<{
    providerId: string;
    modelId: string;
    reasoningEffort: ReasoningEffort | null;
  } | null>;
  commitCachedSelection: (selection: { providerId: string; modelId: string; reasoningEffort: ReasoningEffort | null }) => boolean;
  selectProvider: (providerId: string) => void;
  selectModel: (modelId: string) => void;
  selectProviderModel: (providerId: string, modelId: string) => void;
  selectReasoningEffort: (effort: ReasoningEffort | null) => void;
  getAvailableReasoningEfforts: (providerId?: string | null, modelId?: string | null) => ReasoningEffort[];
  selectedSupportsReasoningEffort: () => boolean;
  markReasoningUnsupportedForModel: (providerId: string, modelId: string) => void;
  markReasoningEffortUnsupportedForModel: (
    providerId: string,
    modelId: string,
    effort: ReasoningEffort,
  ) => void;
  cycleProvider: () => void;
  cycleModel: () => void;

  // Provider Config CRUD
  resolveProviderApiKey: (providerId: string, options?: { forceRefresh?: boolean }) => Promise<string | undefined>;
  updateProviderConfig: (id: string, updates: Partial<ProviderConfig>) => Promise<void>;
  createProviderConfig: (
    config: Omit<ProviderConfig, 'id' | 'hasStoredApiKey' | 'apiKeyLoaded' | 'isEnabled'>
  ) => Promise<void>;
  deleteProviderConfig: (id: string) => Promise<void>;
  startChatGptAuth: (providerId?: string) => Promise<void>;
  cancelChatGptAuth: (providerId: string) => Promise<void>;
  startCopilotRuntimeDownload: (providerId?: string) => Promise<void>;
  cancelCopilotRuntimeDownload: (providerId: string) => Promise<void>;
  startCopilotAuth: (providerId?: string) => Promise<void>;
  cancelCopilotAuth: (providerId: string) => Promise<void>;
  disconnectProviderAuth: (providerId: string) => Promise<ProviderConfig>;
  testConnection: (providerId: string, lifecycle?: LifecycleContext) => Promise<ProviderConnectionTestResult>;
  markProviderReachable: (providerId: string, options?: { modelId?: string | null }) => void;
  supportsNativeToolCalling: (providerId?: string | null, modelId?: string | null) => boolean;
  selectedSupportsNativeToolCalling: () => boolean;
}

// Pending UI listener acquisitions are separate from the provider's durable auth generation.
const providerListenerWaiters = new Map<string, () => void>();

export const useProviderStore = create<ProviderStore>((set, get) => ({
  providerConfigs: [],
  initialProviderConfigStatus: 'pending',
  providers: [],
  modelsByProvider: {},
  providerSettingsById: {},
  selectedProviderId: null,
  selectedModelId: null,
  selectedReasoningEffort: null,
  isLoading: false,
  isLoadingModels: false,
  lastError: null,
  connectionStatus: {},
  providerReachabilityById: {},
  reasoningUnsupportedModelKeys: {},
  authErrorsByProvider: {},
  authRequestIdsByProvider: {},
  copilotStatusByProvider: {},
  copilotDownloadStateByProvider: {},
  copilotAuthStateByProvider: {},

  supportsNativeToolCalling: (providerId?: string | null, modelId?: string | null) => {
    if (!providerId) return false;

    const state = get();
    const providerConfig = state.providerConfigs.find((provider) => provider.id === providerId);
    if (!providerConfig?.nativeToolCalling) {
      return false;
    }

    if (!modelId) {
      return true;
    }

    const model = (state.modelsByProvider[providerId] || []).find((entry) => entry.id === modelId);
    return model ? model.nativeToolCalling !== false : true;
  },

  selectedSupportsNativeToolCalling: () => {
    const state = get();
    return state.supportsNativeToolCalling(state.selectedProviderId, state.selectedModelId);
  },

  markProviderReachable: (providerId: string, options?: { modelId?: string | null }) => {
    const provider = get().providerConfigs.find((entry) => entry.id === providerId);
    if (!provider || isLinkedProviderType(provider.providerType)) {
      return;
    }

    set((state) => ({
      ...withReachabilityRecord(state, providerId, {
        status: 'reachable',
        lastVerifiedBy: 'chat_completion_runtime',
        modelIdUsed: options?.modelId ?? undefined,
      }),
    }));
  },

  getAvailableReasoningEfforts: (providerId?: string | null, modelId?: string | null) => {
    const state = get();
    if (!providerId || !modelId) return [];
    const model = (state.modelsByProvider[providerId] || []).find((entry) => entry.id === modelId);
    return getModelReasoningEfforts(model, {
      unsupported: state.reasoningUnsupportedModelKeys,
      providerId,
    });
  },

  selectedSupportsReasoningEffort: () => {
    const state = get();
    return state.getAvailableReasoningEfforts(state.selectedProviderId, state.selectedModelId).length > 0;
  },

  refreshModelPickerCatalog: async () => {
    const { providerConfigs, refreshModelsForProviderIfNeeded } = get();
    // A scan shared with bootstrap can be cancelled by its owner.
    await Promise.allSettled(providerConfigs
      .filter(provider => provider.isEnabled && providerHasCredentials(provider) && (
        isLinkedProviderType(provider.providerType) || provider.isLocal || (provider.apiKeyLoaded && provider.apiKey)
      ))
      .map(provider => refreshModelsForProviderIfNeeded(provider.id, 'model_picker')));
  },

  refreshModelsForProviderIfNeeded: async (providerId, reason, lifecycle) => {
    lifecycle?.assertActive();
    const provider = get().providerConfigs.find((candidate) => candidate.id === providerId);
    if (!provider || !providerHasCredentials(provider)) {
      devLogger.debug('[providers] skipped model refresh: unavailable provider', {
        providerId,
        reason,
      });
      return get().modelsByProvider[providerId] || [];
    }

    if (isProviderTransportUnavailable(providerId)) return get().modelsByProvider[providerId] || [];
    const inFlight = modelRefreshInFlightByProviderId.get(providerId);
    if (inFlight) {
      devLogger.debug('[providers] reusing in-flight model refresh', {
        providerId,
        reason,
      });
      return inFlight;
    }

    const now = Date.now();
    const lastStartedAt = lastModelRefreshStartedAtByProviderId.get(providerId) ?? 0;
    if (
      reason !== 'manual' &&
      lastStartedAt > 0 &&
      now - lastStartedAt < MODEL_REFRESH_SELECTION_COOLDOWN_MS
    ) {
      devLogger.debug('[providers] skipped model refresh: cooldown', {
        providerId,
        reason,
        remainingMs: MODEL_REFRESH_SELECTION_COOLDOWN_MS - (now - lastStartedAt),
      });
      return get().modelsByProvider[providerId] || [];
    }

    lastModelRefreshStartedAtByProviderId.set(providerId, now);
    devLogger.debug('[providers] refreshing models', { providerId, reason });
    const refreshPromise: Promise<AIModel[]> = get()
      .scanModelsForProvider(providerId, lifecycle)
      .catch((error) => {
        lifecycle?.assertActive();
        devLogger.warn('[providers] model refresh failed', {
          providerId,
          reason,
          error: error instanceof Error ? error.message : String(error),
        });
        return get().modelsByProvider[providerId] || [];
      })
      .finally(() => {
        if (modelRefreshInFlightByProviderId.get(providerId) === refreshPromise) {
          modelRefreshInFlightByProviderId.delete(providerId);
        }
      });

    modelRefreshInFlightByProviderId.set(providerId, refreshPromise);
    return refreshPromise;
  },

  ensureSelectedModelContextMetadata: async (providerId, modelId, reason) => {
    const provider = get().providerConfigs.find((candidate) => candidate.id === providerId);
    const model = (get().modelsByProvider[providerId] || []).find(
      (candidate) => candidate.id === modelId,
    );

    if (!provider || !providerHasCredentials(provider)) {
      return get().modelsByProvider[providerId] || [];
    }
    if (!shouldRefreshModelContextMetadata(model)) {
      return get().modelsByProvider[providerId] || [];
    }

    return get().refreshModelsForProviderIfNeeded(providerId, reason);
  },

  refreshLoadedModelContextCatalog: async (providerId?: string, lifecycle?: LifecycleContext) => {
    lifecycle?.assertActive();
    await refreshModelContextCatalog();
    lifecycle?.assertActive();

    const state = get();
    const providerIds = providerId
      ? [providerId]
      : Object.keys(state.modelsByProvider);
    const nextModelsByProvider = { ...state.modelsByProvider };
    const changedModelsByProvider: Record<string, AIModel[]> = {};

    for (const currentProviderId of providerIds) {
      if (isProviderTransportUnavailable(currentProviderId)) continue;
      const models = state.modelsByProvider[currentProviderId] || [];
      if (models.length === 0) continue;

      const providerConfig = state.providerConfigs.find(
        (provider) => provider.id === currentProviderId,
      );
      const enriched = models.map((model) =>
        enrichModelWithCatalogContextLimits(
          model,
          {
            providerType: providerConfig?.providerType,
            providerId: currentProviderId,
            baseUrl: providerConfig?.baseUrl,
          },
          { refreshCatalogSource: true },
        ),
      );
      const changed = enriched.filter((model, index) =>
        modelContextFieldsChanged(models[index] ?? model, model),
      );
      if (changed.length === 0) continue;

      nextModelsByProvider[currentProviderId] = sortModelsByName(enriched);
      changedModelsByProvider[currentProviderId] = changed;
    }

    if (Object.keys(changedModelsByProvider).length === 0) {
      return;
    }

    set({ modelsByProvider: nextModelsByProvider });

    if (!tauriIpc.isTauriAvailable()) {
      return;
    }

    const writes = await Promise.allSettled(
      Object.entries(changedModelsByProvider).map(
        async ([currentProviderId, changedModels]) => {
          lifecycle?.assertActive();
          const reliableCatalogModels = changedModels.filter(
            (model) => !model.isManual && model.contextWindowSource === 'models_dev',
          );
          if (reliableCatalogModels.length === 0) return;
          await persistProviderModelsIfCurrent(
            currentProviderId,
            reliableCatalogModels.map(toDbProviderModelInput),
            lifecycle,
          );
          lifecycle?.assertActive();
        },
      ),
    );
    lifecycle?.assertActive();
    const failure = writes.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  },

  initialize: async (lifecycle, options) => {
    lifecycle?.assertActive();
    const { loadProviderConfigs, loadProviderModels, testConnection } = get();
    if (ipcIsTauriAvailable()) {
      try {
        await tauriIpc.aiProvisionMacroAi();
        lifecycle?.assertActive();
      } catch (error) {
        lifecycle?.assertActive();
        devLogger.warn('[macro-ai] automatic activation is unavailable', {
          error: getErrorMessage(error, 'Unknown activation error'),
        });
      }
    }
    await loadProviderConfigs({ lifecycle });
    lifecycle?.assertActive();

    const { providerConfigs, selectedProviderId } = get();

    const connectivityChecks: Array<Promise<unknown>> = [];

    try {
      for (const provider of providerConfigs) {
        await loadProviderModels(provider.id, lifecycle);
        lifecycle?.assertActive();
        // The demo supplies local models without a live provider endpoint.
        if (isDemoBuild) continue;
        const models = get().modelsByProvider[provider.id] || [];

        if (provider.id === selectedProviderId) {
          connectivityChecks.push(get().refreshModelsForProviderIfNeeded(provider.id, 'boot', lifecycle).catch(() => undefined));
          continue;
        }

        if (provider.providerType === 'copilot') {
          connectivityChecks.push(testConnection(provider.id, lifecycle).catch(() => undefined));
          continue;
        }

        if (!providerHasCredentials(provider)) {
          continue;
        }

        // Avoid secret reveals on boot for API-key and ChatGPT providers.
        if (!provider.isLocal) {
          continue;
        }

        connectivityChecks.push(
          (models.length === 0
            ? get().refreshModelsForProviderIfNeeded(provider.id, 'boot', lifecycle)
            : testConnection(provider.id, lifecycle)).catch(() => undefined)
        );
      }
    } finally {
      await Promise.allSettled(connectivityChecks);
      lifecycle?.assertActive();
    }

    if (options?.selectDefault !== false && !get().selectedProviderId) {
      await get().commitRestoredSelection({
        providerId: MACRO_AI_PROVIDER_ID,
        modelId: MACRO_AI_DEFAULT_MODEL_ID,
        reasoningEffort: null,
      }, { lifecycle });
      lifecycle?.assertActive();
    }
  },

  resolveProviderApiKey: async (providerId: string, options?: { forceRefresh?: boolean }) => {
    if (isProviderTransportUnavailable(providerId)) {
      throw new Error('Provider configuration is unavailable. Reload providers and retry.');
    }
    const config = get().providerConfigs.find((provider) => provider.id === providerId);
    if (!config) {
      throw new Error('Provider not found');
    }

    if (isLinkedProviderType(config.providerType) || config.isLocal) {
      return undefined;
    }

    if (!options?.forceRefresh && config.apiKeyLoaded) {
      return config.apiKey?.trim() ? config.apiKey : undefined;
    }

    if (!ipcIsTauriAvailable()) {
      return config.apiKey?.trim() ? config.apiKey : undefined;
    }

    const generation = providerModelScanGenerationById.get(providerId) ?? 0;
    try {
      const apiKey = (await ipcRevealProviderApiKey(providerId)) || undefined;
      const currentConfig = get().providerConfigs.find((provider) => provider.id === providerId);
      if (
        (providerModelScanGenerationById.get(providerId) ?? 0) !== generation ||
        !currentConfig ||
        currentConfig.providerType !== config.providerType ||
        currentConfig.baseUrl !== config.baseUrl ||
        currentConfig.isLocal !== config.isLocal
      ) {
        throw new Error('Provider configuration changed while accessing its API key. Retry the request.');
      }
      set((state) => ({
        providerConfigs: state.providerConfigs.map((provider) =>
          provider.id === providerId
            ? applyNativeToolCallingToProviderConfig({
                ...provider,
                apiKey,
                hasStoredApiKey: !!apiKey,
                apiKeyLoaded: true,
              })
            : provider
        ),
      }));
      return apiKey?.trim() ? apiKey : undefined;
    } catch (error) {
      const message = getErrorMessage(error, 'Failed to access the stored API key.');
      set({ lastError: message });
      throw new Error(message);
    }
  },

  loadProviderConfigs: async (options) => {
    const lifecycle = options?.lifecycle;
    lifecycle?.assertActive();
    const hydrationVersion = providerConfigMutationVersion;
    const requestVersion = ++providerConfigLoadVersion;
    const isCurrent = () => hydrationVersion === providerConfigMutationVersion && requestVersion === providerConfigLoadVersion;
    set({ isLoading: true, lastError: null });

    try {
      if (ipcIsTauriAvailable()) {
        const configs = await ipcListProviderConfigs();
        lifecycle?.assertActive();
        if (!isCurrent()) {
          if (requestVersion === providerConfigLoadVersion) set({ isLoading: false });
          return;
        }
        const normalizedConfigs: ProviderConfig[] = configs.map(normalizeDbProviderConfig);
        const mergedProviderConfigs = await mergeLocalProviderConfig(normalizedConfigs);
        lifecycle?.assertActive();
        if (!isCurrent()) {
          if (requestVersion === providerConfigLoadVersion) set({ isLoading: false });
          return;
        }
        // A failed catalog cleanup may have left rows belonging to the previous
        // endpoint. Recover both the configuration and its cache before reuse.
        const reloadedProviderIds = mergedProviderConfigs
          .filter((provider) => providerConfigsNeedingReload.has(provider.id))
          .map((provider) => provider.id);
        for (const providerId of reloadedProviderIds) {
          await tauriIpc.upsertProviderModels({ providerId, models: [], replaceDiscovered: true });
          lifecycle?.assertActive();
        }
        if (!isCurrent()) {
          if (requestVersion === providerConfigLoadVersion) set({ isLoading: false });
          return;
        }
        for (const providerId of reloadedProviderIds) providerConfigsNeedingReload.delete(providerId);
        const providerConfigs = mergeRuntimeProviderConfigState(
          mergedProviderConfigs,
          get().providerConfigs
        );
        const currentSelectedProviderId = get().selectedProviderId;
        const currentSelectedModelId = get().selectedModelId;
        const currentSelectedProvider = providerConfigs.find(
          (provider) => provider.id === currentSelectedProviderId
        );
        const nextSelectedProviderId =
          currentSelectedProvider && providerHasCredentials(currentSelectedProvider)
            ? currentSelectedProvider.id
            : null;
        const nextSelectedModelId =
          nextSelectedProviderId === currentSelectedProviderId
            ? currentSelectedModelId
            : null;
        const nextSelectedReasoningEffort = resolveSelectedReasoningEffort({
          providerId: nextSelectedProviderId,
          modelId: nextSelectedModelId,
          modelsByProvider: get().modelsByProvider,
          unsupported: get().reasoningUnsupportedModelKeys,
          requested:
            nextSelectedProviderId === currentSelectedProviderId
              ? get().selectedReasoningEffort
              : null,
        });

        const providers: AIProvider[] = providerConfigs.map((config) =>
          toAIProvider(config, get().connectionStatus[config.id])
        );

        set({
          providerConfigs,
          initialProviderConfigStatus: 'ready',
          providers,
          isLoading: false,
          selectedProviderId: nextSelectedProviderId,
          selectedModelId: nextSelectedModelId,
          selectedReasoningEffort: nextSelectedReasoningEffort,
        });

        for (const provider of providerConfigs) {
          await get().loadProviderSettings(provider.id, lifecycle);
          lifecycle?.assertActive();
        }
      } else {
        set({
          providerConfigs: [],
          providers: [],
          isLoading: false,
          selectedProviderId: null,
          selectedModelId: null,
          selectedReasoningEffort: null,
        });
        throw new Error(PROVIDER_CONFIGURATION_REQUIRES_DESKTOP_IPC);
      }
    } catch (error) {
      lifecycle?.assertActive();
      if (!isCurrent()) return;
      const message = error instanceof Error ? error.message : 'Failed to load providers';
      set((state) => ({
        isLoading: false,
        lastError: message,
        initialProviderConfigStatus: state.initialProviderConfigStatus === 'ready' ? 'ready' : 'error',
      }));
      if (options?.throwOnError) throw error;
    }
  },

  fetchModelsForProvider: async (providerId: string) => {
    const { loadProviderModels } = get();
    return loadProviderModels(providerId);
  },

  loadProviderModels: async (providerId: string, lifecycle?: LifecycleContext) => {
    lifecycle?.assertActive();
    if (isProviderTransportUnavailable(providerId)) return get().modelsByProvider[providerId] || [];
    const generation = providerModelScanGenerationById.get(providerId) ?? 0;
    const preferenceVersion = providerModelPreferenceVersionById.get(providerId) ?? 0;
    const { modelsByProvider, providerConfigs } = get();
    const providerConfig = providerConfigs.find((provider) => provider.id === providerId);
    const isCurrent = () => {
      const current = get().providerConfigs.find((provider) => provider.id === providerId);
      return !isProviderTransportUnavailable(providerId) &&
        (providerModelScanGenerationById.get(providerId) ?? 0) === generation &&
        (providerModelPreferenceVersionById.get(providerId) ?? 0) === preferenceVersion &&
        current?.providerType === providerConfig?.providerType &&
        current?.baseUrl === providerConfig?.baseUrl &&
        current?.isLocal === providerConfig?.isLocal;
    };
    const providerType = providerConfig?.providerType;
    if (ipcIsTauriAvailable()) {
      const finishLoading = beginProviderModelRead(providerId, (isLoadingModels) => set({ isLoadingModels }));
      try {
        void refreshModelContextCatalog();
        const models = await ipcListProviderModels(providerId);
        lifecycle?.assertActive();
        if (!isCurrent()) return get().modelsByProvider[providerId] || [];
        const normalized = enrichModelsWithCatalogContextLimits(
          models.map((model) => normalizeDbModel(model, providerType)),
          {
            providerType,
            providerId,
            baseUrl: providerConfig?.baseUrl,
          },
        );
        const currentSelectedModelId = get().selectedModelId;
        const candidateSelectedModelId =
          currentSelectedModelId == null
            ? null
            : normalized.some((m) => m.id === currentSelectedModelId && m.isEnabled !== false)
              ? currentSelectedModelId
              : getFirstEnabledModelId(normalized);
        const selectedReasoningEffort = resolveSelectedReasoningEffort({
          providerId,
          modelId: candidateSelectedModelId,
          modelsByProvider: {
            ...get().modelsByProvider,
            [providerId]: normalized,
          },
          unsupported: get().reasoningUnsupportedModelKeys,
          requested: get().selectedReasoningEffort,
        });
        set((state) => ({
          modelsByProvider: { ...state.modelsByProvider, [providerId]: normalized },
          ...(state.selectedProviderId === providerId ? { selectedReasoningEffort } : {}),
        }));
        // Local model restoration uses the persisted limits immediately. Refreshing
        // the external catalogue must not hold the conversation's read lifecycle.
        void get().refreshLoadedModelContextCatalog(providerId, lifecycle).catch((error: unknown) => {
          if (!isCurrent()) return;
          devLogger.warn('Failed to refresh model context catalogue', error);
        });

        const { selectedProviderId, selectedModelId } = get();
        if (selectedProviderId === providerId && selectedModelId) {
          const selectedExists = normalized.some((m) => m.id === selectedModelId && m.isEnabled !== false);
          if (!selectedExists) {
            const nextSelectedModelId = getFirstEnabledModelId(normalized);
            set({
              selectedModelId: nextSelectedModelId,
              selectedReasoningEffort: resolveSelectedReasoningEffort({
                providerId,
                modelId: nextSelectedModelId,
                modelsByProvider: { ...get().modelsByProvider, [providerId]: normalized },
                unsupported: get().reasoningUnsupportedModelKeys,
                requested: get().selectedReasoningEffort,
              }),
            });
          }
        }

        return normalized;
      } catch (error) {
        lifecycle?.assertActive();
        if (!isCurrent()) return get().modelsByProvider[providerId] || [];
        const message = getErrorMessage(error, 'Failed to load models');
        if (providerType === 'chatgpt') {
          // A failed read cannot establish discovery provenance. Preserve only
          // explicit manual choices until the native projection can be reloaded.
          const manualModels = (get().modelsByProvider[providerId] || []).filter((model) => model.isManual);
          set((state) => {
            const selectedModelId = manualModels.some((model) => model.id === state.selectedModelId && model.isEnabled !== false)
              ? state.selectedModelId : getFirstEnabledModelId(manualModels);
            return {
              lastError: message,
              modelsByProvider: { ...state.modelsByProvider, [providerId]: manualModels },
              ...(state.selectedProviderId === providerId ? {
                selectedModelId,
                selectedReasoningEffort: resolveSelectedReasoningEffort({
                  providerId, modelId: selectedModelId,
                  modelsByProvider: { ...state.modelsByProvider, [providerId]: manualModels },
                  unsupported: state.reasoningUnsupportedModelKeys,
                  requested: state.selectedReasoningEffort,
                }),
              } : {}),
            };
          });
          return manualModels;
        }
        set({ lastError: message });
        return modelsByProvider[providerId] || [];
      } finally {
        finishLoading();
      }
    }

    return modelsByProvider[providerId] || [];
  },

  scanModelsForProvider: async (providerId, lifecycle) => {
    // Background callers rely on cached endpoint models and linked sync rejections.
    const result = await get().scanModelsForProviderWithResult(providerId, lifecycle);
    if (result.status !== 'error') return result.models;
    if (result.fallback) return result.fallback;
    throw new Error(result.message);
  },

  scanModelsForProviderWithResult: async (providerId, lifecycle): Promise<ModelScanResult> => {
    const cancelled = (): ModelScanResult => ({
      status: 'cancelled',
      models: get().modelsByProvider[providerId] || [],
    });
    lifecycle?.assertActive();
    if (isProviderTransportUnavailable(providerId)) return cancelled();
    const scanGeneration = providerModelScanGenerationById.get(providerId) ?? 0;
    const preferenceVersion = providerModelPreferenceVersionById.get(providerId) ?? 0;
    const isCurrentScan = () =>
      (lifecycle?.isActive() ?? true) &&
      (providerModelScanGenerationById.get(providerId) ?? 0) === scanGeneration &&
      (providerModelPreferenceVersionById.get(providerId) ?? 0) === preferenceVersion;
    const { providerConfigs, modelsByProvider, resolveProviderApiKey } = get();
    const config = providerConfigs.find((c) => c.id === providerId);

    if (!config) {
      return cancelled();
    }

    const beginScan = () => {
      const previousReachability = get().providerReachabilityById[providerId];
      const checking = buildReachabilityRecord({
        status: 'checking',
        lastVerifiedBy: isLinkedProviderType(config.providerType) ? 'linked_auth' : undefined,
      });
      set((state) => applyReachabilityState(state, providerId, checking));
      return beginProviderModelRead(providerId, (isLoadingModels) => set({ isLoadingModels }), () => {
        if ((providerModelPreferenceVersionById.get(providerId) ?? 0) === preferenceVersion ||
          (providerModelScanGenerationById.get(providerId) ?? 0) !== scanGeneration) return;
        // Restore only this scan's checking state; a newer probe owns its own record.
        set((state) => state.providerReachabilityById[providerId] === checking
          ? applyReachabilityState(state, providerId,
            previousReachability?.status === 'checking' ? undefined : previousReachability)
          : {});
      });
    };

    if (isLinkedProviderType(config.providerType)) {
      const copilotStatus =
        config.providerType === 'copilot' ? get().copilotStatusByProvider[providerId] : undefined;
      const hasLinkedSession =
        config.providerType === 'copilot'
          ? isCopilotConnected(copilotStatus) || providerHasAuthSession(config)
          : providerHasAuthSession(config);

      if (!hasLinkedSession) {
        return cancelled();
      }

      const finishLoading = beginScan();

      try {
        void refreshModelContextCatalog();
        let updated = tauriIpc.isTauriAvailable()
          ? await enqueueProviderModelPersistence(providerId, async () => {
            lifecycle?.assertActive();
              if (!isCurrentScan()) {
                return null;
              }
              return tauriIpc.aiSyncProviderModels(providerId);
            })
          : [];
        lifecycle?.assertActive();
        if (!updated || !isCurrentScan()) {
          return cancelled();
        }
        if (config.providerType === 'chatgpt' && tauriIpc.isTauriAvailable()) {
          // Include configured manual models and preference overlays in both a
          // fresh discovery and a verified fallback, using the same read contract.
          updated = await ipcListProviderModels(providerId);
          lifecycle?.assertActive();
          if (!isCurrentScan()) return cancelled();
        }
        let normalized = enrichModelsWithCatalogContextLimits(
          updated.map((model) => normalizeDbModel(model, config.providerType)),
          {
            providerType: config.providerType,
            providerId,
            baseUrl: config.baseUrl,
          },
        );
        if (tauriIpc.isTauriAvailable()) {
          const catalogEnrichments = normalized.filter(
            (model) => !model.isManual && model.contextWindowSource === 'models_dev',
          );
          if (catalogEnrichments.length > 0) {
            const persisted = await enqueueProviderModelPersistence(providerId, async () => {
              lifecycle?.assertActive();
              if (!isCurrentScan()) {
                return null;
              }
              return tauriIpc.upsertProviderModels({
                providerId,
                models: catalogEnrichments.map(toDbProviderModelInput),
              });
            });
            lifecycle?.assertActive();
            if (!persisted || !isCurrentScan()) {
              return cancelled();
            }
            normalized = enrichModelsWithCatalogContextLimits(
              persisted.map((model) => normalizeDbModel(model, config.providerType)),
              {
                providerType: config.providerType,
                providerId,
                baseUrl: config.baseUrl,
              },
            );
          }
        }
        const currentSelectedModelId = get().selectedModelId;
        const candidateSelectedModelId =
          currentSelectedModelId == null
            ? null
            : normalized.some((m) => m.id === currentSelectedModelId && m.isEnabled !== false)
              ? currentSelectedModelId
              : getFirstEnabledModelId(normalized);
        const nextSelectedReasoningEffort = resolveSelectedReasoningEffort({
          providerId,
          modelId: candidateSelectedModelId,
          modelsByProvider: {
            ...get().modelsByProvider,
            [providerId]: normalized,
          },
          unsupported: get().reasoningUnsupportedModelKeys,
          requested: get().selectedReasoningEffort,
        });
        set((state) => ({
          lastError: null,
          modelsByProvider: { ...state.modelsByProvider, [providerId]: normalized },
          ...withReachabilityRecord(state, providerId, {
            status: 'reachable',
            lastVerifiedBy: 'linked_auth',
          }),
          ...(state.selectedProviderId === providerId ? { selectedReasoningEffort: nextSelectedReasoningEffort } : {}),
        }));
        await get().refreshLoadedModelContextCatalog(providerId, lifecycle);
        lifecycle?.assertActive();
        if (!isCurrentScan()) return cancelled();

        const { selectedProviderId, selectedModelId } = get();
        if (selectedProviderId === providerId && selectedModelId) {
          const selectedExists = normalized.some((m) => m.id === selectedModelId && m.isEnabled !== false);
          if (!selectedExists) {
            const nextSelectedModelId = getFirstEnabledModelId(normalized);
            set({
              selectedModelId: nextSelectedModelId,
              selectedReasoningEffort: resolveSelectedReasoningEffort({
                providerId,
                modelId: nextSelectedModelId,
                modelsByProvider: { ...get().modelsByProvider, [providerId]: normalized },
                unsupported: get().reasoningUnsupportedModelKeys,
                requested: get().selectedReasoningEffort,
              }),
            });
          }
        }

        return { status: 'success', models: normalized };
      } catch (error) {
        lifecycle?.assertActive();
        if (!isCurrentScan()) {
          return cancelled();
        }
        if (tauriIpc.isTauriAvailable()) {
          try {
            await get().loadProviderConfigs({ lifecycle });
            lifecycle?.assertActive();
          } catch {
            lifecycle?.assertActive();
            // Ignore provider metadata refresh failures after sync errors.
          }
        }

        if (!isCurrentScan()) return cancelled();

        if (config.providerType === 'chatgpt') {
          // Reconcile the selectable catalog with the native provenance check.
          // Stored rows and preferences remain intact for a later successful retry.
          await get().loadProviderModels(providerId, lifecycle);
          lifecycle?.assertActive();
          if (!isCurrentScan()) return cancelled();
        }
        const providerLabel = config.providerType === 'copilot' ? 'GitHub Copilot' : 'ChatGPT';
        const message = getErrorMessage(error, `Failed to sync ${providerLabel} models`);
        set((state) => ({
          ...withReachabilityRecord(state, providerId, {
            status: 'unreachable',
            lastVerifiedBy: 'linked_auth',
            lastError: message,
          }),
          lastError: message,
        }));
        return { status: 'error', message };
      } finally {
        finishLoading();
      }
    }

    const requiresApiKey = !config.isLocal;
    let apiKey: string | undefined;
    try {
      if (requiresApiKey) apiKey = await resolveProviderApiKey(providerId);
    } catch (error) {
      lifecycle?.assertActive();
      if (!isCurrentScan()) return cancelled();
      return { status: 'error', message: getErrorMessage(error, 'Failed to access provider API key') };
    }
    lifecycle?.assertActive();
    if (!isCurrentScan()) {
      return cancelled();
    }
    if (requiresApiKey && !apiKey) {
      return cancelled();
    }

    const finishLoading = beginScan();

    try {
      const { probeModelsEndpoint } = await import('../services/providerApi');
      lifecycle?.assertActive();
      if (!isCurrentScan()) return cancelled();
      const result = await probeModelsEndpoint({
        baseUrl: config.baseUrl,
        apiKey,
        providerId: config.providerType,
        providerType: config.providerType,
      });
      lifecycle?.assertActive();

      if (!isCurrentScan()) {
        return cancelled();
      }

      if (!result.success) {
        set((state) => ({
          ...withReachabilityRecord(state, providerId, {
            status: result.status,
            lastVerifiedBy: result.source,
            lastError: result.message,
            modelIdUsed: result.modelIdUsed,
          }),
          lastError: result.message,
        }));

        return { status: 'error', message: result.message, fallback: modelsByProvider[providerId] || [] };
      }

      if (tauriIpc.isTauriAvailable()) {
        void refreshModelContextCatalog();
        const updated = await enqueueProviderModelPersistence(providerId, async () => {
          lifecycle?.assertActive();
          if (!isCurrentScan()) {
            return null;
          }
          return tauriIpc.upsertProviderModels({
            providerId,
            replaceDiscovered: true,
            models: result.models.map((model) => {
            const existingModel = (modelsByProvider[providerId] || []).find(
              (candidate) => candidate.id === model.id,
            );
            const reasoningCapability = getReasoningCapabilityForModel({
              providerType: config.providerType,
              providerId,
              baseUrl: config.baseUrl,
              modelId: model.id,
              supportedParameters: model.supported_parameters,
              supportedReasoningEfforts: model.supported_reasoning_efforts,
              defaultReasoningEffort: model.default_reasoning_effort,
            });
            const contextModel = enrichModelWithCatalogContextLimits(
              mergeProviderModelContextLimits(existingModel ?? {
                id: model.id, name: model.name || model.id, provider_id: providerId,
              }, model),
              { providerType: config.providerType, providerId, baseUrl: config.baseUrl },
              { refreshCatalogSource: true },
            );

            return {
              model_id: model.id,
              name: model.name || model.id,
              description: model.description ?? null,
              owned_by: model.owned_by ?? null,
              pricing_prompt: model.pricing?.prompt ?? null,
              pricing_completion: model.pricing?.completion ?? null,
              pricing_request: model.pricing?.request ?? null,
              reasoning_efforts: reasoningCapability.reasoningEfforts,
              default_reasoning_effort: reasoningCapability.defaultReasoningEffort,
              context_window_tokens:
                contextModel.contextWindowTokens ?? null,
              input_limit_tokens:
                contextModel.inputLimitTokens ?? null,
              output_limit_tokens:
                contextModel.outputLimitTokens ?? null,
              context_window_source:
                contextModel.contextWindowSource ?? null,
              context_limits_updated_at:
                contextModel.contextLimitsUpdatedAt ?? null,
            };
            }),
          });
        });
        lifecycle?.assertActive();

        if (!updated || !isCurrentScan()) {
          return cancelled();
        }

        const normalized = enrichModelsWithCatalogContextLimits(
          mergeProviderModelContextLimitOverlays(
            updated.map((model) => normalizeDbModel(model, config.providerType)),
            result.models,
          ),
          {
            providerType: config.providerType,
            providerId,
            baseUrl: config.baseUrl,
          },
        );
        const currentSelectedModelId = get().selectedModelId;
        const candidateSelectedModelId =
          currentSelectedModelId == null
            ? null
            : normalized.some((m) => m.id === currentSelectedModelId && m.isEnabled !== false)
              ? currentSelectedModelId
              : getFirstEnabledModelId(normalized);
        const nextSelectedReasoningEffort = resolveSelectedReasoningEffort({
          providerId,
          modelId: candidateSelectedModelId,
          modelsByProvider: {
            ...get().modelsByProvider,
            [providerId]: normalized,
          },
          unsupported: get().reasoningUnsupportedModelKeys,
          requested: get().selectedReasoningEffort,
        });
        set((state) => ({
          modelsByProvider: { ...state.modelsByProvider, [providerId]: normalized },
          ...withReachabilityRecord(state, providerId, {
            status: 'reachable',
            lastVerifiedBy: result.source,
          }),
          ...(state.selectedProviderId === providerId ? { selectedReasoningEffort: nextSelectedReasoningEffort } : {}),
        }));
        await get().refreshLoadedModelContextCatalog(providerId, lifecycle);
        lifecycle?.assertActive();
        if (!isCurrentScan()) return cancelled();

        const { selectedProviderId, selectedModelId } = get();
        if (selectedProviderId === providerId && selectedModelId) {
          const selectedExists = normalized.some((m) => m.id === selectedModelId && m.isEnabled !== false);
          if (!selectedExists) {
            const nextSelectedModelId = getFirstEnabledModelId(normalized);
            set({
              selectedModelId: nextSelectedModelId,
              selectedReasoningEffort: resolveSelectedReasoningEffort({
                providerId,
                modelId: nextSelectedModelId,
                modelsByProvider: { ...get().modelsByProvider, [providerId]: normalized },
                unsupported: get().reasoningUnsupportedModelKeys,
                requested: get().selectedReasoningEffort,
              }),
            });
          }
        }

        return { status: 'success', models: normalized };
      }

      void refreshModelContextCatalog();
      const models: AIModel[] = result.models.map((m) => {
        const existingModel = (modelsByProvider[providerId] || []).find(
          (candidate) => candidate.id === m.id,
        );
        const reasoningCapability = getReasoningCapabilityForModel({
          providerType: config.providerType,
          providerId,
          baseUrl: config.baseUrl,
          modelId: m.id,
          supportedParameters: m.supported_parameters,
          supportedReasoningEfforts: m.supported_reasoning_efforts,
          defaultReasoningEffort: m.default_reasoning_effort,
        });
        const contextModel = enrichModelWithCatalogContextLimits(
          mergeProviderModelContextLimits(existingModel ?? {
            id: m.id, name: m.name || m.id, provider_id: providerId,
          }, m),
          { providerType: config.providerType, providerId, baseUrl: config.baseUrl },
          { refreshCatalogSource: true },
        );
        const normalized = {
          id: m.id,
          name: m.name || m.id,
          provider_id: providerId,
          owned_by: m.owned_by,
          description: m.description,
          reasoningCapability,
          reasoningEfforts: reasoningCapability.reasoningEfforts,
          defaultReasoningEffort: reasoningCapability.defaultReasoningEffort,
          pricing: {
            prompt: m.pricing?.prompt,
            completion: m.pricing?.completion,
            request: m.pricing?.request,
          },
          isEnabled: true,
          nativeToolCalling: supportsNativeToolCallingForProviderType(config.providerType),
          contextWindowTokens: contextModel.contextWindowTokens,
          inputLimitTokens: contextModel.inputLimitTokens,
          outputLimitTokens: contextModel.outputLimitTokens,
          contextWindowSource: contextModel.contextWindowSource,
          contextLimitsUpdatedAt: contextModel.contextLimitsUpdatedAt,
        } satisfies AIModel;
        return { ...normalized, isFree: computeIsFreeModel(normalized) };
      });

      if (!isCurrentScan()) {
        return cancelled();
      }

      set((state) => ({
        modelsByProvider: { ...state.modelsByProvider, [providerId]: models },
        ...withReachabilityRecord(state, providerId, {
          status: 'reachable',
          lastVerifiedBy: result.source,
        }),
      }));
      await get().refreshLoadedModelContextCatalog(providerId, lifecycle);
      lifecycle?.assertActive();
      if (!isCurrentScan()) return cancelled();

      return { status: 'success', models };
    } catch (error) {
      lifecycle?.assertActive();
      if (!isCurrentScan()) {
        return cancelled();
      }
      const message = error instanceof Error ? error.message : 'Failed to scan models';
      set((state) => ({
        ...withReachabilityRecord(state, providerId, {
          status: 'unreachable',
          lastVerifiedBy: 'models_endpoint',
          lastError: message,
        }),
        lastError: message,
      }));
      return { status: 'error', message, fallback: modelsByProvider[providerId] || [] };
    } finally {
      finishLoading();
    }
  },

  setProviderModelEnabled: (providerId: string, modelId: string, enabled: boolean) =>
    enqueueProviderModelPersistence(providerId, async () => {
      if (tauriIpc.isTauriAvailable()) {
        await tauriIpc.setProviderModelEnabled({ providerId, modelId, enabled });
      }

      // Invalidate snapshots captured before or during the successful write.
      // Keep failed writes observable without publishing an unpersisted preference.
      invalidateProviderModelPreferenceReads(providerId);
      set((state) => {
        const updatedModels = (state.modelsByProvider[providerId] || []).map((model) =>
          model.id === modelId ? { ...model, isEnabled: enabled } : model
        );
        const modelsByProvider = { ...state.modelsByProvider, [providerId]: updatedModels };
        const selected = updatedModels.find((model) => model.id === state.selectedModelId);
        const needsSelection = state.selectedProviderId === providerId &&
          (!selected || selected.isEnabled === false);
        const selectedModelId = getFirstEnabledModelId(updatedModels);
        return {
          modelsByProvider,
          ...(needsSelection ? {
            selectedModelId,
            selectedReasoningEffort: resolveSelectedReasoningEffort({
              providerId,
              modelId: selectedModelId,
              modelsByProvider,
              unsupported: state.reasoningUnsupportedModelKeys,
              requested: state.selectedReasoningEffort,
            }),
          } : {}),
        };
      });
    }),

  setAllProviderModelsEnabled: (providerId: string, enabled: boolean) =>
    enqueueProviderModelPersistence(providerId, async () => {
      if (tauriIpc.isTauriAvailable()) {
        await tauriIpc.setAllProviderModelsEnabled({ providerId, enabled });
      }

      invalidateProviderModelPreferenceReads(providerId);
      set((state) => {
        const updatedModels = (state.modelsByProvider[providerId] || []).map((model) => ({
          ...model,
          isEnabled: enabled,
        }));
        const modelsByProvider = { ...state.modelsByProvider, [providerId]: updatedModels };
        const selectedStillEnabled = enabled && updatedModels.some((model) => model.id === state.selectedModelId);
        const selectedModelId = getFirstEnabledModelId(updatedModels);
        return {
          modelsByProvider,
          ...(state.selectedProviderId === providerId && !selectedStillEnabled ? {
            selectedModelId,
            selectedReasoningEffort: resolveSelectedReasoningEffort({
              providerId,
              modelId: selectedModelId,
              modelsByProvider,
              unsupported: state.reasoningUnsupportedModelKeys,
              requested: state.selectedReasoningEffort,
            }),
          } : {}),
        };
      });
    }),

  addManualModel: async (providerId, modelId, name, reasoning = null) => {
    if (tauriIpc.isTauriAvailable()) {
      const updated = await tauriIpc.registerManualModel({ providerId, modelId, name, reasoning });
      const providerType = get().providerConfigs.find((provider) => provider.id === providerId)?.providerType;
      const normalized = updated.map((model) => normalizeDbModel(model, providerType));
      set((state) => ({
        modelsByProvider: { ...state.modelsByProvider, [providerId]: normalized },
        ...invalidateRuntimeProviderReachability(state, providerId, providerType),
        ...(state.selectedProviderId === providerId
          ? {
              selectedReasoningEffort: resolveSelectedReasoningEffort({
                providerId,
                modelId: state.selectedModelId,
                modelsByProvider: {
                  ...state.modelsByProvider,
                  [providerId]: normalized,
                },
                unsupported: state.reasoningUnsupportedModelKeys,
                requested: state.selectedReasoningEffort,
              }),
            }
          : {}),
      }));
      return;
    }

    const providerType = get().providerConfigs.find(
      (provider) => provider.id === providerId,
    )?.providerType;
    const reasoningCapability = getReasoningCapabilityForModel({
      providerType,
      providerId,
      modelId,
      manualReasoningEfforts: reasoning?.reasoningEfforts,
      manualDefaultReasoningEffort: reasoning?.defaultReasoningEffort,
    });
    set((state) => ({
      modelsByProvider: {
        ...state.modelsByProvider,
        [providerId]: sortModelsByName([
          ...(state.modelsByProvider[providerId] || []),
          {
            id: modelId,
            name,
            provider_id: providerId,
            isEnabled: true,
            isManual: true,
            reasoningCapability,
            reasoningEfforts: reasoningCapability.reasoningEfforts,
            defaultReasoningEffort: reasoningCapability.defaultReasoningEffort,
            isFree: modelId.endsWith(':free'),
            nativeToolCalling: supportsNativeToolCallingForProviderType(
              get().providerConfigs.find((provider) => provider.id === providerId)?.providerType
            ),
          },
        ]),
      },
      ...invalidateRuntimeProviderReachability(
        state,
        providerId,
        get().providerConfigs.find((provider) => provider.id === providerId)?.providerType
      ),
    }));
  },

  updateManualModel: async (
    providerId: string,
    currentModelId: string,
    nextModelId: string,
    name: string,
    reasoning = null,
  ) => {
    if (tauriIpc.isTauriAvailable()) {
      const updated = await tauriIpc.updateManualModel({
        providerId,
        currentModelId,
        nextModelId,
        name,
        reasoning,
      });
      const providerType = get().providerConfigs.find((provider) => provider.id === providerId)?.providerType;
      const normalized = updated.map((model) => normalizeDbModel(model, providerType));
      set((state) => ({
        modelsByProvider: { ...state.modelsByProvider, [providerId]: normalized },
        ...invalidateRuntimeProviderReachability(state, providerId, providerType),
        ...(state.selectedProviderId === providerId
          ? {
              selectedReasoningEffort: resolveSelectedReasoningEffort({
                providerId,
                modelId: state.selectedModelId,
                modelsByProvider: {
                  ...state.modelsByProvider,
                  [providerId]: normalized,
                },
                unsupported: state.reasoningUnsupportedModelKeys,
                requested: state.selectedReasoningEffort,
              }),
            }
          : {}),
      }));
    } else {
      set((state) => {
        const models = state.modelsByProvider[providerId] || [];
        const duplicate = models.some(
          (model) => model.id === nextModelId && model.id !== currentModelId
        );
        if (duplicate) {
          throw new Error(`Model ${nextModelId} already exists for provider ${providerId}.`);
        }

        const nextModels = sortModelsByName(
          models.map((model) => {
            if (model.id !== currentModelId) return model;
            const updatedModel: AIModel = {
              ...model,
              id: nextModelId,
              name,
              ...(() => {
                const capability = getReasoningCapabilityForModel({
                  providerType: get().providerConfigs.find(
                    (provider) => provider.id === providerId,
                  )?.providerType,
                  providerId,
                  modelId: nextModelId,
                  manualReasoningEfforts: reasoning?.reasoningEfforts,
                  manualDefaultReasoningEffort: reasoning?.defaultReasoningEffort,
                });
                return {
                  reasoningCapability: capability,
                  reasoningEfforts: capability.reasoningEfforts,
                  defaultReasoningEffort: capability.defaultReasoningEffort,
                };
              })(),
            };
            return {
              ...updatedModel,
              isFree: computeIsFreeModel(updatedModel),
            };
          })
        );

        return {
          modelsByProvider: {
            ...state.modelsByProvider,
            [providerId]: nextModels,
          },
          ...invalidateRuntimeProviderReachability(
            state,
            providerId,
            get().providerConfigs.find((provider) => provider.id === providerId)?.providerType
          ),
        };
      });
    }

    const { selectedProviderId, selectedModelId, modelsByProvider } = get();
    if (selectedProviderId !== providerId) {
      return;
    }

    const updatedModels = modelsByProvider[providerId] || [];
    if (selectedModelId === currentModelId) {
      set({
        selectedModelId: nextModelId,
        selectedReasoningEffort: resolveSelectedReasoningEffort({
          providerId,
          modelId: nextModelId,
          modelsByProvider,
          unsupported: get().reasoningUnsupportedModelKeys,
          requested: get().selectedReasoningEffort,
        }),
      });
      return;
    }

    const selected = updatedModels.find((model) => model.id === selectedModelId);
    if (!selected || selected.isEnabled === false) {
      const nextSelectedModelId = getFirstEnabledModelId(updatedModels);
      set({
        selectedModelId: nextSelectedModelId,
        selectedReasoningEffort: resolveSelectedReasoningEffort({
          providerId,
          modelId: nextSelectedModelId,
          modelsByProvider,
          unsupported: get().reasoningUnsupportedModelKeys,
          requested: get().selectedReasoningEffort,
        }),
      });
    }
  },

  recordProviderModelContextOverflowLimit: async (
    providerId: string,
    modelId: string,
    contextWindowTokens: number,
  ) => {
    if (!Number.isFinite(contextWindowTokens) || contextWindowTokens <= 0) return;
    const currentModels = get().modelsByProvider[providerId] || [];
    const currentModel = currentModels.find((model) => model.id === modelId);
    if (!currentModel) return;
    const observedLimit = Math.trunc(contextWindowTokens);
    if (currentModel.contextWindowSource === 'user_override') {
      return;
    }
    if (
      currentModel.contextWindowTokens &&
      observedLimit >= currentModel.contextWindowTokens
    ) {
      return;
    }

    const updatedAt = new Date().toISOString();
    const nextModel: AIModel = {
      ...currentModel,
      contextWindowTokens: observedLimit,
      contextWindowSource: 'provider_overflow_error',
      contextLimitsUpdatedAt: updatedAt,
    };
    const providerType = get().providerConfigs.find(
      (provider) => provider.id === providerId,
    )?.providerType;

    if (tauriIpc.isTauriAvailable()) {
      const persisted = await persistProviderModelsIfCurrent(providerId, [
        toDbProviderModelInput(nextModel),
      ]);
      if (!persisted) return;
    }

    set((state) => {
      const models = state.modelsByProvider[providerId] || [];
      const normalized = sortModelsByName(
        models.map((model) =>
          model.id === modelId
            ? {
                ...nextModel,
                nativeToolCalling:
                  supportsNativeToolCallingForProviderType(providerType),
                isFree: computeIsFreeModel(nextModel),
              }
            : model,
        ),
      );
      return {
        modelsByProvider: {
          ...state.modelsByProvider,
          [providerId]: normalized,
        },
      };
    });
  },

  resetProviderModelContextOverflowLimit: async (
    providerId: string,
    modelId: string,
  ) => {
    const currentModels = get().modelsByProvider[providerId] || [];
    const currentModel = currentModels.find((model) => model.id === modelId);
    if (!currentModel || currentModel.contextWindowSource !== 'provider_overflow_error') {
      return;
    }

    const providerConfig = get().providerConfigs.find(
      (provider) => provider.id === providerId,
    );
    const {
      contextWindowTokens: _contextWindowTokens,
      contextWindowSource: _contextWindowSource,
      contextLimitsUpdatedAt: _contextLimitsUpdatedAt,
      ...modelWithoutLearnedLimit
    } = currentModel;
    const nextModel = enrichModelWithCatalogContextLimits(modelWithoutLearnedLimit, {
      providerType: providerConfig?.providerType,
      providerId,
      baseUrl: providerConfig?.baseUrl,
    });

    if (tauriIpc.isTauriAvailable()) {
      const persisted = await persistProviderModelsIfCurrent(providerId, [
        toDbProviderModelInput(nextModel),
      ]);
      if (!persisted) return;
    }

    set((state) => {
      const models = state.modelsByProvider[providerId] || [];
      const normalized = sortModelsByName(
        models.map((model) =>
          model.id === modelId
            ? {
                ...nextModel,
                nativeToolCalling:
                  supportsNativeToolCallingForProviderType(providerConfig?.providerType),
                isFree: computeIsFreeModel(nextModel),
              }
            : model,
        ),
      );
      return {
        modelsByProvider: {
          ...state.modelsByProvider,
          [providerId]: normalized,
        },
      };
    });
  },

  setProviderModelContextWindowOverride: async (
    providerId: string,
    modelId: string,
    contextWindowTokens: number | null,
  ) => {
    const currentModels = get().modelsByProvider[providerId] || [];
    const currentModel = currentModels.find((model) => model.id === modelId);
    if (!currentModel) return;

    const providerConfig = get().providerConfigs.find(
      (provider) => provider.id === providerId,
    );
    const normalizedTokens =
      typeof contextWindowTokens === 'number' &&
      Number.isFinite(contextWindowTokens) &&
      contextWindowTokens > 0
        ? Math.trunc(contextWindowTokens)
        : null;
    if (contextWindowTokens !== null && !normalizedTokens) {
      throw new Error('Context window must be a positive token count.');
    }

    const {
      contextWindowTokens: _overrideContextWindowTokens,
      contextWindowSource: _overrideContextWindowSource,
      contextLimitsUpdatedAt: _overrideContextLimitsUpdatedAt,
      ...baseModel
    } = currentModel;
    const nextModel: AIModel = normalizedTokens
      ? {
          ...currentModel,
          contextWindowTokens: normalizedTokens,
          contextWindowSource: 'user_override',
          contextLimitsUpdatedAt: new Date().toISOString(),
        }
      : enrichModelWithCatalogContextLimits(baseModel, {
          providerType: providerConfig?.providerType,
          providerId,
          baseUrl: providerConfig?.baseUrl,
        });

    if (tauriIpc.isTauriAvailable()) {
      const persisted = await persistProviderModelsIfCurrent(providerId, [
        toDbProviderModelInput(nextModel),
      ]);
      if (!persisted) return;
    }

    set((state) => {
      const providerType = state.providerConfigs.find(
        (provider) => provider.id === providerId,
      )?.providerType;
      const models = state.modelsByProvider[providerId] || [];
      const normalized = sortModelsByName(
        models.map((model) =>
          model.id === modelId
            ? {
                ...nextModel,
                nativeToolCalling:
                  supportsNativeToolCallingForProviderType(providerType),
                isFree: computeIsFreeModel(nextModel),
              }
            : model,
        ),
      );
      return {
        modelsByProvider: {
          ...state.modelsByProvider,
          [providerId]: normalized,
        },
      };
    });

    if (!normalizedTokens && providerConfig && providerHasCredentials(providerConfig)) {
      void get().refreshModelsForProviderIfNeeded(providerId, 'manual');
    }
  },

  deleteManualModel: async (providerId: string, modelId: string) => {
    if (tauriIpc.isTauriAvailable()) {
      const updated = await enqueueProviderModelPersistence(providerId, async () => {
        const models = await tauriIpc.deleteManualModel({ providerId, modelId });
        invalidateProviderModelPreferenceReads(providerId);
        return models;
      });
      const providerType = get().providerConfigs.find((provider) => provider.id === providerId)?.providerType;
      const normalized = updated.map((model) => normalizeDbModel(model, providerType));
      set((state) => ({
        modelsByProvider: { ...state.modelsByProvider, [providerId]: normalized },
        ...invalidateRuntimeProviderReachability(state, providerId, providerType),
        ...(state.selectedProviderId === providerId
          ? {
              selectedReasoningEffort: resolveSelectedReasoningEffort({
                providerId,
                modelId: state.selectedModelId,
                modelsByProvider: {
                  ...state.modelsByProvider,
                  [providerId]: normalized,
                },
                unsupported: state.reasoningUnsupportedModelKeys,
                requested: state.selectedReasoningEffort,
              }),
            }
          : {}),
      }));
    } else {
      set((state) => ({
        modelsByProvider: {
          ...state.modelsByProvider,
          [providerId]: (state.modelsByProvider[providerId] || []).filter(
            (model) => model.id !== modelId
          ),
        },
        ...invalidateRuntimeProviderReachability(
          state,
          providerId,
          get().providerConfigs.find((provider) => provider.id === providerId)?.providerType
        ),
      }));
    }

    const { selectedProviderId, selectedModelId, modelsByProvider } = get();
    if (selectedProviderId !== providerId) {
      return;
    }

    const updatedModels = modelsByProvider[providerId] || [];
    if (selectedModelId === modelId) {
      const nextSelectedModelId = getFirstEnabledModelId(updatedModels);
      set({
        selectedModelId: nextSelectedModelId,
        selectedReasoningEffort: resolveSelectedReasoningEffort({
          providerId,
          modelId: nextSelectedModelId,
          modelsByProvider,
          unsupported: get().reasoningUnsupportedModelKeys,
          requested: get().selectedReasoningEffort,
        }),
      });
      return;
    }

    const selected = updatedModels.find((model) => model.id === selectedModelId);
    if (!selected || selected.isEnabled === false) {
      const nextSelectedModelId = getFirstEnabledModelId(updatedModels);
      set({
        selectedModelId: nextSelectedModelId,
        selectedReasoningEffort: resolveSelectedReasoningEffort({
          providerId,
          modelId: nextSelectedModelId,
          modelsByProvider,
          unsupported: get().reasoningUnsupportedModelKeys,
          requested: get().selectedReasoningEffort,
        }),
      });
    }
  },

  loadProviderSettings: (providerId: string, lifecycle?: LifecycleContext) =>
    enqueueProviderMutation(providerId, async () => {
      lifecycle?.assertActive();
      const requestVersion = startProviderSettingsRequest(providerId);
      if (ipcIsTauriAvailable()) {
        try {
          const settings = await ipcGetProviderSettings(providerId);
          lifecycle?.assertActive();
          const normalized: ProviderSettings = {
            providerId,
            filterFreeModels: settings.filter_free_models,
            copilotSendTimeoutMs: settings.copilot_send_timeout_ms,
          };
          if (
            providerSettingsRequestVersionById.get(providerId) !== requestVersion ||
            !get().providerConfigs.some((provider) => provider.id === providerId)
          ) {
            return get().providerSettingsById[providerId] ?? null;
          }
          set((state) => ({
            providerSettingsById: { ...state.providerSettingsById, [providerId]: normalized },
          }));
          return normalized;
        } catch (error) {
          lifecycle?.assertActive();
          const message = error instanceof Error ? error.message : 'Failed to load provider settings';
          set({ lastError: message });
          return null;
        }
      }

      const fallback: ProviderSettings = {
        providerId,
        filterFreeModels: false,
        copilotSendTimeoutMs: null,
      };
      if (
        providerSettingsRequestVersionById.get(providerId) !== requestVersion ||
        !get().providerConfigs.some((provider) => provider.id === providerId)
      ) {
        return get().providerSettingsById[providerId] ?? null;
      }
      set((state) => ({
        providerSettingsById: { ...state.providerSettingsById, [providerId]: fallback },
      }));
      return fallback;
    }),

  updateProviderSettings: (providerId: string, updates: Partial<ProviderSettings>) =>
    enqueueProviderMutation(providerId, async () => {
      const requestVersion = startProviderSettingsRequest(providerId);
      const current = get().providerSettingsById[providerId] ?? {
        providerId,
        filterFreeModels: false,
        copilotSendTimeoutMs: null,
      };
      const next: ProviderSettings = { ...current, ...updates, providerId };

      try {
        if (tauriIpc.isTauriAvailable()) {
          await tauriIpc.updateProviderSettings({
            providerId,
            ...(Object.prototype.hasOwnProperty.call(updates, 'filterFreeModels')
              ? { filterFreeModels: next.filterFreeModels }
              : {}),
            ...(Object.prototype.hasOwnProperty.call(updates, 'copilotSendTimeoutMs')
              ? { copilotSendTimeoutMs: next.copilotSendTimeoutMs ?? null }
              : {}),
          });
        }

        if (providerSettingsRequestVersionById.get(providerId) !== requestVersion) {
          return;
        }

        set((state) => ({
          providerSettingsById: { ...state.providerSettingsById, [providerId]: next },
        }));
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to update provider settings';
        set({ lastError: message });
        throw error;
      }
    }),

  updateCopilotProvider: (providerId, updates, copilotSendTimeoutMs) =>
    enqueueProviderMutation(providerId, async () => {
      requireProviderConfigurationIpc();
      if (providerConfigsNeedingReload.has(providerId)) {
        throw new Error('Reload the provider configuration before changing it again.');
      }
      providerConfigMutationVersion += 1;
      startProviderSettingsRequest(providerId);
      let persistedSettings: Awaited<ReturnType<typeof ipcGetProviderSettings>>;
      try {
        persistedSettings = await ipcGetProviderSettings(providerId);
      } catch (error) {
        set({ lastError: getErrorMessage(error, 'Failed to load provider settings') });
        throw error;
      }
      const previousSettings: ProviderSettings = {
        providerId,
        filterFreeModels: persistedSettings.filter_free_models,
        copilotSendTimeoutMs: persistedSettings.copilot_send_timeout_ms,
      };
      const nextSettings: ProviderSettings = {
        ...previousSettings,
        providerId,
        copilotSendTimeoutMs,
      };
      const persistedUpdates: Partial<ProviderConfig> = { ...updates };
      delete persistedUpdates.baseUrl;
      delete persistedUpdates.apiKey;

      try {
        await tauriIpc.updateProviderSettings({
          providerId,
          copilotSendTimeoutMs,
        });
        try {
          await ipcUpdateProviderConfig({
            id: providerId,
            name: persistedUpdates.name,
            providerType: persistedUpdates.providerType,
            baseUrl: undefined,
            apiKey: undefined,
            isLocal: persistedUpdates.isLocal,
            isEnabled: persistedUpdates.isEnabled,
          });
        } catch (configError) {
          try {
            await tauriIpc.updateProviderSettings({
              providerId,
              copilotSendTimeoutMs: previousSettings.copilotSendTimeoutMs ?? null,
            });
          } catch (rollbackError) {
            throw new Error(
              `${getErrorMessage(configError, 'Failed to save provider')}. `
              + `Failed to restore the Copilot timeout: ${getErrorMessage(rollbackError, 'unknown error')}`,
            );
          }
          startProviderSettingsRequest(providerId);
          set((state) => ({
            providerSettingsById: {
              ...state.providerSettingsById,
              [providerId]: previousSettings,
            },
          }));
          throw configError;
        }

        startProviderSettingsRequest(providerId);
        set((state) => {
          const providerConfigs = state.providerConfigs.map((provider) =>
            provider.id === providerId
              ? applyNativeToolCallingToProviderConfig({ ...provider, ...persistedUpdates })
              : provider
          );
          const updatedProvider = providerConfigs.find((provider) => provider.id === providerId);
          const providers = state.providers.map((provider) =>
            provider.id === providerId
              ? applyNativeToolCallingToProvider(
                  {
                    ...provider,
                    name: persistedUpdates.name ?? provider.name,
                    isEnabled: persistedUpdates.isEnabled ?? provider.isEnabled,
                  },
                  updatedProvider?.providerType,
                )
              : provider
          );
          return {
            providerConfigs,
            providerSettingsById: {
              ...state.providerSettingsById,
              [providerId]: nextSettings,
            },
            ...clearProviderReachability({ ...state, providers }, providerId),
          };
        });
      } catch (error) {
        const message = getErrorMessage(error, 'Failed to update Copilot provider');
        set({ lastError: message });
        throw error;
      }
    }),

  commitRestoredSelection: async (selection, options) => {
    const lifecycle = options?.lifecycle;
    lifecycle?.assertActive();
    const { providerId } = selection;
    const provider = get().providerConfigs.find((candidate) => candidate.id === providerId);
    if (!provider || !providerHasCredentials(provider)) {
      return null;
    }

    const isActive = options?.isActive ?? (() => true);
    if (!isActive()) {
      return null;
    }

    let models = get().modelsByProvider[providerId] || [];
    if (models.length === 0) {
      models = await get().loadProviderModels(providerId, lifecycle);
      lifecycle?.assertActive();
      if (!isActive()) {
        return null;
      }
    }

    let resolvedModelId = selection.modelId ?? null;
    let hasResolvedModel =
      !!resolvedModelId &&
      models.some((model) => model.id === resolvedModelId && model.isEnabled !== false);

    if ((models.length === 0 || (resolvedModelId && !hasResolvedModel)) && providerHasCredentials(provider)) {
      const scannedModels = await get().scanModelsForProvider(providerId, lifecycle);
      lifecycle?.assertActive();
      if (!isActive()) {
        return null;
      }
      if (scannedModels.length > 0) {
        models = scannedModels;
      }
      hasResolvedModel =
        !!resolvedModelId &&
        models.some((model) => model.id === resolvedModelId && model.isEnabled !== false);
    }

    if (!resolvedModelId || !hasResolvedModel) {
      resolvedModelId = getFirstEnabledModelId(models);
    }

    if (!resolvedModelId) {
      return null;
    }

    const selectedReasoningEffort = resolveSelectedReasoningEffort({
      providerId,
      modelId: resolvedModelId,
      modelsByProvider: {
        ...get().modelsByProvider,
        [providerId]: models,
      },
      unsupported: get().reasoningUnsupportedModelKeys,
      requested: selection.reasoningEffort ?? null,
    });

    if (!isActive()) {
      return null;
    }

    set({
      selectedProviderId: providerId,
      selectedModelId: resolvedModelId,
      selectedReasoningEffort,
    });
    // Restoring a known selection must not wait for a network rescan.
    // Missing models were loaded above; catalogue maintenance has its own refresh paths.

    return {
      providerId,
      modelId: resolvedModelId,
      reasoningEffort: selectedReasoningEffort,
    };
  },

  commitCachedSelection: (selection) => {
    const state = get();
    const provider = state.providerConfigs.find(item => item.id === selection.providerId);
    const model = state.modelsByProvider[selection.providerId]?.find(item => item.id === selection.modelId && item.isEnabled !== false);
    if (!provider || !providerHasCredentials(provider) || !model || selection.reasoningEffort !== null && !state.getAvailableReasoningEfforts(selection.providerId, selection.modelId).includes(selection.reasoningEffort)) return false;
    set({ selectedProviderId: selection.providerId, selectedModelId: selection.modelId, selectedReasoningEffort: selection.reasoningEffort });
    return true;
  },

  selectProvider: (providerId: string) => {
    const { providers, loadProviderModels, selectedProviderId } = get();
    const provider = providers.find((p) => p.id === providerId);
    if (!provider) return;

    set({
      selectedProviderId: providerId,
      selectedModelId: providerId === selectedProviderId ? get().selectedModelId : null,
      selectedReasoningEffort: providerId === selectedProviderId ? get().selectedReasoningEffort : null,
    });

    void (async () => {
      if ((get().modelsByProvider[providerId] || []).length === 0) {
        await loadProviderModels(providerId);
      }
      await get().refreshModelsForProviderIfNeeded(providerId, 'provider_selection');
    })();
  },

  selectModel: (modelId: string) => {
    const state = get();
    set({
      selectedModelId: modelId,
      selectedReasoningEffort: resolveSelectedReasoningEffort({
        providerId: state.selectedProviderId,
        modelId,
        modelsByProvider: state.modelsByProvider,
        unsupported: state.reasoningUnsupportedModelKeys,
        requested: state.selectedReasoningEffort,
      }),
    });
    if (state.selectedProviderId) {
      void get().ensureSelectedModelContextMetadata(
        state.selectedProviderId,
        modelId,
        'model_selection',
      );
    }
  },

  selectProviderModel: (providerId: string, modelId: string) => {
    const state = get();
    const provider = state.providerConfigs.find((entry) => entry.id === providerId);
    const model = (state.modelsByProvider[providerId] ?? [])
      .find((entry) => entry.id === modelId && entry.isEnabled !== false);
    if (!provider || !providerHasCredentials(provider) || !model) return;

    set({
      selectedProviderId: providerId,
      selectedModelId: modelId,
      selectedReasoningEffort: resolveSelectedReasoningEffort({
        providerId,
        modelId,
        modelsByProvider: state.modelsByProvider,
        unsupported: state.reasoningUnsupportedModelKeys,
        requested: state.selectedProviderId === providerId ? state.selectedReasoningEffort : null,
      }),
    });
    void get().refreshModelsForProviderIfNeeded(providerId, 'provider_selection');
    void get().ensureSelectedModelContextMetadata(providerId, modelId, 'model_selection');
  },

  selectReasoningEffort: (effort: ReasoningEffort | null) => {
    const state = get();
    set({
      selectedReasoningEffort: resolveSelectedReasoningEffort({
        providerId: state.selectedProviderId,
        modelId: state.selectedModelId,
        modelsByProvider: state.modelsByProvider,
        unsupported: state.reasoningUnsupportedModelKeys,
        requested: effort,
      }),
    });
  },

  markReasoningUnsupportedForModel: (providerId: string, modelId: string) => {
    const state = get();
    const runtimeKey = getReasoningUnsupportedKey(providerId, modelId);
    if (!runtimeKey) return;
    set({
      reasoningUnsupportedModelKeys: {
        ...state.reasoningUnsupportedModelKeys,
        [runtimeKey]: true,
      },
      ...(state.selectedProviderId === providerId && state.selectedModelId === modelId
        ? { selectedReasoningEffort: null }
        : {}),
    });
  },

  markReasoningEffortUnsupportedForModel: (providerId, modelId, effort) => {
    const state = get();
    const runtimeKey = getReasoningUnsupportedEffortKey(providerId, modelId, effort);
    if (!runtimeKey) return;
    const unsupported = {
      ...state.reasoningUnsupportedModelKeys,
      [runtimeKey]: true,
    };
    set({
      reasoningUnsupportedModelKeys: unsupported,
      ...(state.selectedProviderId === providerId && state.selectedModelId === modelId
        ? {
            selectedReasoningEffort: resolveSelectedReasoningEffort({
              providerId,
              modelId,
              modelsByProvider: state.modelsByProvider,
              unsupported,
              requested: state.selectedReasoningEffort,
            }),
          }
        : {}),
    });
  },

  cycleProvider: () => {
    const { providerConfigs, selectedProviderId, selectProvider } = get();
    const enabledProviders = providerConfigs.filter((provider) => providerHasCredentials(provider));
    if (enabledProviders.length === 0) return;

    const currentIndex = enabledProviders.findIndex((p) => p.id === selectedProviderId);
    const nextIndex = (currentIndex + 1) % enabledProviders.length;
    selectProvider(enabledProviders[nextIndex].id);
  },

  cycleModel: () => {
    const { selectedProviderId, modelsByProvider, selectedModelId } = get();
    if (!selectedProviderId) return;

    const models = (modelsByProvider[selectedProviderId] || []).filter(
      (model) => model.isEnabled !== false
    );
    if (models.length === 0) return;

    const currentIndex = models.findIndex((m) => m.id === selectedModelId);
    const nextIndex = (currentIndex + 1) % models.length;
    const nextModelId = models[nextIndex].id;
    set({
      selectedModelId: nextModelId,
      selectedReasoningEffort: resolveSelectedReasoningEffort({
        providerId: selectedProviderId,
        modelId: nextModelId,
        modelsByProvider,
        unsupported: get().reasoningUnsupportedModelKeys,
        requested: get().selectedReasoningEffort,
      }),
    });
  },

  updateProviderConfig: (id: string, updates: Partial<ProviderConfig>) =>
    enqueueProviderMutation(id, async () => {
      try {
      requireProviderConfigurationIpc();
      if (providerConfigsNeedingReload.has(id)) {
        throw new Error('Reload the provider configuration before changing it again.');
      }
      providerConfigMutationVersion += 1;

      const currentConfig = get().providerConfigs.find((provider) => provider.id === id);
      const providerType = updates.providerType ?? currentConfig?.providerType;
      const currentApiKey = currentConfig?.apiKey?.trim() ?? '';
      const nextApiKey =
        updates.apiKey === undefined ? currentApiKey : updates.apiKey.trim();
      const nextIsLocal =
        updates.providerType === undefined
          ? updates.isLocal ?? currentConfig?.isLocal ?? false
          : inferIsLocalProvider(providerType ?? '', updates.isLocal ?? false);
      const nextIsEnabled = isLinkedProviderType(providerType)
        ? updates.isEnabled
        : nextIsLocal ||
          (updates.apiKey === undefined
            ? !!currentConfig?.hasStoredApiKey || !!currentApiKey
            : !!nextApiKey);
      const apiKeyChanged =
        !isLinkedProviderType(providerType) &&
        updates.apiKey !== undefined &&
        (nextApiKey !== currentApiKey ||
          !!currentConfig?.hasStoredApiKey !== !!nextApiKey);
      const shouldInvalidateReachability =
        !!currentConfig &&
        (
          (updates.baseUrl !== undefined && updates.baseUrl !== currentConfig.baseUrl) ||
          updates.providerType !== undefined ||
          updates.apiKey !== undefined && nextApiKey !== currentApiKey ||
          nextIsEnabled === false
        );
      const persistedUpdates: Partial<ProviderConfig> = isLinkedProviderType(providerType)
        ? {
            ...updates,
            baseUrl: undefined,
            apiKey: undefined,
          }
        : {
            ...updates,
            isLocal: nextIsLocal,
            isEnabled: nextIsEnabled,
          };

      const endpointChanged = !!currentConfig && (
        (persistedUpdates.baseUrl !== undefined && persistedUpdates.baseUrl !== currentConfig.baseUrl) ||
        (persistedUpdates.providerType !== undefined && persistedUpdates.providerType !== currentConfig.providerType) ||
        nextIsLocal !== currentConfig.isLocal
      );
      const transportChanged = shouldInvalidateReachability || apiKeyChanged || endpointChanged;
      if (transportChanged) {
        invalidateProviderModelScans(id);
        providerTransportMutations.add(id);
        set((state) => ({ ...clearProviderReachability(state, id), isLoadingModels: false }));
      }
      try {
        await enqueueProviderModelPersistence(id, async () => {
          await ipcUpdateProviderConfig({
            id,
            name: persistedUpdates.name,
            providerType: persistedUpdates.providerType,
            baseUrl: persistedUpdates.baseUrl,
            apiKey: persistedUpdates.apiKey,
            isLocal: persistedUpdates.isLocal,
            isEnabled: persistedUpdates.isEnabled,
          });
          if (endpointChanged && !apiKeyChanged && currentConfig) {
            try {
              await tauriIpc.upsertProviderModels({ providerId: id, models: [], replaceDiscovered: true });
            } catch (catalogError) {
              try {
                await ipcUpdateProviderConfig({
                  id,
                  name: currentConfig.name,
                  providerType: currentConfig.providerType,
                  baseUrl: currentConfig.baseUrl,
                  isLocal: currentConfig.isLocal,
                  isEnabled: currentConfig.isEnabled,
                });
              } catch (rollbackError) {
                set((state) => ({
                  modelsByProvider: { ...state.modelsByProvider, [id]: [] },
                  ...(state.selectedProviderId === id ? { selectedModelId: null, selectedReasoningEffort: null } : {}),
                }));
                providerConfigsNeedingReload.add(id);
                let reloadFailure = '';
                try {
                  await get().loadProviderConfigs({ throwOnError: true });
                } catch (reloadError) {
                  reloadFailure = ` Failed to reload provider configuration: ${getErrorMessage(reloadError, 'unknown error')}`;
                }
                throw new Error(`${getErrorMessage(catalogError, 'Failed to clear the old catalog')}. Failed to restore the provider configuration: ${getErrorMessage(rollbackError, 'unknown error')}.${reloadFailure}`);
              }
              throw catalogError;
            }
          }
        });
      } finally {
        providerTransportMutations.delete(id);
      }

      set((state) => {
        const providerConfigs = state.providerConfigs.map((c) =>
          c.id === id
            ? applyNativeToolCallingToProviderConfig({
                ...c,
                ...persistedUpdates,
                hasStoredApiKey:
                  persistedUpdates.apiKey === undefined
                    ? c.hasStoredApiKey
                    : persistedUpdates.apiKey.trim() !== '',
                apiKey:
                  persistedUpdates.apiKey === undefined ? c.apiKey : persistedUpdates.apiKey || undefined,
                apiKeyLoaded:
                  persistedUpdates.apiKey === undefined ? c.apiKeyLoaded : true,
              })
            : c
        );
        const updatedProvider = providerConfigs.find((provider) => provider.id === id);
        const selectedProviderBecameUnavailable =
          state.selectedProviderId === id &&
          (!updatedProvider || !providerHasCredentials(updatedProvider));
        const fallbackProvider = selectedProviderBecameUnavailable
          ? providerConfigs.find(
              (provider) => provider.id !== id && providerHasCredentials(provider)
            ) ?? null
          : null;
        const selectedProviderKeyChanged =
          (endpointChanged || (apiKeyChanged && !!nextApiKey)) && state.selectedProviderId === id;
        const nextSelectedProviderId = selectedProviderBecameUnavailable
          ? fallbackProvider?.id ?? null
          : state.selectedProviderId;
        const nextSelectedModelId = selectedProviderBecameUnavailable
          ? getFirstEnabledModelId(
              nextSelectedProviderId
                ? state.modelsByProvider[nextSelectedProviderId] ?? []
                : []
            )
          : selectedProviderKeyChanged
            ? null
            : state.selectedModelId;
        const modelsByProvider = apiKeyChanged || endpointChanged
          ? { ...state.modelsByProvider, [id]: [] }
          : state.modelsByProvider;

        return {
          providerConfigs,
          providers: state.providers.map((p) =>
            p.id === id
              ? applyNativeToolCallingToProvider(
                  {
                    ...p,
                    name: persistedUpdates.name ?? p.name,
                    baseUrl: persistedUpdates.baseUrl ?? p.baseUrl,
                    isEnabled: persistedUpdates.isEnabled ?? p.isEnabled,
                  },
                  updatedProvider?.providerType
                )
              : p
          ),
          modelsByProvider,
          selectedProviderId: nextSelectedProviderId,
          selectedModelId: nextSelectedModelId,
          selectedReasoningEffort:
            selectedProviderBecameUnavailable || selectedProviderKeyChanged
              ? resolveSelectedReasoningEffort({
                  providerId: nextSelectedProviderId,
                  modelId: nextSelectedModelId,
                  modelsByProvider,
                  unsupported: state.reasoningUnsupportedModelKeys,
                  requested: null,
                })
              : state.selectedReasoningEffort,
          ...(shouldInvalidateReachability
            ? clearProviderReachability(state, id)
            : {}),
          ...(transportChanged ? { isLoadingModels: false } : {}),
        };
      });

      if (apiKeyChanged && (nextApiKey || nextIsLocal)) {
        const models = await get().scanModelsForProvider(id);
        if (get().selectedProviderId === id) {
          const selectedModelId = getFirstEnabledModelId(models);
          set({
            selectedModelId,
            selectedReasoningEffort: resolveSelectedReasoningEffort({
              providerId: id,
              modelId: selectedModelId,
              modelsByProvider: get().modelsByProvider,
              unsupported: get().reasoningUnsupportedModelKeys,
              requested: null,
            }),
          });
        }
      } else if (apiKeyChanged) {
        const persistedModels = await enqueueProviderModelPersistence(id, () =>
          tauriIpc.upsertProviderModels({
            providerId: id,
            models: [],
            replaceDiscovered: true,
          })
        );
        const remainingModels = persistedModels.map((model) =>
          normalizeDbModel(model, providerType ?? currentConfig?.providerType ?? '')
        );
        set((state) => ({
          modelsByProvider: {
            ...state.modelsByProvider,
            [id]: remainingModels,
          },
        }));
      }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to update provider';
        set({ lastError: message });
        throw error;
      }
    }),

  createProviderConfig: async (
    config: Omit<ProviderConfig, 'id' | 'hasStoredApiKey' | 'apiKeyLoaded' | 'isEnabled'>
  ) => {
    try {
      requireProviderConfigurationIpc();
      providerConfigMutationVersion += 1;

      const created = await ipcCreateProviderConfig({
        name: config.name,
        providerType: config.providerType,
        baseUrl: config.baseUrl,
        apiKey: config.apiKey,
        isLocal: inferIsLocalProvider(config.providerType, config.isLocal),
      });

      const newConfig = normalizeCreatedProviderConfig(created, config.apiKey);
      const newProvider = toAIProvider(newConfig);

      set((state) => ({
        providerConfigs: [...state.providerConfigs, newConfig],
        providers: [...state.providers, newProvider],
        providerReachabilityById: { ...state.providerReachabilityById, [created.id]: undefined },
      }));

      await get().loadProviderSettings(created.id);
      if (providerHasCredentials(newConfig) && !isLinkedProviderType(newConfig.providerType)) {
        await get().scanModelsForProvider(created.id);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to create provider';
      set({ lastError: message });
      throw error;
    }
  },

  deleteProviderConfig: async (id: string) => {
    try {
      requireProviderConfigurationIpc();
      providerConfigMutationVersion += 1;
      startProviderSettingsRequest(id);
      invalidateProviderModelScans(id);

      await tauriIpc.deleteProviderConfig(id);

      set((state) => {
        const providerConfigs = state.providerConfigs.filter((provider) => provider.id !== id);
        const selectedProviderWasDeleted = state.selectedProviderId === id;
        const fallbackProvider = selectedProviderWasDeleted
          ? providerConfigs.find(
              (provider) => provider.isEnabled && providerHasCredentials(provider)
            ) ?? null
          : null;
        const nextSelectedProviderId = selectedProviderWasDeleted
          ? fallbackProvider?.id ?? null
          : state.selectedProviderId;
        const nextModels = nextSelectedProviderId
          ? state.modelsByProvider[nextSelectedProviderId] ?? []
          : [];
        const selectedModelStillAvailable =
          nextSelectedProviderId === state.selectedProviderId &&
          state.selectedModelId !== null &&
          nextModels.some(
            (model) => model.id === state.selectedModelId && model.isEnabled !== false
          );
        const nextSelectedModelId = selectedModelStillAvailable
          ? state.selectedModelId
          : getFirstEnabledModelId(nextModels);

        return {
          providerConfigs,
          providers: state.providers.filter((provider) => provider.id !== id),
          modelsByProvider: Object.fromEntries(
            Object.entries(state.modelsByProvider).filter(([key]) => key !== id)
          ),
          providerSettingsById: Object.fromEntries(
            Object.entries(state.providerSettingsById).filter(([key]) => key !== id)
          ),
          providerReachabilityById: omitRuntimeStateKey(state.providerReachabilityById, id),
          connectionStatus: omitRuntimeStateKey(state.connectionStatus, id),
          authErrorsByProvider: omitRuntimeStateKey(state.authErrorsByProvider, id),
          authRequestIdsByProvider: omitRuntimeStateKey(state.authRequestIdsByProvider, id),
          copilotStatusByProvider: omitRuntimeStateKey(state.copilotStatusByProvider, id),
          copilotDownloadStateByProvider: omitRuntimeStateKey(
            state.copilotDownloadStateByProvider,
            id
          ),
          copilotAuthStateByProvider: omitRuntimeStateKey(state.copilotAuthStateByProvider, id),
          selectedProviderId: nextSelectedProviderId,
          selectedModelId: nextSelectedModelId,
          selectedReasoningEffort: resolveSelectedReasoningEffort({
            providerId: nextSelectedProviderId,
            modelId: nextSelectedModelId,
            modelsByProvider: state.modelsByProvider,
            unsupported: state.reasoningUnsupportedModelKeys,
            requested: selectedModelStillAvailable ? state.selectedReasoningEffort : null,
          }),
          isLoadingModels: false,
        };
      });

      try {
        await enqueueProviderModelPersistence(id, () =>
          tauriIpc.upsertProviderModels({
            providerId: id,
            models: [],
            replaceDiscovered: true,
          })
        );
      } catch (cleanupError) {
        const message = cleanupError instanceof Error
          ? `Provider deleted, but model cleanup failed: ${cleanupError.message}`
          : 'Provider deleted, but model cleanup failed.';
        set({ lastError: message });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to delete provider';
      set({ lastError: message });
      throw error;
    }
  },

  startChatGptAuth: async (providerId = 'chatgpt') => {
    if (!tauriIpc.isTauriAvailable()) {
      throw new Error('ChatGPT auth requires the desktop app.');
    }

    if (get().authRequestIdsByProvider[providerId]) {
      throw new Error('ChatGPT login is already in progress for this provider.');
    }
    const requestId = createRequestId();
    let authGeneration = beginProviderAuthTransition(providerId);
    const isCurrent = () => (providerModelScanGenerationById.get(providerId) ?? 0) === authGeneration;

    set((state) => ({
      authRequestIdsByProvider: { ...state.authRequestIdsByProvider, [providerId]: requestId },
      authErrorsByProvider: { ...state.authErrorsByProvider, [providerId]: undefined },
      providerConfigs: state.providerConfigs.map((provider) =>
        provider.id === providerId
          ? { ...provider, authStatus: 'authorizing' }
          : provider
      ),
    }));

    const listeners = createLifecycleScope();
    const acquireListener = <T>(...args: Parameters<typeof listen<T>>) =>
      listen<T>(...args).then((unlisten) => listeners.own(unlisten));
    const cleanupListeners = (_unlisteners: UnlistenFn[]) => {
      try { listeners.stop(); } catch (error) {
        devLogger.warn('[providers] listener cleanup failed', { error });
      }
    };

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let unlisteners: UnlistenFn[] = [];

        const finish = (fn: () => void, unlisteners: UnlistenFn[]) => {
          if (settled) return;
          settled = true;
          cleanupListeners(unlisteners);
          fn();
        };

        providerListenerWaiters.set(requestId, () => finish(() => reject(new Error('ChatGPT login was cancelled.')), unlisteners));
        listeners.own(() => { providerListenerWaiters.delete(requestId); });

        void (async () => {
          try {
            unlisteners = await Promise.all([
              acquireListener<tauriIpc.AiAuthSuccessEvent>('ai:auth-success', (event) => {
                if (!listeners.isActive() || event.payload.request_id !== requestId) return;
                finish(() => resolve(), unlisteners);
              }),
              acquireListener<tauriIpc.AiAuthCancelledEvent>('ai:auth-cancelled', (event) => {
                if (!listeners.isActive() || event.payload.request_id !== requestId) return;
                finish(() => reject(new Error('ChatGPT login was cancelled.')), unlisteners);
              }),
              acquireListener<tauriIpc.AiAuthErrorEvent>('ai:auth-error', (event) => {
                if (!listeners.isActive() || event.payload.request_id !== requestId) return;
                const error = new Error(event.payload.message);
                (error as Error & { code?: string }).code = event.payload.code;
                finish(() => reject(error), unlisteners);
              }),
            ]);

            if (settled || !isCurrent()) {
              finish(() => resolve(), unlisteners);
              return;
            }
            await tauriIpc.aiStartChatGptAuth({ requestId, providerId });
          } catch (error) {
            finish(
              () => reject(new Error(getErrorMessage(error, 'Failed to start ChatGPT login.'))),
              unlisteners
            );
          }
        })();
      });

      if (!isCurrent()) return;
      authGeneration = beginProviderAuthTransition(providerId);
      await get().loadProviderConfigs();
      if (!isCurrent()) return;
      await get().loadProviderModels(providerId);
      if (!isCurrent()) return;
      await get().refreshModelsForProviderIfNeeded(providerId, 'manual');
    } catch (error) {
      if (!isCurrent()) return;
      authGeneration = beginProviderAuthTransition(providerId);
      const message = getErrorMessage(error, 'Failed to connect with ChatGPT.');
      const code =
        error instanceof Error && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
          ? (error as { code: string }).code
          : 'browser_open_failed';

      set((state) => ({
        authErrorsByProvider: {
          ...state.authErrorsByProvider,
          [providerId]: { code, message },
        },
        providerConfigs: state.providerConfigs.map((provider) =>
          provider.id === providerId
            ? { ...provider, authStatus: 'error' }
            : provider
        ),
      }));
      throw new Error(message);
    } finally {
      set((state) => ({
        authRequestIdsByProvider: {
          ...state.authRequestIdsByProvider,
          [providerId]: state.authRequestIdsByProvider[providerId] === requestId
            ? undefined : state.authRequestIdsByProvider[providerId],
        },
      }));
    }
  },

  cancelChatGptAuth: async (providerId: string) => {
    const requestId = get().authRequestIdsByProvider[providerId];
    if (!requestId || !tauriIpc.isTauriAvailable()) {
      return;
    }

    const authGeneration = beginProviderAuthTransition(providerId);
    providerListenerWaiters.get(requestId)?.();
    await tauriIpc.aiCancelChatGptAuth(requestId);
    if ((providerModelScanGenerationById.get(providerId) ?? 0) !== authGeneration) return;
    beginProviderAuthTransition(providerId);
    set((state) => ({
      authRequestIdsByProvider: {
        ...state.authRequestIdsByProvider,
        [providerId]: undefined,
      },
      providerConfigs: state.providerConfigs.map((provider) =>
        provider.id === providerId && provider.authStatus === 'authorizing'
          ? { ...provider, authStatus: 'unauthenticated' }
          : provider
      ),
    }));
  },

  startCopilotRuntimeDownload: async (providerId = 'copilot') => {
    if (!tauriIpc.isTauriAvailable()) {
      throw new Error('GitHub Copilot runtime download requires the desktop app.');
    }

    const provider = get().providerConfigs.find((entry) => entry.id === providerId);
    if (!provider || provider.providerType !== 'copilot') {
      throw new Error('GitHub Copilot provider not found.');
    }

    const requestId = createRequestId();
    const generation = providerModelScanGenerationById.get(providerId) ?? 0;
    const isCurrent = () => (providerModelScanGenerationById.get(providerId) ?? 0) === generation;

    set((state) => ({
      authErrorsByProvider: { ...state.authErrorsByProvider, [providerId]: undefined },
      copilotDownloadStateByProvider: {
        ...state.copilotDownloadStateByProvider,
        [providerId]: {
          requestId,
          phase: 'starting',
          message: 'Preparing GitHub Copilot download...',
          downloadedBytes: 0,
          totalBytes: null,
        },
      },
      copilotAuthStateByProvider: {
        ...state.copilotAuthStateByProvider,
        [providerId]: undefined,
      },
      connectionStatus: { ...state.connectionStatus, [providerId]: 'checking' },
    }));

    const listeners = createLifecycleScope();
    const acquireListener = <T>(...args: Parameters<typeof listen<T>>) =>
      listen<T>(...args).then((unlisten) => listeners.own(unlisten));
    const cleanupListeners = (_unlisteners: UnlistenFn[]) => {
      try { listeners.stop(); } catch (error) {
        devLogger.warn('[providers] listener cleanup failed', { error });
      }
    };

    let completedStatus: tauriIpc.CopilotStatusDto | null = null;

    try {
      completedStatus = await new Promise<tauriIpc.CopilotStatusDto | null>((resolve, reject) => {
        let settled = false;
        let unlisteners: UnlistenFn[] = [];

        const finish = (fn: () => void, activeUnlisteners: UnlistenFn[]) => {
          if (settled) return;
          settled = true;
          cleanupListeners(activeUnlisteners);
          fn();
        };

        providerListenerWaiters.set(requestId, () => finish(() => reject(new Error('GitHub Copilot runtime download was cancelled.')), unlisteners));
        listeners.own(() => { providerListenerWaiters.delete(requestId); });

        void (async () => {
          try {
            unlisteners = await Promise.all([
              acquireListener<tauriIpc.CopilotDownloadProgressEvent>(
                'ai:copilot-download-progress',
                (event) => {
                  if (event.payload.request_id !== requestId || !isCurrent()) return;
                  set((state) => ({
                    copilotDownloadStateByProvider: {
                      ...state.copilotDownloadStateByProvider,
                      [providerId]: {
                        requestId,
                        phase: event.payload.phase,
                        message: event.payload.message,
                        downloadedBytes: event.payload.downloaded_bytes,
                        totalBytes: event.payload.total_bytes,
                      },
                    },
                  }));
                }
              ),
              acquireListener<tauriIpc.CopilotDownloadCompleteEvent>(
                'ai:copilot-download-complete',
                (event) => {
                  if (!listeners.isActive() || event.payload.request_id !== requestId) return;
                  const status = event.payload.status ?? null;
                  if (status && isCurrent()) {
                    set((state) => ({
                      ...applyCopilotStatusPatch(state, providerId, status),
                      copilotDownloadStateByProvider: {
                        ...state.copilotDownloadStateByProvider,
                        [providerId]:
                          state.copilotDownloadStateByProvider[providerId]?.requestId === requestId
                            ? undefined
                            : state.copilotDownloadStateByProvider[providerId],
                      },
                    }));
                  }
                  finish(() => resolve(status), unlisteners);
                }
              ),
              acquireListener<tauriIpc.CopilotDownloadErrorEvent>('ai:copilot-download-error', (event) => {
                if (!listeners.isActive() || event.payload.request_id !== requestId) return;
                const error = new Error(event.payload.message);
                (error as Error & { code?: string }).code = event.payload.code;
                finish(() => reject(error), unlisteners);
              }),
            ]);

            if (!isCurrent()) { finish(() => resolve(null), unlisteners); return; }
            if (settled) return;
            await tauriIpc.aiDownloadCopilotRuntime({ requestId, providerId });
          } catch (error) {
            finish(
              () =>
                reject(
                  new Error(
                    getErrorMessage(error, 'Failed to start GitHub Copilot runtime download.')
                  )
                ),
              unlisteners
            );
          }
        })();
      });
    } catch (error) {
      if (!isCurrent()) return;
      const message = getErrorMessage(error, 'Failed to download GitHub Copilot runtime.');
      const isCancelled = message === 'GitHub Copilot runtime download was cancelled.';
      set((state) => ({
        authErrorsByProvider: {
          ...state.authErrorsByProvider,
          [providerId]: isCancelled
            ? undefined
            : { code: 'copilot_download_failed', message },
        },
      }));
      await get().testConnection(providerId);
      throw new Error(message);
    } finally {
      set((state) => ({
        copilotDownloadStateByProvider: {
          ...state.copilotDownloadStateByProvider,
          [providerId]:
            state.copilotDownloadStateByProvider[providerId]?.requestId === requestId
              ? undefined
              : state.copilotDownloadStateByProvider[providerId],
        },
      }));
    }

    if (!isCurrent()) return;
    const result = completedStatus
      ? {
          success: isCopilotConnected(completedStatus),
        }
      : await get().testConnection(providerId);
    if (!isCurrent()) return;
    if (result.success) {
      await get().loadProviderModels(providerId);
      if (!isCurrent()) return;
      await get().scanModelsForProvider(providerId);
    }
  },

  cancelCopilotRuntimeDownload: async (providerId: string) => {
    if (!tauriIpc.isTauriAvailable()) {
      return;
    }

    const requestId = get().copilotDownloadStateByProvider[providerId]?.requestId;
    if (!requestId) {
      return;
    }

    providerListenerWaiters.get(requestId)?.();
    await tauriIpc.aiCancelCopilotRuntimeDownload(requestId);
    set((state) => ({
      copilotDownloadStateByProvider: {
        ...state.copilotDownloadStateByProvider,
        [providerId]: undefined,
      },
    }));
    await get().testConnection(providerId);
  },

  startCopilotAuth: async (providerId = 'copilot') => {
    if (!tauriIpc.isTauriAvailable()) {
      throw new Error('GitHub Copilot authentication requires the desktop app.');
    }

    const provider = get().providerConfigs.find((entry) => entry.id === providerId);
    if (!provider || provider.providerType !== 'copilot') {
      throw new Error('GitHub Copilot provider not found.');
    }

    const requestId = createRequestId();
    let authGeneration = beginProviderAuthTransition(providerId);
    const isCurrent = () => (providerModelScanGenerationById.get(providerId) ?? 0) === authGeneration;

    set((state) => ({
      authErrorsByProvider: { ...state.authErrorsByProvider, [providerId]: undefined },
      copilotAuthStateByProvider: {
        ...state.copilotAuthStateByProvider,
        [providerId]: {
          requestId,
          phase: 'starting',
          message: 'Starting GitHub Copilot login...',
          verificationUrl: null,
          userCode: null,
        },
      },
      connectionStatus: { ...state.connectionStatus, [providerId]: 'checking' },
    }));

    const listeners = createLifecycleScope();
    const acquireListener = <T>(...args: Parameters<typeof listen<T>>) =>
      listen<T>(...args).then((unlisten) => listeners.own(unlisten));
    const cleanupListeners = (_unlisteners: UnlistenFn[]) => {
      try { listeners.stop(); } catch (error) {
        devLogger.warn('[providers] listener cleanup failed', { error });
      }
    };

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let unlisteners: UnlistenFn[] = [];

        const finish = (fn: () => void, activeUnlisteners: UnlistenFn[]) => {
          if (settled) return;
          settled = true;
          cleanupListeners(activeUnlisteners);
          fn();
        };

        providerListenerWaiters.set(requestId, () => finish(() => reject(new Error('GitHub Copilot login was cancelled.')), unlisteners));
        listeners.own(() => { providerListenerWaiters.delete(requestId); });

        void (async () => {
          try {
            unlisteners = await Promise.all([
              acquireListener<tauriIpc.CopilotAuthProgressEvent>('ai:copilot-auth-progress', (event) => {
                if (event.payload.request_id !== requestId || !isCurrent()) return;
                set((state) => ({
                  copilotAuthStateByProvider: {
                    ...state.copilotAuthStateByProvider,
                    [providerId]: {
                      requestId,
                      phase: event.payload.phase,
                      message: event.payload.message,
                      verificationUrl: event.payload.verification_url,
                      userCode: event.payload.user_code,
                    },
                  },
                }));
              }),
              acquireListener<tauriIpc.CopilotAuthCompleteEvent>('ai:copilot-auth-complete', (event) => {
                if (!listeners.isActive() || event.payload.request_id !== requestId) return;
                finish(() => resolve(), unlisteners);
              }),
              acquireListener<tauriIpc.CopilotAuthCancelledEvent>(
                'ai:copilot-auth-cancelled',
                (event) => {
                  if (!listeners.isActive() || event.payload.request_id !== requestId) return;
                  finish(
                    () => reject(new Error('GitHub Copilot login was cancelled.')),
                    unlisteners
                  );
                }
              ),
              acquireListener<tauriIpc.CopilotAuthErrorEvent>('ai:copilot-auth-error', (event) => {
                if (!listeners.isActive() || event.payload.request_id !== requestId) return;
                const error = new Error(event.payload.message);
                (error as Error & { code?: string }).code = event.payload.code;
                finish(() => reject(error), unlisteners);
              }),
            ]);

            if (settled || !isCurrent()) {
              finish(() => resolve(), unlisteners);
              return;
            }
            await tauriIpc.aiStartCopilotAuth({ requestId, providerId });
          } catch (error) {
            finish(
              () =>
                reject(
                  new Error(getErrorMessage(error, 'Failed to start GitHub Copilot login.'))
                ),
              unlisteners
            );
          }
        })();
      });
    } catch (error) {
      if (!isCurrent()) return;
      authGeneration = beginProviderAuthTransition(providerId);
      const message = getErrorMessage(error, 'Failed to connect with GitHub Copilot.');
      const isCancelled = message === 'GitHub Copilot login was cancelled.';
      const code =
        error instanceof Error && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
          ? (error as { code: string }).code
          : 'copilot_auth_failed';
      set((state) => ({
        authErrorsByProvider: {
          ...state.authErrorsByProvider,
          [providerId]:
            isCancelled
              ? undefined
              : {
                  code,
                  message,
                },
        },
      }));
      await get().testConnection(providerId);
      throw new Error(message);
    } finally {
      set((state) => ({
        copilotAuthStateByProvider: {
          ...state.copilotAuthStateByProvider,
          [providerId]:
            state.copilotAuthStateByProvider[providerId]?.requestId === requestId
              ? undefined
              : state.copilotAuthStateByProvider[providerId],
        },
      }));
    }

    if (!isCurrent()) return;
    authGeneration = beginProviderAuthTransition(providerId);
    const result = await get().testConnection(providerId);
    if (!isCurrent()) return;
    if (result.success) {
      await get().loadProviderModels(providerId);
      if (!isCurrent()) return;
      await get().scanModelsForProvider(providerId);
    }
  },

  cancelCopilotAuth: async (providerId: string) => {
    if (!tauriIpc.isTauriAvailable()) {
      return;
    }

    const requestId = get().copilotAuthStateByProvider[providerId]?.requestId;
    if (!requestId) {
      return;
    }

    const authGeneration = beginProviderAuthTransition(providerId);
    providerListenerWaiters.get(requestId)?.();
    try {
      await tauriIpc.aiCancelCopilotAuth(requestId);
    } finally {
      if ((providerModelScanGenerationById.get(providerId) ?? 0) === authGeneration) {
        beginProviderAuthTransition(providerId);
        set((state) => ({
          copilotAuthStateByProvider: { ...state.copilotAuthStateByProvider, [providerId]: undefined },
        }));
        await get().testConnection(providerId);
      }
    }
  },

  disconnectProviderAuth: async (providerId: string) => {
    if (!tauriIpc.isTauriAvailable()) {
      throw new Error('Provider auth disconnect requires the desktop app.');
    }

    const provider = get().providerConfigs.find((entry) => entry.id === providerId);
    if (provider?.providerType === 'copilot') {
      throw new Error('GitHub Copilot sign-out is managed in your terminal. Run `copilot logout` there.');
    }

    let authGeneration = beginProviderAuthTransition(providerId);
    return enqueueProviderMutation(providerId, async () => {
      authGeneration = beginProviderAuthTransition(providerId);
      providerTransportMutations.add(providerId);
      set((state) => ({ ...clearProviderReachability(state, providerId), isLoadingModels: false }));
      try {
        const updated = normalizeDbProviderConfig(await enqueueProviderModelPersistence(
          providerId,
          () => tauriIpc.aiDisconnectProviderAuth(providerId),
        ));
        if ((providerModelScanGenerationById.get(providerId) ?? 0) !== authGeneration) return updated;
        authGeneration = beginProviderAuthTransition(providerId);
        set((state) => ({
          providerConfigs: state.providerConfigs.map((entry) => entry.id === providerId ? updated : entry),
          ...clearProviderReachability(state, providerId),
          authErrorsByProvider: { ...state.authErrorsByProvider, [providerId]: undefined },
          modelsByProvider: {
            ...state.modelsByProvider,
            [providerId]: (state.modelsByProvider[providerId] || []).filter((model) => model.isManual),
          },
        }));
        await get().loadProviderConfigs();
        return updated;
      } catch (error) {
        throw new Error(getErrorMessage(error, 'Failed to disconnect provider auth.'));
      } finally {
        providerTransportMutations.delete(providerId);
      }
    });
  },

  testConnection: async (providerId: string, lifecycle?: LifecycleContext) => {
    lifecycle?.assertActive();
    const requestVersion = (providerConnectionRequestVersionById.get(providerId) ?? 0) + 1;
    providerConnectionRequestVersionById.set(providerId, requestVersion);
    const generation = providerModelScanGenerationById.get(providerId) ?? 0;
    const isCurrent = () => !isProviderTransportUnavailable(providerId) &&
      providerConnectionRequestVersionById.get(providerId) === requestVersion &&
      (providerModelScanGenerationById.get(providerId) ?? 0) === generation;
    const obsoleteResult = { success: false, message: 'Provider configuration changed. Retry the connection check.', status: 'unknown' as const };
    if (!isCurrent()) return obsoleteResult;
    const { providerConfigs, resolveProviderApiKey } = get();
    const config = providerConfigs.find((c) => c.id === providerId);

    if (!config) {
      return { success: false, message: 'Provider not found', status: 'unknown' };
    }

    set((state) => ({
      ...withReachabilityRecord(state, providerId, {
        status: 'checking',
        lastVerifiedBy: isLinkedProviderType(config.providerType) ? 'linked_auth' : undefined,
      }),
    }));

    if (isLinkedProviderType(config.providerType)) {
      if (config.providerType !== 'copilot' && config.authStatus === 'authorizing') {
        return {
          success: false,
          message: 'Browser login is in progress.',
          status: 'checking',
        };
      }

      if (config.providerType === 'copilot') {
        if (!tauriIpc.isTauriAvailable()) {
          const message = 'GitHub Copilot status checks require the desktop app.';
          set((state) => ({
            ...withReachabilityRecord(state, providerId, {
              status: 'unreachable',
              lastVerifiedBy: 'linked_auth',
              lastError: message,
            }),
          }));

          return { success: false, message, status: 'unreachable', source: 'linked_auth' };
        }

        try {
          const status = await tauriIpc.aiGetCopilotStatus(providerId);
          lifecycle?.assertActive();
          if (!isCurrent()) return obsoleteResult;
          const success = isCopilotConnected(status);
          const message = getCopilotStatusMessage(status);

          set((state) => ({
            ...applyCopilotStatusPatch(state, providerId, status),
          }));

          return {
            success,
            message,
            status: success ? 'reachable' : 'unreachable',
            source: 'linked_auth',
          };
        } catch (error) {
          lifecycle?.assertActive();
          if (!isCurrent()) return obsoleteResult;
          const message = getErrorMessage(error, 'Failed to check GitHub Copilot status.');
          set((state) => ({
            ...withReachabilityRecord(state, providerId, {
              status: 'unreachable',
              lastVerifiedBy: 'linked_auth',
              lastError: message,
            }),
            copilotStatusByProvider: {
              ...state.copilotStatusByProvider,
              [providerId]: undefined,
            },
            authErrorsByProvider: {
              ...state.authErrorsByProvider,
              [providerId]: { code: 'copilot_health_failed', message },
            },
          }));

          return {
            success: false,
            message,
            status: 'unreachable',
            source: 'linked_auth',
          };
        }
      }

      const success = providerHasAuthSession(config);
      const message =
        success
          ? `ChatGPT linked${config.planType ? ` (${config.planType})` : ''}.`
          : 'Not linked. Use Connect with ChatGPT.';

      set((state) => ({
        ...withReachabilityRecord(state, providerId, {
          status: success ? 'reachable' : 'unreachable',
          lastVerifiedBy: 'linked_auth',
          lastError: success ? undefined : message,
        }),
      }));

      return {
        success,
        message,
        status: success ? 'reachable' : 'unreachable',
        source: 'linked_auth',
      };
    }

    let providerApi: typeof import('../services/providerApi');
    try {
      providerApi = await import('../services/providerApi');
    } catch (error) {
      lifecycle?.assertActive();
      if (!isCurrent()) return obsoleteResult;
      const message = getErrorMessage(error, 'Failed to load provider connection probe.');
      set((state) => withReachabilityRecord(state, providerId, {
        status: 'unreachable',
        lastError: message,
      }));
      return { success: false, message, status: 'unreachable' };
    }
    lifecycle?.assertActive();
    if (!isCurrent()) return obsoleteResult;
    const apiKey = config.isLocal ? undefined : await resolveProviderApiKey(providerId);
    lifecycle?.assertActive();
    if (!isCurrent()) return obsoleteResult;
    const { selectedProviderId, selectedModelId, modelsByProvider } = get();
    const probeModels = getReachabilityProbeModels({
      providerId,
      selectedProviderId,
      selectedModelId,
      modelsByProvider,
    });
    const result = await providerApi.probeProviderReachability({
      baseUrl: config.baseUrl,
      apiKey,
      providerId: config.providerType,
      providerType: config.providerType,
      preferredModelId: probeModels.preferredModelId,
      modelIds: probeModels.modelIds,
      timeout: 5000,
    });
    lifecycle?.assertActive();
    if (!isCurrent()) return obsoleteResult;

    set((state) => ({
      ...withReachabilityRecord(state, providerId, {
        status: result.status,
        lastVerifiedBy: result.source,
        lastError: result.success ? undefined : result.message,
        modelIdUsed: result.modelIdUsed,
      }),
    }));

    return {
      success: result.success,
      message: result.message,
      status: result.status,
      source: result.source,
      modelIdUsed: result.modelIdUsed,
    };
  },
}));
