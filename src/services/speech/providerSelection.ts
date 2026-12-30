import { isMacroAiSpeechProvider, MACRO_AI_SPEECH_PROVIDER_ID } from '../../config/macroAi';
import type { SpeechProviderConfig } from '../../types';

export const speechProviderNeedsKey = (provider: SpeechProviderConfig) =>
  !provider.isLocal && !provider.hasStoredApiKey && !isMacroAiSpeechProvider(provider.id);

const MAX_DURATION_SECONDS = 600;

export const maxSpeechDuration = (id: string | null) => isMacroAiSpeechProvider(id) ? 120 : MAX_DURATION_SECONDS;

export const resolveSpeechDuration = (id: string | null, seconds: number) => {
  const preferredDurationSeconds = Math.min(MAX_DURATION_SECONDS, Math.max(10, Math.round(seconds)));
  return {
    preferredDurationSeconds,
    maxDurationSeconds: Math.min(maxSpeechDuration(id), preferredDurationSeconds),
  };
};

export const resolveSpeechProviderSelection = (
  providers: readonly SpeechProviderConfig[],
  persistedProviderId?: string | null,
): string | null => {
  if (persistedProviderId === '') return null;
  const enabledProviders = providers.filter((provider) => provider.isEnabled);
  const preferredProviderId = persistedProviderId ?? MACRO_AI_SPEECH_PROVIDER_ID;
  if (enabledProviders.some((provider) => provider.id === preferredProviderId)) {
    return preferredProviderId;
  }
  return enabledProviders.find((provider) => provider.id === MACRO_AI_SPEECH_PROVIDER_ID)?.id
    ?? enabledProviders[0]?.id
    ?? null;
};
