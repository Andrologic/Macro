import { CircleCheck, CircleDashed, CircleX, Layers, LoaderCircle, SquareTerminal } from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  isLinkedProviderType,
  providerHasAuthSession,
  useProviderStore,
} from '../../../../stores/useProviderStore';
import { Icon } from '../../../ui/Icon';
import { ExternalHarnessSettings } from './ExternalHarnessSettings';
import { ConnectionIdentity, ConnectionStatus } from './ConnectionRow';
import { Tabs, TabsContent } from '../../../ui/Tabs';
import { Button } from '../../../ui/Button';
import { Input } from '../../../ui/Input';
import { Switch } from '../../../ui/Switch';
import { ConfirmPromptModal } from '../../../ui/ConfirmPromptModal';
import { notify } from '../../../ui/toastService';
import { cn } from '../../../../utils/cn';
import type { ProviderConfig } from '../../../../types';
import { isMacroAiProvider } from '../../../../config/macroAi';
import { providerLogo } from '../../../../config/providerLogos';
import { providerHasUsableCredentials } from '../../../../services/providerCredentials';
import { isSecureProviderEndpoint } from '../../../../services/providerEndpoint';
import { SettingsTabsList } from '../../SettingsTabsList';
import { SettingsSectionHeader } from '../../SettingsSectionHeader';
import {
  SettingsCollectionHeader,
  SettingsSearchEmpty,
  useSettingsSearch,
} from '../../search/SettingsSearch';
import { SettingsEmptyState } from '../../../shared/SettingsEmptyState';

interface EditingProvider {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  hasStoredApiKey: boolean;
  apiKeyLoaded: boolean;
  apiKeyTouched: boolean;
  isLocal: boolean;
  providerType: string;
  copilotSendTimeoutMinutes: string;
}

type ProviderFieldErrors = Partial<Record<'name' | 'baseUrl', string>>;

const getErrorMessage = (error: unknown, fallback: string): string => {
  if (error instanceof Error && error.message.trim()) return error.message;
  if (typeof error === 'string' && error.trim()) return error;
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message;
  }
  return fallback;
};

const COPILOT_TROUBLESHOOT_DOCS_URL =
  'https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/troubleshoot-copilot-cli-auth';
const COPILOT_DEVICE_FLOW_URL = 'https://github.com/login/device';
const DEFAULT_COPILOT_SEND_TIMEOUT_MINUTES = 30;

const formatBytes = (value: number): string => {
  if (value <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const exponent = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  const normalized = value / 1024 ** exponent;
  return `${normalized.toFixed(normalized >= 10 || exponent === 0 ? 0 : 1)} ${units[exponent]}`;
};

const connectClass = 'min-w-36 text-[13px]';

const timeoutMsToMinutesInput = (timeoutMs?: number | null): string =>
  String(
    timeoutMs && Number.isFinite(timeoutMs) && timeoutMs >= 60_000
      ? Math.max(1, Math.round(timeoutMs / 60_000))
      : DEFAULT_COPILOT_SEND_TIMEOUT_MINUTES
  );

const normalizeTimeoutMinutesInput = (value: string): number => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_COPILOT_SEND_TIMEOUT_MINUTES;
  return Math.max(1, Math.round(parsed));
};

const providerTypeOptions = [
  { value: 'openai', labelKey: 'providers.types.openaiCompatible', fallback: 'OpenAI Compatible' },
  { value: 'anthropic', labelKey: 'providers.types.anthropic', fallback: 'Anthropic' },
  { value: 'gemini', labelKey: 'providers.types.gemini', fallback: 'Google Gemini' },
  { value: 'ollama', labelKey: 'providers.types.ollama', fallback: 'Ollama' },
  { value: 'lmstudio', labelKey: 'providers.types.lmstudio', fallback: 'LM Studio' },
  { value: 'openrouter', labelKey: 'providers.types.openrouter', fallback: 'OpenRouter' },
];

const isLocalProviderType = (providerType: string): boolean =>
  providerType === 'ollama' || providerType === 'lmstudio';

const defaultBaseUrlByProviderType: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  ollama: 'http://localhost:11434/v1',
  lmstudio: 'http://localhost:1234/v1',
  openrouter: 'https://openrouter.ai/api/v1',
};

