import { create } from 'zustand';
import type { SpeechProviderConfig, SpeechTranscriptionResult } from '../types';
import {
  createSpeechProviderConfig,
  deleteSpeechProviderConfig,
  isTauriAvailable,
  listSpeechProviderConfigs,
  transcribeSpeech,
  updateSpeechProviderConfig,
} from '../services/tauriIpc';
import {
  loadPersistedPreference,
  loadPreference,
  PREF_KEYS,
  savePreference,
} from '../services/preferences';
import { isMacroAiSpeechProvider, MACRO_AI_SPEECH_PROVIDER_ID } from '../config/macroAi';
import { resolveSpeechProviderSelection } from '../services/speech/providerSelection';

interface CreateSpeechProviderInput {
  name: string;
  providerType: 'openai-compatible' | 'deepgram';
  baseUrl: string;
  model: string;
  apiKey?: string;
  isLocal: boolean;
  isEnabled: boolean;
}

interface SpeechToTextState {
  providers: SpeechProviderConfig[];
  selectedProviderId: string | null;
  providerSelectionDisabled: boolean;
  language: string;
  maxDurationSeconds: number;
  enhancementEnabled: boolean;
  isInitialized: boolean;
  isLoading: boolean;
  error: string | null;
  initialize: () => Promise<void>;
  reloadProviders: () => Promise<void>;
  selectProvider: (id: string | null) => Promise<void>;
  setLanguage: (language: string) => Promise<void>;
  setMaxDurationSeconds: (seconds: number) => Promise<void>;
  setEnhancementEnabled: (enabled: boolean) => Promise<void>;
  createProvider: (input: CreateSpeechProviderInput) => Promise<void>;
  updateProvider: (id: string, input: Partial<CreateSpeechProviderInput>) => Promise<void>;
  deleteProvider: (id: string) => Promise<void>;
  transcribe: (input: {
    providerId: string;
    audio: Uint8Array;
    mimeType: string;
    fileName: string;
  }) => Promise<SpeechTranscriptionResult>;
}

let initializePromise: Promise<void> | null = null;

const errorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error ? error.message : fallback;

const maxDurationForProvider = (providerId: string | null): number =>
  providerId === MACRO_AI_SPEECH_PROVIDER_ID ? 120 : 600;

export const useSpeechToTextStore = create<SpeechToTextState>((set, get) => ({
  providers: [],
  selectedProviderId: null,
  providerSelectionDisabled: false,
  language: 'auto',
  maxDurationSeconds: 120,
  enhancementEnabled: false,
  isInitialized: false,
  isLoading: false,
  error: null,

  initialize: async () => {
    if (get().isInitialized) return;
    if (initializePromise) return initializePromise;
    initializePromise = (async () => {
      set({ isLoading: true, error: null });
      try {
        const [persistedProviderId, language, maxDurationSeconds, enhancementEnabled] = await Promise.all([
          loadPersistedPreference<string>(PREF_KEYS.SPEECH_PROVIDER_ID),
          loadPreference<string>(PREF_KEYS.SPEECH_LANGUAGE),
          loadPreference<number>(PREF_KEYS.SPEECH_MAX_DURATION_SECONDS),
          loadPreference<boolean>(PREF_KEYS.SPEECH_ENHANCEMENT_ENABLED),
        ]);
        const providers = isTauriAvailable() ? await listSpeechProviderConfigs() : [];
        const selectedProviderId = resolveSpeechProviderSelection(providers, persistedProviderId);
        const normalizedDuration = Math.min(maxDurationForProvider(selectedProviderId), maxDurationSeconds);
        set({
          providers,
          selectedProviderId,
          providerSelectionDisabled: persistedProviderId === '',
          language,
          maxDurationSeconds: normalizedDuration,
          enhancementEnabled,
          isInitialized: true,
          isLoading: false,
        });
      } catch (error) {
        set({ error: errorMessage(error, 'Failed to initialize speech-to-text.'), isLoading: false });
      } finally {
        initializePromise = null;
      }
    })();
    return initializePromise;
  },

  reloadProviders: async () => {
    if (!isTauriAvailable()) return;
    const providers = await listSpeechProviderConfigs();
    const { selectedProviderId, providerSelectionDisabled, maxDurationSeconds } = get();
    const nextProviderId = resolveSpeechProviderSelection(providers, providerSelectionDisabled ? '' : selectedProviderId);
    const nextDuration = Math.min(maxDurationForProvider(nextProviderId), maxDurationSeconds);
    set({ providers, selectedProviderId: nextProviderId, maxDurationSeconds: nextDuration });
    await Promise.all([
      nextProviderId !== null && nextProviderId !== selectedProviderId
        ? savePreference(PREF_KEYS.SPEECH_PROVIDER_ID, nextProviderId) : undefined,
      nextDuration < maxDurationSeconds
        ? savePreference(PREF_KEYS.SPEECH_MAX_DURATION_SECONDS, nextDuration) : undefined,
    ]);
  },

  selectProvider: async (id) => {
    const duration = Math.min(maxDurationForProvider(id), get().maxDurationSeconds);
    set({ selectedProviderId: id, providerSelectionDisabled: id === null, maxDurationSeconds: duration });
    await Promise.all([
      savePreference(PREF_KEYS.SPEECH_PROVIDER_ID, id ?? ''),
      savePreference(PREF_KEYS.SPEECH_MAX_DURATION_SECONDS, duration),
    ]);
  },

  setLanguage: async (language) => {
    set({ language });
    await savePreference(PREF_KEYS.SPEECH_LANGUAGE, language);
  },

  setMaxDurationSeconds: async (seconds) => {
    const maximum = maxDurationForProvider(get().selectedProviderId);
    const normalized = Math.min(maximum, Math.max(10, Math.round(seconds)));
    set({ maxDurationSeconds: normalized });
    await savePreference(PREF_KEYS.SPEECH_MAX_DURATION_SECONDS, normalized);
  },

  setEnhancementEnabled: async (enabled) => {
    set({ enhancementEnabled: enabled });
    await savePreference(PREF_KEYS.SPEECH_ENHANCEMENT_ENABLED, enabled);
  },

  createProvider: async (input) => {
    await createSpeechProviderConfig(input);
    await get().reloadProviders();
  },

  updateProvider: async (id, input) => {
    await updateSpeechProviderConfig({ id, ...input });
    await get().reloadProviders();
  },

  deleteProvider: async (id) => {
    await deleteSpeechProviderConfig(id);
    await get().reloadProviders();
  },

  transcribe: async ({ providerId, audio, mimeType, fileName }) => {
    const { language, providers } = get();
    const provider = providers.find((entry) => entry.id === providerId);
    if (!provider) throw new Error('No speech-to-text provider is selected.');
    if (!provider.isEnabled) throw new Error('The selected speech-to-text provider is disabled.');
    if (
      !provider.isLocal &&
      !provider.hasStoredApiKey &&
      !isMacroAiSpeechProvider(provider.id)
    ) {
      throw new Error('The selected speech-to-text provider requires an API key.');
    }
    return transcribeSpeech({
      providerId: provider.id,
      audio,
      mimeType,
      fileName,
      language,
    });
  },
}));
