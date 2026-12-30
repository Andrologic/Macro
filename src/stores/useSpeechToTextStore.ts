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
import {
  resolveSpeechDuration,
  resolveSpeechProviderSelection,
  speechProviderNeedsKey,
} from '../services/speech/providerSelection';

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
  preferredDurationSeconds: number;
  maxDurationSeconds: number;
  enhancementEnabled: boolean;
  isInitialized: boolean;
  isLoading: boolean;
  error: string | null;
  initialize: () => Promise<void>;
  catalogRefreshError: string | null;
  refreshAfterCreate: () => Promise<void>;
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

export const useSpeechToTextStore = create<SpeechToTextState>((set, get) => ({
  providers: [],
  selectedProviderId: null,
  providerSelectionDisabled: false,
  language: 'auto',
  ...resolveSpeechDuration(null, 120),
  enhancementEnabled: false,
  isInitialized: false,
  isLoading: false,
  error: null,
  catalogRefreshError: null,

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
        set({
          providers,
          selectedProviderId,
          providerSelectionDisabled: persistedProviderId === '',
          language,
          ...resolveSpeechDuration(selectedProviderId, maxDurationSeconds),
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
    const { selectedProviderId, providerSelectionDisabled, preferredDurationSeconds } = get();
    const nextProviderId = resolveSpeechProviderSelection(providers, providerSelectionDisabled ? '' : selectedProviderId);
    set({
      providers,
      catalogRefreshError: null,
      selectedProviderId: nextProviderId,
      ...resolveSpeechDuration(nextProviderId, preferredDurationSeconds),
    });
    if (nextProviderId !== null && nextProviderId !== selectedProviderId) {
      await savePreference(PREF_KEYS.SPEECH_PROVIDER_ID, nextProviderId);
    }
  },

  selectProvider: async (id) => {
    set({
      selectedProviderId: id,
      providerSelectionDisabled: id === null,
      ...resolveSpeechDuration(id, get().preferredDurationSeconds),
    });
    await savePreference(PREF_KEYS.SPEECH_PROVIDER_ID, id ?? '');
  },

  setLanguage: async (language) => {
    set({ language });
    await savePreference(PREF_KEYS.SPEECH_LANGUAGE, language);
  },

  setMaxDurationSeconds: async (seconds) => {
    if (!Number.isFinite(seconds)) return;
    const duration = resolveSpeechDuration(get().selectedProviderId, seconds);
    set(duration);
    await savePreference(PREF_KEYS.SPEECH_MAX_DURATION_SECONDS, duration.preferredDurationSeconds);
  },

  setEnhancementEnabled: async (enabled) => {
    set({ enhancementEnabled: enabled });
    await savePreference(PREF_KEYS.SPEECH_ENHANCEMENT_ENABLED, enabled);
  },

  createProvider: async (input) => {
    const created = await createSpeechProviderConfig(input);
    set(({ providers }) => ({
      providers: [...providers.filter(provider => provider.id !== created.id), created],
    }));
    await get().refreshAfterCreate();
  },

  refreshAfterCreate: async () => {
    try {
      await get().reloadProviders();
    } catch (error) {
      set({ catalogRefreshError: error instanceof Error ? error.message : String(error) });
    }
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
    if (speechProviderNeedsKey(provider)) {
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