export const ProvidersSettings: React.FC = () => {
  const { t } = useTranslation();
  const {
    providerConfigs,
    providerReachabilityById,
    copilotStatusByProvider,
    copilotDownloadStateByProvider,
    copilotAuthStateByProvider,
    providerSettingsById,
    updateProviderConfig,
    updateCopilotProvider,
    createProviderConfig,
    deleteProviderConfig,
    startChatGptAuth,
    startCopilotRuntimeDownload,
    cancelCopilotRuntimeDownload,
    startCopilotAuth,
    cancelCopilotAuth,
    authErrorsByProvider,
    disconnectProviderAuth,
    testConnection,
    resolveProviderApiKey,
  } = useProviderStore();

  const { matches } = useSettingsSearch();
  const [editingProvider, setEditingProvider] = useState<EditingProvider | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ id: string; success: boolean; message: string } | null>(
    null
  );
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [isDeleteConfirmOpen, setIsDeleteConfirmOpen] = useState(false);
  const [refreshingCopilotProviderIds, setRefreshingCopilotProviderIds] = useState<string[]>([]);
  const [revealingProviderId, setRevealingProviderId] = useState<string | null>(null);
  const [showApiKey, setShowApiKey] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<ProviderFieldErrors>({});
  const testRevision = React.useRef(0);
  const invalidateTest = () => {
    testRevision.current += 1;
    setTestResult(null);
    setIsTesting(false);
  };
  const nameInputRef = React.useRef<HTMLInputElement | null>(null);
  const baseUrlInputRef = React.useRef<HTMLInputElement | null>(null);
  const apiKeyInputRef = React.useRef<HTMLInputElement | null>(null);

  const filteredProviders = useMemo(() => {
    return providerConfigs.filter((provider) =>
      matches(provider.name, provider.id, provider.providerType, provider.baseUrl)
    );
  }, [matches, providerConfigs]);

  const providerGroups = useMemo(
    () =>
      [
        {
          id: 'configured',
          title: t('providers.configuredTitle', 'My connections'),
          providers: filteredProviders.filter(providerHasUsableCredentials),
        },
        {
          id: 'unconfigured',
          title: t('providers.unconfiguredTitle', 'Available providers'),
          providers: filteredProviders.filter(
            (provider) => !providerHasUsableCredentials(provider)
          ),
        },
      ]
        .filter((group) => group.providers.length > 0),
    [filteredProviders, t]
  );

  const translateAuthError = (code: string, fallback: string) =>
    t(`providers.authErrors.${code}`, fallback);
  const getProviderTypeLabel = (providerType: string): string => {
    const option = providerTypeOptions.find((candidate) => candidate.value === providerType);
    return option ? t(option.labelKey, option.fallback) : providerType;
  };

  const refreshCopilotProviderStatus = useCallback(
    async (providerId: string, options?: { silent?: boolean }) => {
      const silent = options?.silent === true;
      if (!silent) {
        setRefreshingCopilotProviderIds((current) =>
          current.includes(providerId) ? current : [...current, providerId]
        );
      }

      try {
        await testConnection(providerId);
      } catch {
        // The provider card already renders the refreshed status and auth error state.
      } finally {
        if (!silent) {
          setRefreshingCopilotProviderIds((current) =>
            current.filter((currentProviderId) => currentProviderId !== providerId)
          );
        }
      }
    },
    [testConnection]
  );

  const sequentialCopilotProviderIds = useMemo(
    () =>
      providerConfigs
        .filter((provider) => provider.providerType === 'copilot')
        .map((provider) => provider.id),
    [providerConfigs]
  );
  const sequentialCopilotProviderKey = useMemo(
    () => sequentialCopilotProviderIds.join('|'),
    [sequentialCopilotProviderIds]
  );
  const sequentialCopilotProviderIdList = useMemo(
    () => (sequentialCopilotProviderKey ? sequentialCopilotProviderKey.split('|') : []),
    [sequentialCopilotProviderKey]
  );

  useEffect(() => {
    if (sequentialCopilotProviderIdList.length === 0) {
      return;
    }

    sequentialCopilotProviderIdList.forEach((providerId) => {
      void refreshCopilotProviderStatus(providerId, { silent: true });
    });
  }, [refreshCopilotProviderStatus, sequentialCopilotProviderIdList]);

  useEffect(() => {
    if (sequentialCopilotProviderIdList.length === 0) {
      return;
    }

    const refreshOnFocus = () => {
      sequentialCopilotProviderIdList.forEach((providerId) => {
        void refreshCopilotProviderStatus(providerId, { silent: true });
      });
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        refreshOnFocus();
      }
    };

    window.addEventListener('focus', refreshOnFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      window.removeEventListener('focus', refreshOnFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [refreshCopilotProviderStatus, sequentialCopilotProviderIdList]);

  useEffect(() => {
    setShowApiKey(false);
  }, [editingProvider?.id]);

  const openExternalDocs = (url: string) => {
    if (typeof window !== 'undefined') {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  };

  const copyToClipboard = useCallback(
    async (value: string, successMessage: string) => {
      if (!value) return;
      try {
        await navigator.clipboard.writeText(value);
        notify.success(successMessage);
      } catch (error) {
        notify.error(getErrorMessage(error, 'Failed to copy'));
      }
    },
    []
  );

  const getProviderStatus = (provider: ProviderConfig) => {
    if (provider.providerType === 'copilot') {
      const runtime = copilotStatusByProvider[provider.id];
      const downloadState = copilotDownloadStateByProvider[provider.id];
      const authState = copilotAuthStateByProvider[provider.id];
      const isRefreshing = refreshingCopilotProviderIds.includes(provider.id);

      if (downloadState) {
        return {
          label: t('providers.status.downloading', 'Downloading'),
          Icon: LoaderCircle,
        };
      }

      if (authState) {
        return {
          label: t('providers.status.connecting', 'Connecting'),
          Icon: LoaderCircle,
        };
      }

      if (isRefreshing && !runtime) {
        return {
          label: t('providers.status.checking', 'Checking'),
          Icon: LoaderCircle,
        };
      }

      if (!runtime || runtime.runtime_status === 'missing') {
        return {
          label: t('providers.status.runtimeMissing', 'Not installed'),
          Icon: CircleDashed,
        };
      }

      if (runtime.runtime_status === 'update_required') {
        return {
          label: t('providers.status.updateRequired', 'Update required'),
          Icon: CircleDashed,
        };
      }

      if (runtime.runtime_status === 'error') {
        return {
          label: t('providers.status.error', 'Error'),
          Icon: CircleX,
        };
      }

      if (runtime.auth_status === 'connected') {
        return {
          label: t('providers.status.connected', 'Connected'),
          Icon: CircleCheck,
        };
      }

      if (runtime.auth_status === 'policy_blocked') {
        return {
          label: t('providers.status.policyBlocked', 'Policy blocked'),
          Icon: CircleX,
        };
      }

      if (runtime.auth_status === 'quota_or_auth_error' || runtime.auth_status === 'error') {
        return {
          label: t('providers.status.error', 'Error'),
          Icon: CircleX,
        };
      }

      return null;
    }

    if (isLinkedProviderType(provider.providerType)) {
      const authStatus = provider.authStatus ?? 'unauthenticated';

      if (authStatus === 'authorizing') {
        return {
          label: t('providers.status.connecting', 'Connecting'),
          Icon: LoaderCircle,
        };
      }

      if (authStatus === 'refreshing') {
        return {
          label: t('providers.status.refreshing', 'Refreshing'),
          Icon: LoaderCircle,
        };
      }

      if (authStatus === 'authenticated' || authStatus === 'connected') {
        return {
          label: t('providers.status.connected', 'Connected'),
          Icon: CircleCheck,
        };
      }

      if (authStatus === 'expired') {
        return {
          label: t('providers.status.expired', 'Expired'),
          Icon: CircleDashed,
        };
      }

      if (authStatus === 'policy_blocked') {
        return {
          label: t('providers.status.policyBlocked', 'Policy blocked'),
          Icon: CircleX,
        };
      }

      if (authStatus === 'quota_or_auth_error' || authStatus === 'error') {
        return {
          label: t('providers.status.error', 'Error'),
          Icon: CircleX,
        };
      }

      return null;
    }

    if (!providerHasUsableCredentials(provider)) {
      return provider.isLocal || isMacroAiProvider(provider.id)
        ? { label: t('providers.status.disabled', 'Disabled'), Icon: CircleDashed }
        : null;
    }

    const reachability = providerReachabilityById[provider.id];
    if (reachability?.status === 'checking') {
      return {
        label: t('providers.status.checking', 'Checking'),
        Icon: LoaderCircle,
      };
    }
    if (reachability?.status === 'reachable') {
      return {
        label: t('providers.status.active', 'Active'),
        Icon: CircleCheck,
      };
    }
    if (reachability?.status === 'unreachable') {
      return {
        label: t('providers.status.offline', 'Offline'),
        Icon: CircleX,
      };
    }
    return {
      label: t('providers.status.configured', 'Configured'),
      Icon: CircleCheck,
    };
  };

  const handleEdit = (config: ProviderConfig) => {
    setFieldErrors({});
    const providerSettings = providerSettingsById[config.id];
    setEditingProvider({
      id: config.id,
      name: config.name,
      baseUrl: config.baseUrl,
      apiKey: config.apiKey || '',
      hasStoredApiKey: config.hasStoredApiKey,
      apiKeyLoaded: config.apiKeyLoaded === true,
      apiKeyTouched: false,
      isLocal: config.isLocal,
      providerType: config.providerType,
      copilotSendTimeoutMinutes: timeoutMsToMinutesInput(providerSettings?.copilotSendTimeoutMs),
    });
    setIsCreating(false);
    invalidateTest();
  };

  const handleCreate = () => {
    setFieldErrors({});
    setEditingProvider({
      id: '',
      name: '',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: '',
      hasStoredApiKey: false,
      apiKeyLoaded: true,
      apiKeyTouched: false,
      isLocal: false,
      providerType: 'openai',
      copilotSendTimeoutMinutes: String(DEFAULT_COPILOT_SEND_TIMEOUT_MINUTES),
    });
    setIsCreating(true);
    invalidateTest();
  };

  const handleSave = async () => {
    if (!editingProvider) return;

    const nextErrors: ProviderFieldErrors = {};
    if (!editingProvider.name.trim()) {
      nextErrors.name = t('providers.validation.nameRequired', 'Provider name is required.');
    }
    if (!isLinkedProviderType(editingProvider.providerType)) {
      const rawBaseUrl = editingProvider.baseUrl.trim();
      if (!rawBaseUrl) {
        nextErrors.baseUrl = t('providers.validation.baseUrlRequired', 'Base URL is required.');
      } else {
        try {
          const parsedBaseUrl = new URL(rawBaseUrl);
          const isSupportedProtocol = parsedBaseUrl.protocol === 'http:' || parsedBaseUrl.protocol === 'https:';
          const isUnsafeEndpoint = !isSecureProviderEndpoint(rawBaseUrl)
            || (!editingProvider.isLocal && parsedBaseUrl.protocol !== 'https:');
          if (!isSupportedProtocol || isUnsafeEndpoint || parsedBaseUrl.username || parsedBaseUrl.password || parsedBaseUrl.search || parsedBaseUrl.hash) {
            nextErrors.baseUrl = t(
              'providers.validation.baseUrlInvalid',
              editingProvider.isLocal
                ? 'Enter a valid HTTP or HTTPS URL without credentials, query parameters, or a fragment.'
                : 'Enter a valid HTTPS URL without credentials, query parameters, or a fragment.'
            );
          }
        } catch {
          nextErrors.baseUrl = t('providers.validation.baseUrlInvalid', 'Enter a valid provider URL.');
        }
      }
    }
    setFieldErrors(nextErrors);
    if (nextErrors.name) {
      nameInputRef.current?.focus();
      return;
    }
    if (nextErrors.baseUrl) {
      baseUrlInputRef.current?.focus();
      return;
    }

    setSaving(true);
    try {
      if (isCreating) {
        await createProviderConfig({
          name: editingProvider.name,
          baseUrl: editingProvider.baseUrl,
          apiKey: editingProvider.apiKey,
          isLocal: editingProvider.isLocal,
          providerType: editingProvider.providerType,
        });
        notify.success(t('providers.created', 'Provider created'));
      } else {
        const apiKeyUpdate =
          editingProvider.apiKeyTouched
            ? editingProvider.apiKey
            : undefined;
        const configUpdates = {
          name: editingProvider.name,
          baseUrl: editingProvider.baseUrl,
          apiKey: apiKeyUpdate,
          isLocal: editingProvider.isLocal,
          providerType: editingProvider.providerType,
        };
        if (editingProvider.providerType === 'copilot') {
          const timeoutMinutes = normalizeTimeoutMinutesInput(
            editingProvider.copilotSendTimeoutMinutes
          );
          await updateCopilotProvider(
            editingProvider.id,
            configUpdates,
            timeoutMinutes * 60_000,
          );
        } else {
          await updateProviderConfig(editingProvider.id, configUpdates);
        }
        notify.success(t('providers.updated', 'Provider updated'));
      }
      invalidateTest();
      setEditingProvider(null);
      setIsCreating(false);
    } catch (error) {
      console.error('Failed to save provider:', error);
      notify.error(
        getErrorMessage(error, t('errors.saveFailed', 'Failed to save provider'))
      );
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    if (!editingProvider) return;

    invalidateTest();
    const savedProvider = providerConfigs.find((provider) => provider.id === editingProvider.id);
    if (
      isCreating || !savedProvider || editingProvider.apiKeyTouched ||
      editingProvider.baseUrl !== savedProvider.baseUrl ||
      editingProvider.providerType !== savedProvider.providerType ||
      editingProvider.isLocal !== savedProvider.isLocal
    ) {
      notify.error(t('providers.testSaveFirst', 'Please save the provider before testing.'));
      return;
    }

    const revision = testRevision.current;
    setIsTesting(true);
    try {
      const response = await testConnection(editingProvider.id);
      if (revision !== testRevision.current) return;
      setTestResult({
        id: editingProvider.id,
        success: response.success,
        message: response.message,
      });
    } catch {
      if (revision !== testRevision.current) return;
      setTestResult({
        id: editingProvider.id || 'new',
        success: false,
        message: t('notify.connectionFailed', 'Connection failed'),
      });
    } finally {
      if (revision === testRevision.current) setIsTesting(false);
    }
  };

  const handleDelete = async () => {
    if (!editingProvider || isCreating || deleting) return;
    setDeleting(true);
    try {
      await deleteProviderConfig(editingProvider.id);
      invalidateTest();
      setEditingProvider(null);
      setIsDeleteConfirmOpen(false);
      notify.success(t('providers.deleted', 'Provider deleted'));
    } catch (error) {
      notify.error(
        getErrorMessage(error, t('errors.generic', 'Failed to delete provider'))
      );
    } finally {
      setDeleting(false);
    }
  };

  const handleRevealApiKey = async () => {
    if (!editingProvider) return;

    if (editingProvider.apiKeyLoaded) {
      setShowApiKey((current) => !current);
      return;
    }

    if (isCreating || !editingProvider.hasStoredApiKey) {
      return;
    }

    setRevealingProviderId(editingProvider.id);
    try {
      const revealedApiKey = await resolveProviderApiKey(editingProvider.id);
      setEditingProvider((current) =>
        current && current.id === editingProvider.id
          ? {
              ...current,
              apiKey: revealedApiKey || '',
              hasStoredApiKey: !!revealedApiKey,
              apiKeyLoaded: true,
              apiKeyTouched: false,
            }
          : current
      );
      setShowApiKey(true);
    } catch (error) {
      notify.error(getErrorMessage(error, 'Failed to reveal the stored API key.'));
    } finally {
      setRevealingProviderId(null);
    }
  };

  const handleReplaceApiKey = () => {
    setShowApiKey(false);
    setEditingProvider((current) =>
      current
        ? {
            ...current,
            apiKey: '',
            apiKeyLoaded: true,
            apiKeyTouched: false,
          }
        : current
    );
    queueMicrotask(() => {
      apiKeyInputRef.current?.focus();
    });
  };

  const handleClearStoredApiKey = () => {
    invalidateTest();
    setShowApiKey(false);
    setEditingProvider((current) =>
      current
        ? {
            ...current,
            apiKey: '',
            hasStoredApiKey: false,
            apiKeyLoaded: true,
            apiKeyTouched: true,
          }
        : current
    );
  };

  if (editingProvider) {
    const showLinkedFields = !isLinkedProviderType(editingProvider.providerType);

    return (
      <div className="space-y-4 animate-in fade-in slide-in-from-right-4 duration-300">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
          <div className="flex items-center gap-2">
            <button type="button" aria-label={t('providers.backToProviders', 'Back to providers')} onClick={() => { invalidateTest(); setEditingProvider(null); }} className="shrink-0 rounded-full p-1 hover:bg-muted">
              <Icon name="arrow-left" size={18} />
            </button>
            <h3 className="text-lg font-medium">
              {isCreating
                ? t('providers.add', 'Add Provider')
                : t('providers.edit', 'Edit Provider')}
            </h3>
          </div>
          {!isCreating && (
            <Button
              variant="ghost"
              className="text-destructive hover:bg-destructive/10 hover:text-destructive"
              onClick={() => setIsDeleteConfirmOpen(true)}
            >
              <Icon name="trash" size={16} />
              {t('common.delete', 'Delete')}
            </Button>
          )}
        </div>

        <div className="space-y-4">
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))] gap-4">
            <div className="space-y-1">
              <label htmlFor="provider-name" className="text-sm font-medium">{t('common.name', 'Name')}</label>
              <Input
                id="provider-name"
                ref={nameInputRef}
                value={editingProvider.name}
                aria-invalid={Boolean(fieldErrors.name)}
                aria-describedby={fieldErrors.name ? 'provider-name-error' : undefined}
                onChange={(event) => {
                  setFieldErrors((current) => ({ ...current, name: undefined }));
                  setEditingProvider({ ...editingProvider, name: event.target.value });
                }}
                placeholder={t('providers.form.namePlaceholder', 'e.g. OpenAI, Local Mistral')}
              />
              {fieldErrors.name && <p id="provider-name-error" className="text-xs text-destructive">{fieldErrors.name}</p>}
            </div>
            <div className="space-y-1">
              <label htmlFor="provider-type" className="text-sm font-medium">{t('common.type', 'Type')}</label>
              <select
                id="provider-type"
                className="h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
                value={editingProvider.providerType}
                disabled={isLinkedProviderType(editingProvider.providerType)}
                onChange={(event) => {
                  invalidateTest();
                  const providerType = event.target.value;
                  setEditingProvider({
                    ...editingProvider,
                    providerType,
                    baseUrl: defaultBaseUrlByProviderType[providerType] ?? '',
                    isLocal: isLocalProviderType(providerType),
                  });
                  setFieldErrors((current) => ({ ...current, baseUrl: undefined }));
                }}
              >
                {isLinkedProviderType(editingProvider.providerType) && (
                  <option value={editingProvider.providerType}>
                    {editingProvider.providerType === 'copilot'
                      ? t('providers.types.copilot', 'GitHub Copilot')
                      : t('providers.types.chatgpt', 'ChatGPT')}
                  </option>
                )}
                {providerTypeOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {t(option.labelKey, option.fallback)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {showLinkedFields && (
            <>
              <div className="space-y-1">
                <label htmlFor="provider-base-url" className="text-sm font-medium">
                  {t('providers.form.baseUrlLabel', 'Base URL')}
                </label>
                <Input
                  id="provider-base-url"
                  ref={baseUrlInputRef}
                  value={editingProvider.baseUrl}
                  aria-invalid={Boolean(fieldErrors.baseUrl)}
                  aria-describedby={fieldErrors.baseUrl ? 'provider-base-url-error' : undefined}
                  onChange={(event) => {
                    invalidateTest();
                    setFieldErrors((current) => ({ ...current, baseUrl: undefined }));
                    setEditingProvider({ ...editingProvider, baseUrl: event.target.value });
                  }}
                  placeholder={t('providers.form.baseUrlPlaceholder', 'https://api.openai.com/v1')}
                />
                {fieldErrors.baseUrl && <p id="provider-base-url-error" className="text-xs text-destructive">{fieldErrors.baseUrl}</p>}
              </div>

              <div className="flex items-center justify-between gap-4 rounded-md border border-border bg-card/40 px-3 py-2.5">
                <div className="min-w-0 space-y-0.5">
                  <label htmlFor="provider-local-endpoint" className="text-sm font-medium">
                    {t('providers.form.localEndpointLabel', 'Local endpoint')}
                  </label>
                  <p className="text-xs text-muted-foreground">
                    {t(
                      'providers.form.localEndpointDescription',
                      'Allow HTTP for a provider running on this device. Leave this off for remote services.'
                    )}
                  </p>
                </div>
                <Switch
                  id="provider-local-endpoint"
                  checked={editingProvider.isLocal}
                  disabled={isLocalProviderType(editingProvider.providerType)}
                  onCheckedChange={(isLocal) => {
                    invalidateTest();
                    setFieldErrors((current) => ({ ...current, baseUrl: undefined }));
                    setEditingProvider({ ...editingProvider, isLocal });
                  }}
                />
              </div>

              <div className="space-y-1">
                <label htmlFor="provider-api-key" className="text-sm font-medium">
                  {t('providers.form.apiKeyLabel', 'API Key')}
                </label>
                <div className="space-y-2">
                  <div className="relative">
                    <Input
                      id="provider-api-key"
                      ref={apiKeyInputRef}
                      autoFocus={!isCreating && !editingProvider.isLocal && !editingProvider.hasStoredApiKey && !editingProvider.apiKey}
                      type={showApiKey ? 'text' : 'password'}
                      value={editingProvider.apiKey}
                      onChange={(event) => {
                        invalidateTest();
                        setEditingProvider({
                          ...editingProvider,
                          apiKey: event.target.value,
                          apiKeyLoaded: true,
                          apiKeyTouched: true,
                        });
                      }}
                      placeholder={
                        !isCreating &&
                        editingProvider.hasStoredApiKey &&
                        !editingProvider.apiKeyLoaded &&
                        !editingProvider.apiKeyTouched
                          ? t('providers.form.apiKeyStoredPlaceholder', 'Stored locally by Macro')
                          : t('providers.form.apiKeyPlaceholder', 'sk-...')
                      }
                      className="pr-10 font-mono"
                    />
                    {(editingProvider.apiKeyLoaded || editingProvider.hasStoredApiKey) && (
                      <button
                        type="button"
                        onClick={() => void handleRevealApiKey()}
                        disabled={revealingProviderId === editingProvider.id}
                        className="absolute inset-y-0 right-0 flex w-10 items-center justify-center text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                        aria-label={
                          showApiKey
                            ? t('providers.form.hideApiKey', 'Hide API key')
                            : t('providers.form.revealApiKey', 'Reveal API key')
                        }
                        title={
                          showApiKey
                            ? t('providers.form.hideApiKey', 'Hide API key')
                            : t('providers.form.revealApiKey', 'Reveal API key')
                        }
                      >
                        {revealingProviderId === editingProvider.id ? (
                          <Icon name="loader" size={16} className="animate-spin" />
                        ) : (
                          <Icon name={showApiKey ? 'eye-off' : 'eye'} size={16} />
                        )}
                      </button>
                    )}
                  </div>
                  {!isCreating &&
                    editingProvider.hasStoredApiKey &&
                    !editingProvider.apiKeyTouched && (
                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <span className="mr-auto">{t('providers.form.apiKeyStoredHint', 'This key is stored locally by Macro.')}</span>
                        <Button variant="ghost" size="sm" onClick={handleReplaceApiKey}>
                          {t('providers.form.replaceApiKey', 'Replace')}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-destructive hover:text-destructive"
                          onClick={handleClearStoredApiKey}
                        >
                          {t('providers.form.clearApiKey', 'Clear stored key')}
                        </Button>
                      </div>
                    )}
                </div>
              </div>
            </>
          )}

          {editingProvider.providerType === 'copilot' && (
            <div className="space-y-1">
              <label className="text-sm font-medium">
                {t('providers.form.copilotResponseTimeoutLabel', 'Copilot response timeout')}
              </label>
              <div className="flex items-center gap-2">
                <Input
                  type="number"
                  min="1"
                  step="any"
                  value={editingProvider.copilotSendTimeoutMinutes}
                  onChange={(event) =>
                    setEditingProvider({
                      ...editingProvider,
                      copilotSendTimeoutMinutes: event.target.value,
                    })
                  }
                  onBlur={() =>
                    setEditingProvider({
                      ...editingProvider,
                      copilotSendTimeoutMinutes: String(
                        normalizeTimeoutMinutesInput(editingProvider.copilotSendTimeoutMinutes)
                      ),
                    })
                  }
                />
                <span className="text-sm text-muted-foreground">
                  {t('common.minutes', 'minutes')}
                </span>
              </div>
            </div>
          )}

          {testResult && (
            <div
              className={cn(
                'rounded-md p-3 text-sm',
                testResult.success
                  ? 'bg-secondary text-secondary-foreground'
                  : 'bg-destructive/10 text-destructive'
              )}
            >
              <div className="flex items-center gap-2">
                <Icon name={testResult.success ? 'check' : 'alert-circle'} size={16} />
                {testResult.message}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
            {showLinkedFields && (
              <Button
                variant="secondary"
                onClick={handleTest}
                isLoading={isTesting}
                size="sm"
                aria-label={t('providers.testConnection', 'Test Connection')}
              >
                {t('providers.testConnection', 'Test Connection')}
              </Button>
            )}
            <Button size="sm" onClick={handleSave} isLoading={saving}>
              {t('providers.saveProvider', 'Save Provider')}
            </Button>
          </div>
        </div>

        <ConfirmPromptModal
          isOpen={isDeleteConfirmOpen}
          title={t('common.delete', 'Delete')}
          description={t('common.confirmDelete', 'Are you sure?')}
          confirmLabel={t('common.delete', 'Delete')}
          cancelLabel={t('common.cancel', 'Cancel')}
          confirmVariant="error"
          isSubmitting={deleting}
          onCancel={() => {
            if (!deleting) {
              setIsDeleteConfirmOpen(false);
            }
          }}
          onConfirm={() => {
            void handleDelete();
          }}
        />
      </div>
    );
  }

  function renderProvider(provider: ProviderConfig) {
    const status = getProviderStatus(provider);
    const statusLabel = status && <ConnectionStatus {...status} />;
    const isManagedMacroAi = isMacroAiProvider(provider.id);
    const authError = authErrorsByProvider[provider.id];
    const hasLinkedSession = providerHasAuthSession(provider);

    if (isLinkedProviderType(provider.providerType)) {
      const isCopilot = provider.providerType === 'copilot';
      const isRefreshingCopilotStatus =
        isCopilot && refreshingCopilotProviderIds.includes(provider.id);
      const copilotStatus = isCopilot ? copilotStatusByProvider[provider.id] : undefined;
      const copilotDownloadState = isCopilot
        ? copilotDownloadStateByProvider[provider.id]
        : undefined;
      const copilotAuthState = isCopilot ? copilotAuthStateByProvider[provider.id] : undefined;
      const isCopilotDownloading = !!copilotDownloadState;
      const isCopilotAuthorizing = !!copilotAuthState;
      const showDownloadCopilotCta =
        isCopilot &&
        !isCopilotDownloading &&
        !isCopilotAuthorizing &&
        (!copilotStatus ||
          copilotStatus.runtime_status === 'missing' ||
          copilotStatus.runtime_status === 'update_required');
      const showTroubleshootCopilotCta =
        isCopilot &&
        !isCopilotDownloading &&
        !isCopilotAuthorizing &&
        !!copilotStatus &&
        (copilotStatus.runtime_status === 'error' ||
          ['policy_blocked', 'quota_or_auth_error', 'error'].includes(
            copilotStatus.auth_status
          ));
      const showConnectCopilotCta =
        isCopilot &&
        !isCopilotDownloading &&
        !isCopilotAuthorizing &&
        !!copilotStatus &&
        copilotStatus.runtime_status === 'ready' &&
        copilotStatus.auth_status === 'login_required';
      const showChatGptConnectCta = !isCopilot && !hasLinkedSession;
      const showDisconnectCta = !isCopilot && hasLinkedSession;
      const copilotConnectionHint =
        copilotStatus?.auth_source === 'oauth'
          ? 'Copilot CLI'
          : copilotStatus?.auth_source === 'gh-cli'
            ? 'GitHub CLI'
            : copilotStatus?.auth_source === 'env'
              ? t('providers.copilot.envConnectedHint', 'Environment variable')
              : null;
      const showAuthError =
        !!authError &&
        (!isCopilot ||
          showTroubleshootCopilotCta ||
          copilotStatus?.runtime_status === 'error');
      let linkedHint: string | null | undefined;
      if (!isCopilot && hasLinkedSession) {
        linkedHint = [provider.accountLabel, provider.planType].filter(Boolean).join(' · ');
      } else if (showTroubleshootCopilotCta && !showAuthError) {
        linkedHint = copilotStatus?.error_message || copilotStatus?.status_message ||
          t('providers.copilot.troubleshootHint', 'GitHub Copilot needs attention before it can be used.');
      } else if (showDownloadCopilotCta) {
        linkedHint = copilotStatus?.error_message;
      } else if (!isCopilotDownloading && !isCopilotAuthorizing &&
        copilotStatus?.runtime_status === 'ready' && copilotStatus.auth_status === 'connected') {
        linkedHint = [copilotStatus.account_label ?? provider.accountLabel, copilotConnectionHint]
          .filter(Boolean).join(' · ');
      }
      const copilotDownloadProgressPercent =
        copilotDownloadState?.totalBytes && copilotDownloadState.totalBytes > 0
          ? Math.min(
              100,
              Math.round(
                (copilotDownloadState.downloadedBytes / copilotDownloadState.totalBytes) * 100
              )
            )
          : null;
      const copilotDeviceUrl = copilotAuthState?.verificationUrl || COPILOT_DEVICE_FLOW_URL;

      return (
        <div key={provider.id} role="group" aria-label={provider.name}>
          <div className="settings-row min-h-14">
            <ConnectionIdentity name={provider.name} logo={providerLogo(provider.id)} status={statusLabel}>
              {linkedHint && (
                <p
                  className="min-w-0 break-words text-xs text-muted-foreground"
                  title={copilotStatus?.auth_status === 'connected' && copilotStatus.auth_source === 'oauth'
                    ? t('providers.copilot.oauthConnectedHint', 'Switch accounts in Copilot CLI.')
                    : undefined}
                >
                  {linkedHint}
                </p>
              )}
            </ConnectionIdentity>
            <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
              {isCopilot && !isRefreshingCopilotStatus && !isCopilotDownloading ? (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-8 w-8 p-0"
                  onClick={() => void refreshCopilotProviderStatus(provider.id)}
                  aria-label={t('providers.copilot.recheckStatus', 'Re-check status')}
                  title={t('providers.copilot.recheckStatus', 'Re-check status')}
                >
                  <Icon name="refresh-cw" size={15} />
                </Button>
              ) : null}

              {showDisconnectCta && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={async () => {
                    try {
                      await disconnectProviderAuth(provider.id);
                      notify.success(
                        isCopilot
                          ? t('providers.copilotDisconnected', 'GitHub Copilot disconnected')
                          : t('providers.chatgptDisconnected', 'ChatGPT disconnected')
                      );
                    } catch (error) {
                      notify.error(
                        getErrorMessage(
                          error,
                          t('providers.failedDisconnect', 'Failed to disconnect')
                        )
                      );
                    }
                  }}
                  disabled={!hasLinkedSession}
                >
                  {t('providers.disconnect', 'Disconnect')}
                </Button>
              )}

              <Button variant="ghost" size="sm" onClick={() => handleEdit(provider)}>
                {t('common.edit', 'Edit')}
              </Button>

              {isRefreshingCopilotStatus ? (
                <Button
                  variant="ghost"
                  size="sm"
                  isLoading
                  className="h-8 w-8 p-0"
                  aria-label={t('providers.status.checking', 'Checking')}
                  title={t('providers.status.checking', 'Checking')}
                />
              ) : isCopilotDownloading ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={async () => {
                    try {
                      await cancelCopilotRuntimeDownload(provider.id);
                    } catch (error) {
                      notify.error(
                        getErrorMessage(
                          error,
                          t(
                            'providers.failedConnectCopilot',
                            'Failed to cancel the Copilot runtime download'
                          )
                        )
                      );
                    }
                  }}
                >
                  {t('common.cancel', 'Cancel')}
                </Button>
              ) : showDownloadCopilotCta ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={async () => {
                    try {
                      await startCopilotRuntimeDownload(provider.id);
                      notify.success(
                        t(
                          'providers.copilot.runtimeDownloaded',
                          'GitHub Copilot runtime is ready'
                        )
                      );
                    } catch (error) {
                      const message = getErrorMessage(
                        error,
                        t(
                          'providers.copilot.runtimeDownloadFailed',
                          'Failed to download GitHub Copilot runtime'
                        )
                      );
                      if (message !== 'GitHub Copilot runtime download was cancelled.') {
                        notify.error(message);
                      }
                    }
                  }}
                >
                  {t('providers.copilot.downloadRuntime', 'Download Copilot')}
                </Button>
              ) : showTroubleshootCopilotCta ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => openExternalDocs(COPILOT_TROUBLESHOOT_DOCS_URL)}
                >
                  {t('providers.copilot.troubleshoot', 'Troubleshoot')}
                </Button>
              ) : showConnectCopilotCta ? (
                <Button
                  variant="secondary"
                  size="sm"
                  className={connectClass}
                  onClick={async () => {
                    try {
                      await startCopilotAuth(provider.id);
                      notify.success(
                        t('providers.copilotLinked', 'GitHub Copilot linked')
                      );
                    } catch (error) {
                      const message = getErrorMessage(
                        error,
                        t(
                          'providers.failedConnectCopilot',
                          'Failed to connect with GitHub Copilot'
                        )
                      );
                      if (message !== 'GitHub Copilot login was cancelled.') {
                        notify.error(message);
                      }
                    }
                  }}
                >
                  {t('providers.connectCopilot', 'Sign in')}
                </Button>
              ) : showChatGptConnectCta ? (
                <Button
                  variant="secondary"
                  size="sm"
                  className={connectClass}
                  disabled={provider.authStatus === 'authorizing'}
                  onClick={async () => {
                    try {
                      await startChatGptAuth(provider.id);
                      notify.success(t('providers.chatgptLinked', 'ChatGPT linked'));
                    } catch (error) {
                      notify.error(
                        getErrorMessage(
                          error,
                          t('providers.failedConnectChatGpt', 'Failed to connect with ChatGPT')
                        )
                      );
                    }
                  }}
                >
                  {provider.authStatus === 'authorizing'
                    ? t('providers.connectingChatGpt', 'Connecting…')
                    : t('providers.connectChatGpt', 'Sign in')}
                </Button>
              ) : null}
            </div>
          </div>

          {isCopilotDownloading && copilotDownloadState && (
            <div className="mb-3 rounded-lg border border-border/60 bg-muted/20 p-3">
              <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
                <span>{copilotDownloadState.message}</span>
                {copilotDownloadState.totalBytes ? (
                  <span className="font-mono">
                    {formatBytes(copilotDownloadState.downloadedBytes)} /{' '}
                    {formatBytes(copilotDownloadState.totalBytes)}
                  </span>
                ) : null}
              </div>
              <div className="mt-3 h-2 overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-primary transition-all"
                  style={{
                    width:
                      copilotDownloadProgressPercent === null
                        ? '20%'
                        : `${copilotDownloadProgressPercent}%`,
                  }}
                />
              </div>
            </div>
          )}

          {isCopilotAuthorizing && copilotAuthState && (
            <div className="mb-3 rounded-lg border border-primary/20 bg-primary/5 p-3 text-sm">
              <div className="font-medium text-foreground">
                {t('providers.copilot.finishLoginTitle', 'Finish login in your browser')}
              </div>
              <div className="mt-1 text-xs text-muted-foreground">
                {copilotAuthState.message}
              </div>
              <div className="mt-3 grid gap-3 md:grid-cols-2">
                <div className="rounded-md border border-border/70 bg-background px-3 py-2">
                  <div className="text-[11px] uppercase tracking-wide text-muted-foreground">
                    {t('providers.copilot.deviceCode', 'Device code')}
                  </div>
                  <div className="mt-1 font-mono text-lg text-foreground">
                    {copilotAuthState.userCode || '...'}
                  </div>
                </div>
                <div className="rounded-md border border-border/70 bg-background px-3 py-2">
                  <div className="text-[11px] uppercase tracking-wide text-muted-foreground">
                    {t('providers.copilot.browserUrl', 'Browser URL')}
                  </div>
                  <div className="mt-1 break-all text-xs text-foreground">
                    {copilotDeviceUrl}
                  </div>
                </div>
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() =>
                    void copyToClipboard(
                      copilotAuthState.userCode || '',
                      t('providers.copilot.codeCopied', 'Device code copied')
                    )
                  }
                  disabled={!copilotAuthState.userCode}
                >
                  <Icon name="copy" size={14} />
                  {t('providers.copilot.copyCode', 'Copy code')}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => openExternalDocs(copilotDeviceUrl)}
                >
                  <Icon name="external-link" size={14} />
                  {t('providers.copilot.openBrowser', 'Open browser')}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={async () => {
                    try {
                      await cancelCopilotAuth(provider.id);
                    } catch (error) {
                      notify.error(
                        getErrorMessage(
                          error,
                          t(
                            'providers.failedConnectCopilot',
                            'Failed to cancel Copilot login'
                          )
                        )
                      );
                    }
                  }}
                >
                  {t('common.cancel', 'Cancel')}
                </Button>
              </div>
            </div>
          )}

          {showAuthError && authError && (
            <div className="mb-3 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
              {translateAuthError(authError.code, authError.message)}
            </div>
          )}
        </div>
      );
    }

    const logo = providerLogo(provider.id);
    const needsKey = !provider.isLocal && !isManagedMacroAi && !providerHasUsableCredentials(provider);
    return (
      <div key={provider.id} role="group" aria-label={provider.name} className="settings-row min-h-14">
        <ConnectionIdentity name={provider.name} logo={logo} status={statusLabel}>
          {isManagedMacroAi ? (
            <p className="text-xs text-muted-foreground">{t('providers.macroAi.included', 'AI included with the Macro beta')}</p>
          ) : (!needsKey || !logo) && (
            <p className="truncate text-xs text-muted-foreground" title={provider.baseUrl}>
              {provider.baseUrl || getProviderTypeLabel(provider.providerType)}
            </p>
          )}
        </ConnectionIdentity>
        {!isManagedMacroAi && (
          <Button
            variant={needsKey ? 'secondary' : 'ghost'}
            size="sm"
            className={cn('ml-auto', needsKey && connectClass)}
            onClick={() => handleEdit(provider)}
          >
            {needsKey ? t('providers.connections.addKey', 'Add API key') : t('common.edit', 'Edit')}
          </Button>
        )}
      </div>
    );
  }

  return (
    <Tabs defaultValue="argentic" className="animate-fade-in">
      <SettingsTabsList
        label={t('providers.connections.title', 'AI connections')}
        tabs={[
          { value: 'argentic', icon: Layers, label: t('providers.connections.argentic', 'Model providers') },
          { value: 'external', icon: SquareTerminal, label: t('providers.connections.external', 'External assistants') },
        ]}
      />
      <TabsContent value="argentic" className="space-y-6">
        {providerConfigs.length > 0 ? (
          <>
            <SettingsCollectionHeader
              wrapActions
              searchPlaceholder={t('providers.searchPlaceholder', 'Search providers...')}
              action={(
                <Button
                  onClick={handleCreate}
                  className="h-9 w-9 shrink-0 p-0"
                  aria-label={t('providers.add', 'Add Provider')}
                  title={t('providers.add', 'Add Provider')}
                >
                  <Icon name="plus" size={16} />
                </Button>
              )}
            />

            {providerGroups.length === 0 ? (
              <SettingsSearchEmpty
                message={t('providers.noProvidersFound', 'No providers found matching your search.')}
              />
            ) : (
              providerGroups.map((group) => (
                <section key={group.id} className="space-y-2">
                  <SettingsSectionHeader title={group.title} />
                  <div className="settings-group">
                    {group.providers.map(renderProvider)}
                  </div>
                </section>
              ))
            )}
          </>
        ) : (
          <SettingsEmptyState
            icon="server"
            title={t('chat.noProvidersConfigured', 'No providers configured')}
            description={t('providers.emptyDescription', 'Add a provider to connect Macro to an AI service.')}
            action={<Button onClick={handleCreate} className="h-9 px-3" size="sm">
              <Icon name="plus" size={15} />
              {t('providers.add', 'Add Provider')}
            </Button>}
          />
        )}
      </TabsContent>
      <TabsContent value="external">
        <ExternalHarnessSettings />
      </TabsContent>
    </Tabs>
  );
};
