import { isDemoBuild } from '../../../../demoMode';
import React, { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { providerHasCredentials, useProviderStore } from '../../../../stores/useProviderStore';
import { useAppStore } from '../../../../stores/useAppStore';
import { SettingsEmptyState } from '../../../shared/SettingsEmptyState';
import { Icon } from '../../../ui/Icon';
import { Button } from '../../../ui/Button';
import { ConfirmPromptModal } from '../../../ui/ConfirmPromptModal';
import { Input } from '../../../ui/Input';
import { DialogContext } from '../../../ui/Dialog';
import { Switch } from '../../../ui/Switch';
import { ConnectionIdentity } from './ConnectionRow';
import { providerLogo } from '../../../../config/providerLogos';
import { notify } from '../../../ui/toastService';
import { cn } from '../../../../utils/cn';
import {
  metadataModelConfigsEqual,
  normalizeMetadataModelConfig,
  resolveMetadataModelReasoningEfforts,
  type MetadataModelConfig,
} from '../../../../services/metadataModelConfig';
import {
  loadMetadataModelConfig,
  saveMetadataModelConfig,
  subscribeMetadataModelConfig,
} from '../../../../services/metadataModelPreference';
import type { AIModel, ReasoningEffort } from '../../../../types';
import { MetadataModelConfigPersistence } from './metadataModelConfigPersistence';
import { getReasoningEffortLabel } from '../../../ai/reasoningLabels';
import {
  normalizeReasoningEfforts,
  normalizeReasoningEffortValue,
} from '../../../../services/reasoningCatalog';
import {
  getModelContextCatalogStatus,
  listProviderCatalogModels,
  MODEL_CONTEXT_CATALOG_TTL_MS,
  refreshModelContextCatalog,
  subscribeModelContextCatalogStatus,
  type ModelContextCatalogStatus,
} from '../../../../services/modelContextCatalog';
import {
  SettingsCollectionHeader,
  SettingsSearchEmpty,
  useSettingsSearch,
} from '../../search/SettingsSearch';

const getErrorMessage = (error: unknown, fallback: string): string => {
  if (error instanceof Error && error.message.trim()) return error.message;
  if (typeof error === 'string' && error.trim()) return error;
  return fallback;
};

const MANUAL_MODEL_MENU_WIDTH = 168;
const MANUAL_MODEL_MENU_HEIGHT = 88;
const MANUAL_MODEL_MENU_GAP = 6;
const MANUAL_MODEL_MENU_VIEWPORT_PADDING = 12;
const STANDARD_REASONING_EFFORTS: ReasoningEffort[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

const getManualModelMenuPosition = (
  trigger: HTMLElement | null
): { top: number; left: number } => {
  if (!trigger || typeof window === 'undefined') {
    return {
      top: MANUAL_MODEL_MENU_VIEWPORT_PADDING,
      left: MANUAL_MODEL_MENU_VIEWPORT_PADDING,
    };
  }

  const rect = trigger.getBoundingClientRect();
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const preferredLeft = rect.right - MANUAL_MODEL_MENU_WIDTH;
  const left = Math.min(
    Math.max(MANUAL_MODEL_MENU_VIEWPORT_PADDING, preferredLeft),
    viewportWidth - MANUAL_MODEL_MENU_WIDTH - MANUAL_MODEL_MENU_VIEWPORT_PADDING
  );
  const wouldOverflowBottom =
    rect.bottom + MANUAL_MODEL_MENU_GAP + MANUAL_MODEL_MENU_HEIGHT >
    viewportHeight - MANUAL_MODEL_MENU_VIEWPORT_PADDING;
  const preferredTop = wouldOverflowBottom
    ? rect.top - MANUAL_MODEL_MENU_HEIGHT - MANUAL_MODEL_MENU_GAP
    : rect.bottom + MANUAL_MODEL_MENU_GAP;
  const top = Math.min(
    Math.max(MANUAL_MODEL_MENU_VIEWPORT_PADDING, preferredTop),
    viewportHeight - MANUAL_MODEL_MENU_HEIGHT - MANUAL_MODEL_MENU_VIEWPORT_PADDING
  );

  return { top, left };
};

const formatContextWindowTokens = (tokens?: number): string | null => {
  if (!tokens || !Number.isFinite(tokens)) return null;
  if (tokens >= 1_000_000) {
    return `${Number((tokens / 1_000_000).toFixed(1)).toLocaleString()}m`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000).toLocaleString()}k`;
  }
  return tokens.toLocaleString();
};

const parseContextWindowInput = (value: string): number | null => {
  const normalized = value.replace(/[,_\s]/g, '');
  if (!normalized) return null;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : null;
};

interface BulkResult {
  enabled: boolean;
  total: number;
  failedIds: Set<string>;
}

export const ModelsSettings: React.FC = () => {
  const manualModelMenuId = useId();
  const { t } = useTranslation();
  const dialogContext = useContext(DialogContext);
  const setSettingsTab = useAppStore((state) => state.setSettingsTab);
  const { matches, query } = useSettingsSearch();
  const {
    providerConfigs,
    modelsByProvider,
    providerSettingsById,
    setProviderModelEnabled,
    setAllProviderModelsEnabled,
    addManualModel,
    updateManualModel,
    deleteManualModel,
    resetProviderModelContextOverflowLimit,
    setProviderModelContextWindowOverride,
    updateProviderSettings,
    scanModelsForProviderWithResult,
    refreshLoadedModelContextCatalog,
    getAvailableReasoningEfforts,
  } = useProviderStore();

  const bulkInFlight = React.useRef(new Set<string>());
  const [bulkPending, setBulkPending] = useState<string[]>([]);
  const [bulkResults, setBulkResults] = useState<Record<string, BulkResult | undefined>>({});
  const [manualModelEditor, setManualModelEditor] = useState<{
    providerId: string;
    originalModelId: string | null;
  } | null>(null);
  const [activeManualModelActions, setActiveManualModelActions] = useState<{
    providerId: string;
    modelId: string;
    label: string;
    position: { top: number; left: number };
  } | null>(null);
  const [manualModelPendingDelete, setManualModelPendingDelete] = useState<{
    providerId: string;
    modelId: string;
    label: string;
  } | null>(null);
  const [manualModelId, setManualModelId] = useState('');
  const [manualModelName, setManualModelName] = useState('');
  const [catalogSuggestionsOpen, setCatalogSuggestionsOpen] = useState(false);
  const [catalogSuggestionIndex, setCatalogSuggestionIndex] = useState(-1);
  const suggestedNameRef = useRef<string | null>(null);
  const catalogSuggestionsId = useId();
  const [manualReasoningConfigurable, setManualReasoningConfigurable] = useState(false);
  const [manualReasoningEfforts, setManualReasoningEfforts] = useState<ReasoningEffort[]>([]);
  const [manualDefaultReasoningEffort, setManualDefaultReasoningEffort] =
    useState<ReasoningEffort | null>(null);
  const [manualCustomReasoningEffort, setManualCustomReasoningEffort] = useState('');
  const [contextWindowEditor, setContextWindowEditor] = useState<{
    providerId: string;
    modelId: string;
    label: string;
    currentTokens?: number;
    source?: string;
  } | null>(null);
  const [contextWindowInput, setContextWindowInput] = useState('');
  const [isSavingManualModel, setIsSavingManualModel] = useState(false);
  const [isDeletingManualModel, setIsDeletingManualModel] = useState(false);
  const [isSavingContextWindow, setIsSavingContextWindow] = useState(false);
  const [providerFilter, setProviderFilter] = useState('');
  const [syncingProvider, setSyncingProvider] = useState<string | null>(null);
  const [catalogStatus, setCatalogStatus] = useState<ModelContextCatalogStatus>(
    () => getModelContextCatalogStatus(),
  );
  const [isRefreshingCatalog, setIsRefreshingCatalog] = useState(false);
  const [metadataModelConfig, setMetadataModelConfig] = useState<MetadataModelConfig | null>(null);
  const manualModelActionsRef = useRef<HTMLDivElement | null>(null);
  const manualModelActionsTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => subscribeModelContextCatalogStatus(setCatalogStatus), []);

  useEffect(() => {
    if (!catalogStatus.lastFetchedAt || catalogStatus.stale) return;
    const expiresAt = Date.parse(catalogStatus.lastFetchedAt) + MODEL_CONTEXT_CATALOG_TTL_MS;
    const timeout = window.setTimeout(
      () => setCatalogStatus(getModelContextCatalogStatus()),
      Math.max(0, expiresAt - Date.now()) + 25,
    );
    return () => window.clearTimeout(timeout);
  }, [catalogStatus.lastFetchedAt, catalogStatus.stale]);
  const [metadataModelConfigPersistence] = useState(
    () => new MetadataModelConfigPersistence({
      save: saveMetadataModelConfig,
      applyConfig: setMetadataModelConfig,
      onSaveError: (error) => {
        notify.error(
          getErrorMessage(error, t('models.metadataPreferenceSaveFailed', 'Failed to save metadata model preference'))
        );
      },
    })
  );

  const refreshCatalog = useCallback(async (providerId?: string) => {
    setIsRefreshingCatalog(true);
    try {
      const status = await refreshModelContextCatalog({ force: true });
      if (!status.error) await refreshLoadedModelContextCatalog(providerId);
      setCatalogStatus(status);
      return status;
    } finally {
      setIsRefreshingCatalog(false);
    }
  }, [refreshLoadedModelContextCatalog]);

  const syncProvider = async (providerId: string) => {
    setSyncingProvider(providerId);
    try {
      const catalog = await refreshCatalog(providerId);
      const result = await scanModelsForProviderWithResult(providerId);
      if (result.status === 'cancelled') return;
      if (result.status === 'error') {
        notify.error(result.message || t('models.refreshFailed', 'Failed to refresh models'));
      } else if (!catalog.error) {
        notify.success(t('models.modelsRefreshed', 'Models refreshed'));
      }
    } catch (error) {
      notify.error(getErrorMessage(error, t('models.refreshFailed', 'Failed to refresh models')));
    } finally {
      setSyncingProvider(null);
    }
  };

  const catalogStatusLabel = catalogStatus.lastFetchedAt
    ? catalogStatus.stale
      ? t('models.catalogStale', 'Catalog last synchronized {{time}}. Update overdue.', {
          time: new Date(catalogStatus.lastFetchedAt).toLocaleString(),
        })
      : t('models.catalogFresh', 'Catalog synchronized {{time}}.', {
          time: new Date(catalogStatus.lastFetchedAt).toLocaleString(),
        })
    : t('models.catalogMissing', 'Using the built-in catalog');

  const handleProviderSettingsChange = async (
    providerId: string,
    updates: Parameters<typeof updateProviderSettings>[1]
  ) => {
    try {
      await updateProviderSettings(providerId, updates);
    } catch (error) {
      notify.error(
        getErrorMessage(error, t('models.updateFailed', 'Failed to save model settings'))
      );
    }
  };

  const handleProviderModelEnabledChange = async (
    providerId: string,
    modelId: string,
    enabled: boolean
  ) => {
    try {
      await setProviderModelEnabled(providerId, modelId, enabled);
    } catch (error) {
      notify.error(
        getErrorMessage(error, t('models.updateFailed', 'Failed to update model'))
      );
    }
  };

  const handleVisibleModelsEnabledChange = async (
    providerId: string,
    enabled: boolean,
    filteredTargets?: AIModel[],
    retry?: BulkResult
  ) => {
    if (bulkInFlight.current.has(providerId)) return;
    bulkInFlight.current.add(providerId);
    setBulkPending([...bulkInFlight.current]);
    try {
      if (!filteredTargets) {
        await setAllProviderModelsEnabled(providerId, enabled);
        setBulkResults((results) => ({ ...results, [providerId]: undefined }));
        return;
      }
      // Keep failures outside the current filter available for a later retry.
      const failedIds = new Set(retry?.failedIds);
      for (const model of filteredTargets) {
        try {
          await setProviderModelEnabled(providerId, model.id, enabled);
          failedIds.delete(model.id);
        } catch {
          failedIds.add(model.id);
        }
      }
      setBulkResults((results) => ({
        ...results,
        [providerId]: { enabled, total: retry?.total ?? filteredTargets.length, failedIds },
      }));
    } catch (error) {
      notify.error(getErrorMessage(error, t('models.updateFailed', 'Failed to update models')));
    } finally {
      bulkInFlight.current.delete(providerId);
      setBulkPending([...bulkInFlight.current]);
    }
  };

  const providers = providerConfigs;
  const connectedProviders = providers.filter(providerHasCredentials);
  const disconnectedProviders = providers.filter((provider) => !providerHasCredentials(provider));
  const selectedProvider = providers.find((provider) => provider.id === providerFilter);
  const visibleProviders = selectedProvider ? [selectedProvider] : connectedProviders;
  const filteredProviderModels = visibleProviders.flatMap((provider) => {
    const allModels = modelsByProvider[provider.id] || [];
    const showFreeOnly =
      provider.providerType === 'openrouter' && providerSettingsById[provider.id]?.filterFreeModels;
    const providerMatches = matches(provider.name, provider.id, provider.providerType);
    const matchingModels = providerMatches
      ? allModels
      : allModels.filter((model) =>
          matches(
            model.name,
            model.id,
            model.provider_id,
            model.description,
            model.owned_by,
            ...(model.capabilities ?? [])
          )
        );
    if (!providerMatches && matchingModels.length === 0) return [];
    // Keep the free-only filter accessible when it hides the search results.
    const models = showFreeOnly ? matchingModels.filter((model) => model.isFree) : matchingModels;
    return [{ provider, models, showFreeOnly: !!showFreeOnly, isFiltered: !!showFreeOnly || !!query.trim() }];
  });
  const hasSearchResults = filteredProviderModels.length > 0;
  const enabledCommitProviders = connectedProviders.filter((provider) =>
    modelsByProvider[provider.id]?.some((model) => model.isEnabled !== false)
  );
  const normalizedMetadataModelConfig = normalizeMetadataModelConfig(metadataModelConfig, {
    providerConfigs: enabledCommitProviders,
    modelsByProvider,
    getAvailableReasoningEfforts,
  });
  const activeMetadataModelConfig = normalizedMetadataModelConfig ?? metadataModelConfig;
  const dedicatedCommitProviderId = activeMetadataModelConfig?.mode === 'dedicated'
    ? activeMetadataModelConfig.providerId
    : enabledCommitProviders[0]?.id ?? '';
  const dedicatedCommitModels = dedicatedCommitProviderId
    ? (modelsByProvider[dedicatedCommitProviderId] || []).filter((model) => model.isEnabled !== false)
    : [];
  const dedicatedCommitModelId = activeMetadataModelConfig?.mode === 'dedicated'
    ? activeMetadataModelConfig.modelId
    : dedicatedCommitModels[0]?.id ?? '';
  const dedicatedCommitReasoningEfforts = resolveMetadataModelReasoningEfforts(
    dedicatedCommitProviderId || null,
    dedicatedCommitModelId || null,
    {
      providerConfigs: enabledCommitProviders,
      modelsByProvider,
      getAvailableReasoningEfforts,
    }
  );
  const isMetadataReasoningUnavailable = dedicatedCommitReasoningEfforts.length === 0;
  const isEditingManualModel =
    manualModelEditor !== null && manualModelEditor.originalModelId !== null;
  const manualCustomReasoningCandidate = normalizeReasoningEffortValue(
    manualCustomReasoningEffort.trim()
  );
  const getContextWindowSourceLabel = (source?: AIModel['contextWindowSource']): string => {
    switch (source) {
      case 'user_override':
        return t('models.contextWindowSourceUser', 'Set');
      case 'provider_metadata':
      case 'model_metadata':
        return t('models.contextWindowSourceProvider', 'Provider');
      case 'models_dev':
        return t('models.contextWindowSourceCatalog', 'Catalog');
      case 'provider_overflow_error':
        return t('models.contextWindowSourceLearned', 'Learned');
      case 'macro_fallback':
      default:
        return t('models.contextWindowSourceEstimated', 'Estimated');
    }
  };

  useEffect(() => {
    let disposed = false;
    const hydrationVersion = metadataModelConfigPersistence.getVersion();
    void loadMetadataModelConfig()
      .then((modelConfig) => {
        if (!disposed) metadataModelConfigPersistence.hydrate(modelConfig, hydrationVersion);
      })
      .catch((error) => {
        if (!disposed) {
          notify.error(
            getErrorMessage(error, t('models.metadataPreferenceLoadFailed', 'Failed to load metadata model preference'))
          );
        }
      });
    return () => {
      disposed = true;
    };
  }, [metadataModelConfigPersistence, t]);

  useEffect(() => {
    const unsubscribe = subscribeMetadataModelConfig((config) => {
      metadataModelConfigPersistence.acceptExternal(config);
    });
    return unsubscribe;
  }, [metadataModelConfigPersistence]);

  const saveCommitModelConfig = useCallback((config: MetadataModelConfig) => {
    void metadataModelConfigPersistence.persist(config);
  }, [metadataModelConfigPersistence]);

  useEffect(() => {
    if (!metadataModelConfig || !normalizedMetadataModelConfig) return;
    if (metadataModelConfigsEqual(metadataModelConfig, normalizedMetadataModelConfig)) {
      return;
    }
    saveCommitModelConfig(normalizedMetadataModelConfig);
  }, [normalizedMetadataModelConfig, saveCommitModelConfig, metadataModelConfig]);

  const manualProvider = providerConfigs.find((provider) => provider.id === manualModelEditor?.providerId);
  const providerCatalogModels = useMemo(() => manualProvider && !manualModelEditor?.originalModelId
    ? listProviderCatalogModels({
        providerType: manualProvider.providerType,
        providerId: manualProvider.id,
        baseUrl: manualProvider.baseUrl,
      })
    : [],
    // A catalog synchronization replaces the service snapshot without changing the provider.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [manualProvider, manualModelEditor?.originalModelId, catalogStatus]);
  const catalogQuery = manualModelId.trim().toLowerCase();
  const catalogSuggestions = providerCatalogModels.filter((model) =>
    model.id.toLowerCase().includes(catalogQuery) || model.name.toLowerCase().includes(catalogQuery)
  ).slice(0, 8);
  const showCatalogSuggestions = catalogSuggestionsOpen && catalogSuggestions.length > 0;
  const activeCatalogSuggestion = showCatalogSuggestions ? catalogSuggestions[catalogSuggestionIndex] : undefined;
  useEffect(() => {
    if (!showCatalogSuggestions || !dialogContext) return;
    return dialogContext.registerEscapeHandler(() => {
      setCatalogSuggestionsOpen(false);
      setCatalogSuggestionIndex(-1);
    });
  }, [showCatalogSuggestions, dialogContext]);
  useEffect(() => {
    if (!activeCatalogSuggestion) return;
    document.getElementById(`${catalogSuggestionsId}-${catalogSuggestionIndex}`)
      ?.scrollIntoView?.({ block: 'nearest' });
  }, [activeCatalogSuggestion, catalogSuggestionIndex, catalogSuggestionsId]);
  const selectCatalogSuggestion = (model: typeof catalogSuggestions[number]) => {
    setManualModelId(model.id);
    if (!manualModelName.trim() || manualModelName === suggestedNameRef.current) {
      setManualModelName(model.name);
      suggestedNameRef.current = model.name;
    }
    setCatalogSuggestionsOpen(false);
    setCatalogSuggestionIndex(-1);
  };

  const closeManualModelEditor = () => {
    setManualModelEditor(null);
    setManualModelId('');
    setManualModelName('');
    suggestedNameRef.current = null;
    setCatalogSuggestionsOpen(false);
    setCatalogSuggestionIndex(-1);
    setManualReasoningConfigurable(false);
    setManualReasoningEfforts([]);
    setManualDefaultReasoningEffort(null);
    setManualCustomReasoningEffort('');
  };

  const resetManualModelEditor = () => {
    if (isSavingManualModel) return;
    closeManualModelEditor();
  };

  const openAddManualModel = (providerId: string) => {
    setManualModelEditor({ providerId, originalModelId: null });
    setManualModelId('');
    setManualModelName('');
    suggestedNameRef.current = null;
    setCatalogSuggestionsOpen(false);
    setCatalogSuggestionIndex(-1);
    setManualReasoningConfigurable(false);
    setManualReasoningEfforts([]);
    setManualDefaultReasoningEffort(null);
    setManualCustomReasoningEffort('');
    setActiveManualModelActions(null);
  };

  const openEditManualModel = (providerId: string, model: AIModel) => {
    const manualCapability = model.reasoningCapability?.source === 'manual_override'
      ? model.reasoningCapability
      : null;
    setManualModelEditor({ providerId, originalModelId: model.id });
    setManualModelId(model.id);
    setManualModelName(model.name === model.id ? '' : model.name);
    setManualReasoningConfigurable(!!manualCapability?.configurable);
    setManualReasoningEfforts(manualCapability?.reasoningEfforts ?? []);
    setManualDefaultReasoningEffort(manualCapability?.defaultReasoningEffort ?? null);
    setManualCustomReasoningEffort('');
    setActiveManualModelActions(null);
  };

  const addManualReasoningEffort = (effort: ReasoningEffort) => {
    if (!effort || manualReasoningEfforts.includes(effort)) return;
    const nextEfforts = normalizeReasoningEfforts([...manualReasoningEfforts, effort]);
    setManualReasoningEfforts(nextEfforts);
    setManualDefaultReasoningEffort((current) => current ?? nextEfforts[0]);
  };

  const removeManualReasoningEffort = (effort: ReasoningEffort) => {
    const nextEfforts = manualReasoningEfforts.filter((candidate) => candidate !== effort);
    setManualReasoningEfforts(nextEfforts);
    setManualDefaultReasoningEffort((current) =>
      current === effort ? nextEfforts[0] ?? null : current
    );
  };

  const moveManualReasoningEffort = (index: number, direction: -1 | 1) => {
    const nextIndex = index + direction;
    if (nextIndex < 0 || nextIndex >= manualReasoningEfforts.length) return;
    const currentEffort = manualReasoningEfforts[index];
    const adjacentEffort = manualReasoningEfforts[nextIndex];
    if (
      STANDARD_REASONING_EFFORTS.includes(currentEffort) ||
      STANDARD_REASONING_EFFORTS.includes(adjacentEffort)
    ) {
      return;
    }
    const nextEfforts = [...manualReasoningEfforts];
    [nextEfforts[index], nextEfforts[nextIndex]] = [nextEfforts[nextIndex], nextEfforts[index]];
    setManualReasoningEfforts(nextEfforts);
  };

  const closeContextWindowEditor = () => {
    setContextWindowEditor(null);
    setContextWindowInput('');
  };

  const openContextWindowEditor = (
    providerId: string,
    model: AIModel,
  ) => {
    setContextWindowEditor({
      providerId,
      modelId: model.id,
      label: model.name || model.id,
      currentTokens: model.contextWindowTokens,
      source: model.contextWindowSource,
    });
    setContextWindowInput(model.contextWindowTokens ? String(model.contextWindowTokens) : '');
  };

  useEffect(() => {
    if (!activeManualModelActions || !manualModelActionsRef.current) return;
    const menu = manualModelActionsRef.current;
    const trigger = manualModelActionsTriggerRef.current;
    const closeAndRestoreFocus = () => {
      setActiveManualModelActions(null);
      trigger?.focus({ preventScroll: true });
    };
    const unregisterPortal = dialogContext?.registerPortal(menu);
    const unregisterEscape = dialogContext?.registerEscapeHandler(closeAndRestoreFocus);
    menu.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true });

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menu.contains(target) || trigger?.contains(target)) return;
      setActiveManualModelActions(null);
    };
    const handleFocusIn = (event: FocusEvent) => {
      if (!menu.contains(event.target as Node) && event.target !== trigger) {
        setActiveManualModelActions(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !dialogContext) {
        event.preventDefault();
        event.stopPropagation();
        closeAndRestoreFocus();
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('focusin', handleFocusIn);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', closeAndRestoreFocus);
    window.addEventListener('scroll', closeAndRestoreFocus, true);

    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('focusin', handleFocusIn);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', closeAndRestoreFocus);
      window.removeEventListener('scroll', closeAndRestoreFocus, true);
      unregisterEscape?.();
      unregisterPortal?.();
      if (menu.contains(document.activeElement) || document.activeElement === document.body) {
        trigger?.focus({ preventScroll: true });
      }
    };
  }, [activeManualModelActions, dialogContext]);

  if (providers.length === 0) {
    return (
      <SettingsEmptyState
        className="animate-in fade-in duration-300"
        icon="layers"
        title={t('models.noProvidersTitle', 'Add a provider before adding models')}
        description={t('models.noProviders', 'Models must be connected to a configured provider.')}
        action={<Button onClick={() => setSettingsTab('providers')}>
          <Icon name="plus" size={14} className="mr-2" />
          {t('providers.add', 'Add Provider')}
        </Button>}
      />
    );
  }

  return (
    <div className="space-y-5 animate-fade-in">
      <section
        id="metadata-generation-model-settings"
        data-settings-section="metadata-generation"
        className="settings-group"
      >
        <div className="settings-row min-h-14">
          <h3
            id="metadata-model-title"
            className="min-w-0 flex-1 basis-44 text-balance text-sm font-medium"
            title={t('models.metadataGenerationDescription', 'Generate titles, summaries, commit messages, plan names and feature names.')}
          >
            {t('models.metadataGenerationTitle', 'Titles, summaries and commits')}
          </h3>
          <div className="settings-segments" role="group" aria-labelledby="metadata-model-title">
            <button
              type="button"
              aria-pressed={activeMetadataModelConfig?.mode !== 'dedicated'}
              onClick={() => saveCommitModelConfig({ mode: 'conversation' })}
            >
              {t('models.metadataUseConversationModel', 'Chat model')}
            </button>
            <button
              type="button"
              aria-pressed={activeMetadataModelConfig?.mode === 'dedicated'}
              disabled={!dedicatedCommitProviderId || !dedicatedCommitModelId}
              onClick={() => {
                if (!dedicatedCommitProviderId || !dedicatedCommitModelId) return;
                saveCommitModelConfig({
                  mode: 'dedicated',
                  providerId: dedicatedCommitProviderId,
                  modelId: dedicatedCommitModelId,
                  reasoningEffort: activeMetadataModelConfig?.mode === 'dedicated'
                    ? activeMetadataModelConfig.reasoningEffort
                    : null,
                });
              }}
            >
              {t('models.metadataUseDedicatedModel', 'Dedicated model')}
            </button>
          </div>
        </div>

        {activeMetadataModelConfig?.mode === 'dedicated' && (
          <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-3 py-3">
            <label className="min-w-0 space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground">
                {t('models.providerLabel', 'Provider')}
              </span>
              <select
                className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground"
                value={dedicatedCommitProviderId}
                onChange={(event) => {
                  const providerId = event.target.value;
                  const firstModel = (modelsByProvider[providerId] || [])
                    .find((model) => model.isEnabled !== false);
                  if (!providerId || !firstModel) return;
                  saveCommitModelConfig({
                    mode: 'dedicated',
                    providerId,
                    modelId: firstModel.id,
                    reasoningEffort: null,
                  });
                }}
              >
                {enabledCommitProviders.map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {provider.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="min-w-0 space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground">
                {t('models.modelLabel', 'Model')}
              </span>
              <select
                className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground"
                value={dedicatedCommitModelId}
                onChange={(event) => {
                  if (!dedicatedCommitProviderId || !event.target.value) return;
                  saveCommitModelConfig({
                    mode: 'dedicated',
                    providerId: dedicatedCommitProviderId,
                    modelId: event.target.value,
                    reasoningEffort: null,
                  });
                }}
              >
                {dedicatedCommitModels.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.name || model.id}
                  </option>
                ))}
              </select>
            </label>
            <label className={cn(
              'min-w-0 space-y-1.5',
              isMetadataReasoningUnavailable && 'text-muted-foreground'
            )}>
              <span className="text-xs font-medium text-muted-foreground">
                {t('models.reasoningEffort', 'Reasoning')}
              </span>
              <select
                aria-label={t('models.reasoningEffort', 'Reasoning')}
                className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground disabled:cursor-not-allowed disabled:border-border disabled:bg-muted disabled:text-muted-foreground"
                value={activeMetadataModelConfig.reasoningEffort ?? ''}
                onChange={(event) => {
                  if (!dedicatedCommitProviderId || !dedicatedCommitModelId) return;
                  saveCommitModelConfig({
                    mode: 'dedicated',
                    providerId: dedicatedCommitProviderId,
                    modelId: dedicatedCommitModelId,
                    reasoningEffort: event.target.value ? event.target.value as ReasoningEffort : null,
                  });
                }}
                disabled={isMetadataReasoningUnavailable}
              >
                <option value="">{t('models.defaultReasoning', 'Default')}</option>
                {dedicatedCommitReasoningEfforts.map((effort) => (
                  <option key={effort} value={effort}>
                    {getReasoningEffortLabel(t, effort)}
                  </option>
                ))}
              </select>
              {isMetadataReasoningUnavailable && (
                <span className="block text-xs text-muted-foreground">
                  {t('models.reasoningUnavailable', 'Not supported by this model')}
                </span>
              )}
            </label>
          </div>
        )}
      </section>

      <SettingsCollectionHeader
        wrapActions
        searchPlaceholder={t('models.searchPlaceholder', 'Search models...')}
        action={(
          <select
            className="h-9 max-w-full min-w-0 basis-48 rounded-lg border border-border bg-background px-3 text-sm text-foreground"
            aria-label={t('models.filterProvider', 'Filter by provider')}
            value={selectedProvider?.id ?? ''}
            onChange={(event) => setProviderFilter(event.target.value)}
          >
            <option value="">{t('providers.configuredTitle', 'My connections')}</option>
            {connectedProviders.map((provider) => (
              <option key={provider.id} value={provider.id}>{provider.name}</option>
            ))}
            {disconnectedProviders.length > 0 && (
              <optgroup label={t('models.disconnected', 'Not connected')}>
                {disconnectedProviders.map((provider) => (
                  <option key={provider.id} value={provider.id}>{provider.name}</option>
                ))}
              </optgroup>
            )}
          </select>
        )}
      />

      {visibleProviders.length === 0 ? (
        <SettingsEmptyState
          icon="layers"
          description={t('models.noProvidersTitle', 'Connect a provider to load models')}
          action={<Button onClick={() => setSettingsTab('providers')}>
            {t('providers.connections.title', 'AI connections')}
          </Button>}
        />
      ) : !hasSearchResults && (
        <SettingsSearchEmpty
          message={t('models.noModelsFiltered', 'No models match the current filter.')}
        />
      )}

      {filteredProviderModels.map(({ provider, models, showFreeOnly, isFiltered }) => {
        const enabledCount = models.filter((model) => model.isEnabled !== false).length;
        const hasKey = providerHasCredentials(provider);
        const toEnable = models.filter((model) => model.isEnabled === false);
        const toDisable = models.filter((model) => model.isEnabled !== false);
        const isBulkPending = bulkPending.includes(provider.id);
        const result = bulkResults[provider.id];
        const retryTargets = result
          ? (result.enabled ? toEnable : toDisable).filter((model) => result.failedIds.has(model.id))
          : [];
        const counts = result && {
          succeeded: result.total - result.failedIds.size,
          total: result.total,
          failed: result.failedIds.size,
        };
        return (
          <section key={provider.id} aria-label={provider.name} className="settings-group">
            <div className="settings-row min-h-14">
              <ConnectionIdentity name={provider.name} logo={providerLogo(provider.id)}>
                <p className="text-xs text-muted-foreground">
                  {hasKey
                    ? t('models.providerSummary', '{{enabled}} of {{total}} enabled', {
                        total: models.length,
                        enabled: enabledCount,
                      })
                    : t('providers.connections.signedOut', 'Signed out')}
                </p>
              </ConnectionIdentity>
              <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
                {hasKey ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    isLoading={syncingProvider === provider.id}
                    disabled={isRefreshingCatalog || !!syncingProvider}
                    onClick={() => void syncProvider(provider.id)}
                  >
                    <Icon name="refresh-cw" size={14} />
                    {t('models.sync', 'Sync')}
                  </Button>
                ) : (
                  <Button variant="ghost" size="sm" onClick={() => setSettingsTab('providers')}>
                    {t('providers.connections.title', 'AI connections')}
                  </Button>
                )}
                <Button variant="secondary" size="sm" onClick={() => openAddManualModel(provider.id)}>
                  <Icon name="plus" size={14} />
                  {t('models.addModel', 'Add Model')}
                </Button>
              </div>
            </div>

            {models.length > 0 ? (
              <div className="max-h-96 divide-y divide-border/60 overflow-y-auto custom-scrollbar">
                {models.map((model) => {
                  const context = formatContextWindowTokens(model.contextWindowTokens);
                  const source = getContextWindowSourceLabel(model.contextWindowSource);
                  const contextAction = model.contextWindowSource === 'user_override'
                    ? t('models.contextWindowEdit', 'Edit')
                    : t('models.contextWindowSet', 'Set');
                  const name = model.name || model.id;
                  return (
                    <div className="settings-row min-h-14" key={model.id}>
                      <div className="min-w-0 flex-1 basis-36">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm font-medium" title={model.id === name ? name : name + ' · ' + model.id}>{name}</span>
                          {model.isFree && (
                            <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-xs">
                              {t('models.freeBadge', 'Free')}
                            </span>
                          )}
                        </div>
                        {model.id.toLowerCase() !== name.toLowerCase() && (
                          <p className="truncate text-xs text-muted-foreground" title={model.id}>{model.id}</p>
                        )}
                      </div>
                      <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
                        {model.contextWindowSource === 'provider_overflow_error' && (
                          <button
                            type="button"
                            className="inline-flex h-8 items-center justify-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                            title={t('models.resetLearnedContextLimit', 'Reset learned context limit')}
                            aria-label={t('models.resetLearnedContextLimit', 'Reset learned context limit')}
                            onClick={async () => {
                              try {
                                await resetProviderModelContextOverflowLimit(provider.id, model.id);
                                notify.success(t('models.learnedContextLimitReset', 'Learned context limit reset'));
                              } catch (error) {
                                notify.error(
                                  getErrorMessage(
                                    error,
                                    t('models.learnedContextLimitResetFailed', 'Failed to reset learned context limit')
                                  )
                                );
                              }
                            }}
                          >
                            <Icon name="rotate-ccw" size={14} />
                            {t('models.learnedContextLimit', 'Learned limit')}
                          </button>
                        )}

                        {model.isManual && (
                          <button
                            type="button"
                            className={cn(
                              'inline-flex h-8 w-8 items-center justify-center rounded-md border transition-colors',
                              activeManualModelActions?.providerId === provider.id &&
                                activeManualModelActions?.modelId === model.id
                                ? 'border-primary/40 bg-primary/10 text-primary'
                                : 'border-border/70 bg-background/60 text-muted-foreground hover:bg-accent hover:text-foreground'
                            )}
                            title={t('models.manualModelActions', 'Model actions')}
                            aria-label={t('models.manualModelActions', 'Model actions')}
                            aria-haspopup="menu"
                            aria-expanded={activeManualModelActions?.providerId === provider.id && activeManualModelActions?.modelId === model.id}
                            aria-controls={activeManualModelActions?.providerId === provider.id && activeManualModelActions?.modelId === model.id ? manualModelMenuId : undefined}
                            onClick={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              const isOpenForCurrent =
                                activeManualModelActions?.providerId === provider.id &&
                                activeManualModelActions?.modelId === model.id;
                              if (isOpenForCurrent) {
                                manualModelActionsTriggerRef.current = null;
                                setActiveManualModelActions(null);
                                return;
                              }

                              manualModelActionsTriggerRef.current = event.currentTarget;
                              setActiveManualModelActions({
                                providerId: provider.id,
                                modelId: model.id,
                                label: model.name || model.id,
                                position: getManualModelMenuPosition(event.currentTarget),
                              });
                            }}
                          >
                            <Icon name="more-horizontal" size={14} />
                          </button>
                        )}
                        <button
                          type="button"
                          className="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                          title={contextAction + ' · ' + source}
                          onClick={() => openContextWindowEditor(provider.id, model)}
                        >
                          <span className="sr-only">{name} · {contextAction} · </span>
                          {t('models.contextWindowLabel', 'Context')}
                          <span className="font-medium tabular-nums text-foreground">
                            {context ?? t('models.contextWindowUnknown', 'Estimated')}
                          </span>
                          {context && <span className="sr-only">{source}</span>}
                          <Icon name="edit" size={12} />
                        </button>
                        <Switch
                          className="aria-[checked=false]:bg-foreground/30"
                          checked={model.isEnabled !== false}
                          disabled={isBulkPending}
                          aria-label={name}
                          onCheckedChange={(checked) => {
                            void handleProviderModelEnabledChange(provider.id, model.id, checked);
                          }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="py-5 text-center text-sm text-muted-foreground">
                {!hasKey
                  ? t('models.connectProvider', 'Connect this provider to sync models.')
                  : (modelsByProvider[provider.id]?.length ?? 0) > 0
                    ? t('models.noModelsFiltered', 'No models match the current filter.')
                    : t('models.noModelsSynced', 'No models synced yet. Click sync to load models.')}
              </p>
            )}

            {result && counts && !isBulkPending && (
              <div className="settings-row">
                <p role="status" className="text-xs text-muted-foreground">
                  {result.enabled
                    ? t('models.bulkEnableResult', 'Enabled {{succeeded}} of {{total}}. Failed: {{failed}}.', counts)
                    : t('models.bulkDisableResult', 'Disabled {{succeeded}} of {{total}}. Failed: {{failed}}.', counts)}
                </p>
                {retryTargets.length > 0 && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void handleVisibleModelsEnabledChange(provider.id, result.enabled, retryTargets, result)}
                  >
                    {t('common.retry', 'Retry')} ({retryTargets.length.toLocaleString()})
                  </Button>
                )}
              </div>
            )}

            {(models.length > 0 || provider.providerType === 'openrouter') && (
              <div className="settings-row">
                {provider.providerType === 'openrouter' && (
                  <label className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                    <Switch
                      className="aria-[checked=false]:bg-foreground/30"
                      checked={showFreeOnly}
                      aria-label={t('models.freeOnly', 'Free only')}
                      onCheckedChange={(checked) => {
                        void handleProviderSettingsChange(provider.id, { filterFreeModels: checked });
                      }}
                    />
                    {t('models.freeOnly', 'Free only')}
                  </label>
                )}
                {models.length > 0 && (
                  <div className="ml-auto flex flex-wrap justify-end">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="px-2 text-xs"
                      onClick={() => void handleVisibleModelsEnabledChange(provider.id, true, isFiltered ? toEnable : undefined)}
                      disabled={isBulkPending || toEnable.length === 0}
                    >
                      {t('models.enableAll', 'Enable All')} ({toEnable.length.toLocaleString()})
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="px-2 text-xs"
                      onClick={() => void handleVisibleModelsEnabledChange(provider.id, false, isFiltered ? toDisable : undefined)}
                      disabled={isBulkPending || toDisable.length === 0}
                    >
                      {t('models.disableAll', 'Disable All')} ({toDisable.length.toLocaleString()})
                    </Button>
                  </div>
                )}
              </div>
            )}
          </section>
        );
      })}

      {!isDemoBuild && (
        <div className="settings-group">
          <div className="settings-row">
            <div role="status" className="min-w-0 flex-1 basis-48 break-words text-xs text-muted-foreground">
              <p>{catalogStatusLabel}</p>
              {catalogStatus.error && (
                <p className="mt-1 text-destructive">
                  {t('models.catalogRefreshError', 'Latest catalog refresh failed: {{error}}', {
                    error: catalogStatus.error,
                  })}
                </p>
              )}
            </div>
            <Button
              className="ml-auto"
              variant="ghost"
              size="sm"
              isLoading={isRefreshingCatalog && !syncingProvider}
              disabled={isRefreshingCatalog || !!syncingProvider}
              onClick={() => void refreshCatalog()}
            >
              <Icon name="refresh-cw" size={14} />
              {t('models.refreshCatalog', 'Refresh catalog')}
            </Button>
          </div>
        </div>
      )}

      {activeManualModelActions &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={manualModelActionsRef}
            id={manualModelMenuId}
            role="menu"
            onKeyDown={(event) => {
              const actions = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
              const index = actions.indexOf(document.activeElement as HTMLButtonElement);
              let next: number;
              if (event.key === 'ArrowDown') next = (index + 1) % actions.length;
              else if (event.key === 'ArrowUp') next = (index - 1 + actions.length) % actions.length;
              else if (event.key === 'Home') next = 0;
              else if (event.key === 'End') next = actions.length - 1;
              else return;
              event.preventDefault();
              actions[next]?.focus({ preventScroll: true });
            }}
            aria-label={t('models.manualModelActions', 'Model actions')}
            style={{
              position: 'fixed',
              top: `${activeManualModelActions.position.top}px`,
              left: `${activeManualModelActions.position.left}px`,
              width: `${MANUAL_MODEL_MENU_WIDTH}px`,
            }}
            className="z-[9999] overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-2xl animate-in fade-in zoom-in-95 duration-100"
          >
            <button
              type="button"
              role="menuitem"
              className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm text-foreground transition-colors hover:bg-accent"
              onClick={() => {
                const model = modelsByProvider[activeManualModelActions.providerId]?.find(
                  (candidate) => candidate.id === activeManualModelActions.modelId
                );
                if (model) openEditManualModel(activeManualModelActions.providerId, model);
              }}
            >
              <Icon name="edit" size={14} />
              {t('common.edit', 'Edit')}
            </button>
            <button
              type="button"
              role="menuitem"
              className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm text-destructive transition-colors hover:bg-destructive/10"
              onClick={() => {
                setManualModelPendingDelete({
                  providerId: activeManualModelActions.providerId,
                  modelId: activeManualModelActions.modelId,
                  label: activeManualModelActions.label,
                });
                setActiveManualModelActions(null);
              }}
            >
              <Icon name="trash" size={14} />
              {t('common.delete', 'Delete')}
            </button>
          </div>,
          document.body
        )}

      {manualModelEditor && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-background/70 backdrop-blur-sm p-4">
          <div className="flex max-h-[calc(100vh-2rem)] w-full max-w-md flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl">
            <div className="mb-0 flex shrink-0 items-center justify-between border-b border-border px-5 py-4">
              <h4 className="text-base font-semibold">
                {isEditingManualModel
                  ? t('models.editCustomTitle', 'Edit Custom Model')
                  : t('models.addCustomTitle', 'Add Custom Model')}
              </h4>
              <button
                className="p-1.5 rounded-full hover:bg-muted text-muted-foreground transition-colors"
                onClick={resetManualModelEditor}
                title={t('common.close', 'Close')}
                disabled={isSavingManualModel}
              >
                <Icon name="x" size={16} />
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
              <div className="space-y-1.5">
                <label htmlFor={`${catalogSuggestionsId}-input`} className="text-sm font-medium">{t('models.modelId', 'Model ID')}</label>
                <Input
                  id={`${catalogSuggestionsId}-input`}
                  value={manualModelId}
                  role={!isEditingManualModel ? 'combobox' : undefined}
                  aria-autocomplete={!isEditingManualModel ? 'list' : undefined}
                  aria-expanded={!isEditingManualModel ? showCatalogSuggestions : undefined}
                  aria-controls={showCatalogSuggestions ? catalogSuggestionsId : undefined}
                  aria-activedescendant={activeCatalogSuggestion
                    ? `${catalogSuggestionsId}-${catalogSuggestionIndex}` : undefined}
                  autoComplete="off"
                  onFocus={() => setCatalogSuggestionsOpen(true)}
                  onBlur={() => {
                    setCatalogSuggestionsOpen(false);
                    setCatalogSuggestionIndex(-1);
                  }}
                  onChange={(event) => {
                    setManualModelId(event.target.value);
                    if (suggestedNameRef.current !== null) {
                      setManualModelName('');
                      suggestedNameRef.current = null;
                    }
                    setCatalogSuggestionsOpen(true);
                    setCatalogSuggestionIndex(-1);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      event.preventDefault();
                      setCatalogSuggestionsOpen(false);
                      setCatalogSuggestionIndex(-1);
                    } else if (catalogSuggestions.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
                      event.preventDefault();
                      setCatalogSuggestionsOpen(true);
                      setCatalogSuggestionIndex((index) => event.key === 'ArrowDown'
                        ? (index + 1) % catalogSuggestions.length
                        : (index <= 0 ? catalogSuggestions.length : index) - 1);
                    } else if (event.key === 'Enter' && activeCatalogSuggestion) {
                      event.preventDefault();
                      selectCatalogSuggestion(activeCatalogSuggestion);
                    }
                  }}
                  placeholder={t('models.modelIdPlaceholder', 'e.g. gpt-4o-mini')}
                  className="font-mono text-sm"
                />
                {showCatalogSuggestions && (
                  <div id={catalogSuggestionsId} role="listbox"
                    aria-label={t('models.catalogSuggestions', 'Catalog suggestions')}
                    className="max-h-48 overflow-y-auto rounded-lg border border-border bg-card">
                    {catalogSuggestions.map((model, index) => (
                      <button key={model.id} id={`${catalogSuggestionsId}-${index}`} type="button"
                        role="option" aria-selected={index === catalogSuggestionIndex}
                        tabIndex={-1}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => selectCatalogSuggestion(model)}
                        className={cn('block w-full px-3 py-2 text-left text-sm hover:bg-accent',
                          index === catalogSuggestionIndex && 'bg-accent')}>
                        <span className="block truncate">{model.name}</span>
                        <span className="block truncate font-mono text-xs text-muted-foreground">{model.id}</span>
                      </button>
                    ))}
                  </div>
                )}
                {!isEditingManualModel && (
                  <p className="text-xs text-muted-foreground">
                    {t('models.catalogSuggestionsHint', 'Search the provider catalog by ID or name, or enter any model ID.')}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <label className="text-sm font-medium">
                  {t('models.displayName', 'Display Name')}{' '}
                  <span className="text-muted-foreground font-normal">
                    ({t('common.optional', 'optional')})
                  </span>
                </label>
                <Input
                  value={manualModelName}
                  onChange={(event) => {
                    setManualModelName(event.target.value);
                    suggestedNameRef.current = null;
                  }}
                  placeholder={t('models.displayNamePlaceholder', 'e.g. GPT-4o Mini')}
                />
              </div>

              <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <label className="text-sm font-medium">
                      {t('models.configurableReasoning', 'Configurable reasoning')}
                    </label>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {t(
                        'models.configurableReasoningDescription',
                        'Set the reasoning levels accepted by this model.'
                      )}
                    </p>
                  </div>
                  <Switch
                    className="aria-[checked=false]:bg-foreground/30"
                    checked={manualReasoningConfigurable}
                    aria-label={t('models.configurableReasoning', 'Configurable reasoning')}
                    onCheckedChange={(checked) => {
                      setManualReasoningConfigurable(checked);
                    }}
                  />
                </div>

                {manualReasoningConfigurable && (
                  <div className="space-y-3 border-t border-border pt-3">
                    <fieldset className="space-y-2">
                      <legend className="text-xs font-medium text-muted-foreground">
                        {t('models.standardReasoningLevels', 'Standard levels')}
                      </legend>
                      <div className="flex flex-wrap gap-x-3 gap-y-2">
                        {STANDARD_REASONING_EFFORTS.map((effort) => (
                          <label key={effort} className="flex items-center gap-1.5 text-xs">
                            <input
                              type="checkbox"
                              checked={manualReasoningEfforts.includes(effort)}
                              onChange={(event) => {
                                if (event.target.checked) addManualReasoningEffort(effort);
                                else removeManualReasoningEffort(effort);
                              }}
                            />
                            {getReasoningEffortLabel(t, effort)}
                          </label>
                        ))}
                      </div>
                    </fieldset>

                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-muted-foreground">
                        {t('models.customReasoningLevel', 'Custom level')}
                      </label>
                      <div className="flex gap-2">
                        <Input
                          value={manualCustomReasoningEffort}
                          onChange={(event) => setManualCustomReasoningEffort(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key !== 'Enter') return;
                            event.preventDefault();
                            if (!manualCustomReasoningCandidate) return;
                            addManualReasoningEffort(manualCustomReasoningCandidate);
                            setManualCustomReasoningEffort('');
                          }}
                          placeholder={t('models.customReasoningLevelPlaceholder', 'e.g. ultra')}
                          className="font-mono text-sm"
                        />
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={!manualCustomReasoningCandidate}
                          onClick={() => {
                            if (!manualCustomReasoningCandidate) return;
                            addManualReasoningEffort(manualCustomReasoningCandidate);
                            setManualCustomReasoningEffort('');
                          }}
                        >
                          {t('common.add', 'Add')}
                        </Button>
                      </div>
                      {manualCustomReasoningEffort.trim() && !manualCustomReasoningCandidate && (
                        <p className="text-xs text-destructive">
                          {t(
                            'models.invalidCustomReasoningLevel',
                            'Use letters, numbers, dots, underscores, or hyphens.'
                          )}
                        </p>
                      )}
                    </div>

                    {manualReasoningEfforts.length > 0 ? (
                      <div className="space-y-2">
                        <label className="text-xs font-medium text-muted-foreground">
                          {t('models.reasoningLevelOrder', 'Level order')}
                        </label>
                        <div className="space-y-1">
                          {manualReasoningEfforts.map((effort, index) => (
                            <div
                              key={effort}
                              className="flex items-center gap-2 rounded-md border border-border bg-background px-2 py-1.5"
                            >
                              <span className="min-w-0 flex-1 truncate font-mono text-xs">
                                {getReasoningEffortLabel(t, effort)}
                              </span>
                              <button
                                type="button"
                                aria-label={t('models.moveReasoningLevelUp', 'Move level up')}
                                className="text-muted-foreground disabled:opacity-30"
                                disabled={
                                  index === 0 ||
                                  STANDARD_REASONING_EFFORTS.includes(effort) ||
                                  STANDARD_REASONING_EFFORTS.includes(
                                    manualReasoningEfforts[index - 1]
                                  )
                                }
                                onClick={() => moveManualReasoningEffort(index, -1)}
                              >
                                <Icon name="arrow-up" size={13} />
                              </button>
                              <button
                                type="button"
                                aria-label={t('models.moveReasoningLevelDown', 'Move level down')}
                                className="text-muted-foreground disabled:opacity-30"
                                disabled={
                                  index === manualReasoningEfforts.length - 1 ||
                                  STANDARD_REASONING_EFFORTS.includes(effort) ||
                                  STANDARD_REASONING_EFFORTS.includes(
                                    manualReasoningEfforts[index + 1]
                                  )
                                }
                                onClick={() => moveManualReasoningEffort(index, 1)}
                              >
                                <Icon name="chevron-down" size={13} />
                              </button>
                              <button
                                type="button"
                                aria-label={t('models.removeReasoningLevel', 'Remove level')}
                                className="text-destructive"
                                onClick={() => removeManualReasoningEffort(effort)}
                              >
                                <Icon name="x" size={13} />
                              </button>
                            </div>
                          ))}
                        </div>

                        <label className="block space-y-1.5">
                          <span className="text-xs font-medium text-muted-foreground">
                            {t('models.defaultReasoningLevel', 'Default level')}
                          </span>
                          <select
                            aria-label={t('models.defaultReasoningLevel', 'Default level')}
                            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground"
                            value={manualDefaultReasoningEffort ?? ''}
                            onChange={(event) =>
                              setManualDefaultReasoningEffort(event.target.value as ReasoningEffort)
                            }
                          >
                            {manualReasoningEfforts.map((effort) => (
                              <option key={effort} value={effort}>
                                {getReasoningEffortLabel(t, effort)}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                    ) : (
                      <p className="text-xs text-foreground font-medium">
                        {t(
                          'models.reasoningLevelRequired',
                          'Add at least one reasoning level.'
                        )}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center justify-end gap-3 border-t border-border px-5 py-4">
              <Button variant="ghost" onClick={resetManualModelEditor} disabled={isSavingManualModel}>
                {t('common.cancel', 'Cancel')}
              </Button>
              <Button
                isLoading={isSavingManualModel}
                onClick={async () => {
                  const modelId = manualModelId.trim();
                  if (!modelId) return;
                  const name = manualModelName.trim() || modelId;
                  const reasoning = manualReasoningConfigurable
                    ? {
                        reasoningEfforts: manualReasoningEfforts,
                        defaultReasoningEffort: manualDefaultReasoningEffort,
                      }
                    : null;
                  setIsSavingManualModel(true);
                  try {
                    if (manualModelEditor.originalModelId) {
                      await updateManualModel(
                        manualModelEditor.providerId,
                        manualModelEditor.originalModelId,
                        modelId,
                        name,
                        reasoning
                      );
                      notify.success(t('models.modelUpdated', 'Model updated successfully'));
                    } else {
                      await addManualModel(manualModelEditor.providerId, modelId, name, reasoning);
                      notify.success(t('models.modelAdded', 'Model added successfully'));
                    }
                    closeManualModelEditor();
                  } catch (error) {
                    notify.error(
                      getErrorMessage(
                        error,
                        isEditingManualModel
                          ? t('models.updateFailed', 'Failed to update model')
                          : t('models.addFailed', 'Failed to add model')
                      )
                    );
                  } finally {
                    setIsSavingManualModel(false);
                  }
                }}
                disabled={
                  !manualModelId.trim() ||
                  (manualReasoningConfigurable &&
                    (manualReasoningEfforts.length === 0 || !manualDefaultReasoningEffort))
                }
              >
                {isEditingManualModel ? t('common.save', 'Save') : t('models.addModel', 'Add Model')}
              </Button>
            </div>
          </div>
        </div>
      )}

      {contextWindowEditor && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-background/70 backdrop-blur-sm p-4">
          <div className="flex max-h-[calc(100vh-2rem)] w-full max-w-md flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl">
            <div className="mb-0 flex shrink-0 items-center justify-between border-b border-border px-5 py-4">
              <div className="min-w-0">
                <h4 className="text-base font-semibold">
                  {t('models.contextWindowTitle', 'Context window')}
                </h4>
                <p className="mt-0.5 truncate text-xs text-muted-foreground">
                  {contextWindowEditor.label}
                </p>
              </div>
              <button
                className="p-1.5 rounded-full hover:bg-muted text-muted-foreground transition-colors"
                onClick={closeContextWindowEditor}
                title={t('common.close', 'Close')}
                disabled={isSavingContextWindow}
              >
                <Icon name="x" size={16} />
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
              <div className="space-y-1.5">
                <label className="text-sm font-medium">
                  {t('models.contextWindowTokens', 'Context tokens')}
                </label>
                <Input
                  value={contextWindowInput}
                  onChange={(event) => setContextWindowInput(event.target.value)}
                  placeholder={t('models.contextWindowPlaceholder', 'e.g. 32768')}
                  inputMode="numeric"
                  className="font-mono text-sm"
                />
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-border px-5 py-4">
              <div>
                {contextWindowEditor.source === 'user_override' && (
                  <Button
                    variant="ghost"
                    onClick={async () => {
                      if (isSavingContextWindow) return;
                      setIsSavingContextWindow(true);
                      try {
                        await setProviderModelContextWindowOverride(
                          contextWindowEditor.providerId,
                          contextWindowEditor.modelId,
                          null,
                        );
                        notify.success(
                          t('models.contextWindowResetSuccess', 'Context window reset')
                        );
                        closeContextWindowEditor();
                      } catch (error) {
                        notify.error(
                          getErrorMessage(
                            error,
                            t('models.contextWindowResetFailed', 'Failed to reset context window')
                          )
                        );
                      } finally {
                        setIsSavingContextWindow(false);
                      }
                    }}
                    disabled={isSavingContextWindow}
                  >
                    {t('models.contextWindowReset', 'Reset')}
                  </Button>
                )}
              </div>
              <div className="flex items-center gap-3">
                <Button
                  variant="ghost"
                  onClick={closeContextWindowEditor}
                  disabled={isSavingContextWindow}
                >
                  {t('common.cancel', 'Cancel')}
                </Button>
                <Button
                  isLoading={isSavingContextWindow}
                  onClick={async () => {
                    const tokens = parseContextWindowInput(contextWindowInput);
                    if (!tokens) return;
                    setIsSavingContextWindow(true);
                    try {
                      await setProviderModelContextWindowOverride(
                        contextWindowEditor.providerId,
                        contextWindowEditor.modelId,
                        tokens,
                      );
                      notify.success(
                        t('models.contextWindowSaved', 'Context window saved')
                      );
                      closeContextWindowEditor();
                    } catch (error) {
                      notify.error(
                        getErrorMessage(
                          error,
                          t('models.contextWindowSaveFailed', 'Failed to save context window')
                        )
                      );
                    } finally {
                      setIsSavingContextWindow(false);
                    }
                  }}
                  disabled={!parseContextWindowInput(contextWindowInput)}
                >
                  {t('common.save', 'Save')}
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}

      <ConfirmPromptModal
        isOpen={!!manualModelPendingDelete}
        title={t('models.deleteCustomTitle', 'Delete Custom Model')}
        description={
          manualModelPendingDelete
            ? t('models.deleteCustomDescription', 'Delete "{{modelName}}" from this provider?', {
                modelName: manualModelPendingDelete.label,
              })
            : undefined
        }
        confirmLabel={t('common.delete', 'Delete')}
        confirmVariant="error"
        isSubmitting={isDeletingManualModel}
        onCancel={() => {
          if (isDeletingManualModel) return;
          setManualModelPendingDelete(null);
        }}
        onConfirm={async () => {
          if (!manualModelPendingDelete) return;
          setIsDeletingManualModel(true);
          try {
            await deleteManualModel(
              manualModelPendingDelete.providerId,
              manualModelPendingDelete.modelId
            );
            setManualModelPendingDelete(null);
            notify.success(t('models.modelDeleted', 'Model deleted successfully'));
          } catch (error) {
            notify.error(
              getErrorMessage(error, t('models.deleteFailed', 'Failed to delete model'))
            );
          } finally {
            setIsDeletingManualModel(false);
          }
        }}
      />
    </div>
  );
};
