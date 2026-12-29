import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act } from 'react';
import type React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SpeechProviderConfig } from '../../../../types';
import { useSpeechToTextStore } from '../../../../stores/useSpeechToTextStore';
import { installTauriRuntimeMock, removeTauriRuntimeMock } from '../../../../test-utils/tauriRuntime';

const realSpeechStore = useSpeechToTextStore;

let container: HTMLDivElement;
let root: Root | null;
let importCounter = 0;
let transcribeMock: ReturnType<typeof mock>;
let cancelRecorderMock: ReturnType<typeof mock>;
let saveDuration: ReturnType<typeof mock>;
let notifyError: ReturnType<typeof mock>;
let updateService: ReturnType<typeof mock>;
let failRecording: ((error: Error) => void) | undefined;

const provider: SpeechProviderConfig = {
  id: 'fake-local',
  name: 'Fake local provider',
  providerType: 'openai-compatible',
  baseUrl: 'http://127.0.0.1:9999/v1',
  model: 'fake-transcription',
  hasStoredApiKey: false,
  isEnabled: true,
  isLocal: true,
  createdAt: '2026-09-05T00:00:00.000Z',
  updatedAt: '2026-09-05T00:00:00.000Z',
};

const loadSpeechSettings = async ({ autoStopOnStart = false, configured = true, service = provider, realStore = false } = {}) => {
  mock.restore();
  failRecording = undefined;
  transcribeMock = mock(async () => ({ text: 'Fake transcription result' }));
  cancelRecorderMock = mock(() => undefined);
  saveDuration = mock(async (_seconds: number) => undefined);
  notifyError = mock(() => undefined);
  updateService = mock(async () => undefined);

  mock.module('react-i18next', () => ({
    useTranslation: () => ({
      t: (key: string, fallback?: string, values?: Record<string, string>) =>
        (fallback ?? key).replace(/{{(\w+)}}/g, (_, field) => values?.[field] ?? ''),
    }),
  }));
  mock.module('../../../../stores/useSpeechToTextStore', () => ({
    useSpeechToTextStore: realStore ? realSpeechStore : () => ({
      providers: configured ? [service] : [],
      selectedProviderId: configured ? service.id : null,
      language: 'en',
      maxDurationSeconds: 120,
      enhancementEnabled: false,
      isLoading: false,
      error: null,
      initialize: mock(async () => undefined),
      selectProvider: mock(async () => undefined),
      setLanguage: mock(async () => undefined),
      setMaxDurationSeconds: saveDuration,
      setEnhancementEnabled: mock(async () => undefined),
      createProvider: mock(async () => undefined),
      updateProvider: updateService,
      deleteProvider: mock(async () => undefined),
      transcribe: transcribeMock,
    }),
  }));
  mock.module('../../../../services/speech/microphoneRecorder', () => ({
    MicrophoneRecorder: class {
      async start(_maxDurationSeconds: number, onAutoStop?: () => void, onError?: (error: Error) => void) {
        failRecording = onError;
        if (autoStopOnStart) onAutoStop?.();
      }
      async stop() {
        return {
          blob: new Blob(['fake audio'], { type: 'audio/wav' }),
          mimeType: 'audio/wav',
          fileName: 'fake.wav',
        };
      }
      cancel() {
        cancelRecorderMock();
      }
    },
  }));
  mock.module('../../../../services/speech/andrologicAudio', () => ({
    prepareAudioForSpeechProvider: async (recorded: unknown) => recorded,
  }));
  mock.module('../../../ui/Icon', () => ({
    Icon: ({ name }: { name: string }) => <span data-icon={name} />,
  }));
  mock.module('../../../ui/Switch', () => ({
    Switch: ({
      checked,
      onCheckedChange,
      ...props
    }: React.InputHTMLAttributes<HTMLInputElement> & {
      onCheckedChange?: (checked: boolean) => void;
    }) => (
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onCheckedChange?.(event.target.checked)}
        {...props}
      />
    ),
  }));
  mock.module('../../../ui/ConfirmPromptModal', () => ({ ConfirmPromptModal: () => null }));
  mock.module('../../../ui/toastService', () => ({
    notify: { success: mock(() => undefined), error: notifyError },
  }));

  importCounter += 1;
  return import(`./SpeechSettings.tsx?speech-settings-test=${importCounter}`);
};

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

const button = (label: string) => Array.from(container.querySelectorAll('button'))
  .find(el => el.textContent === label);

const renderService = async (service = provider) => {
  const { SpeechSettings } = await loadSpeechSettings({ service });
  await act(async () => {
    root = createRoot(container);
    root.render(<SpeechSettings />);
  });
};

describe('SpeechSettings', () => {
  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = null;
  });

  afterEach(() => {
    act(() => root?.unmount());
    container.remove();
    mock.restore();
  });

  it('offers setup without microphone controls until a provider is configured', async () => {
    const { SpeechSettings } = await loadSpeechSettings({ configured: false });
    await act(async () => {
      root = createRoot(container);
      root.render(<SpeechSettings />);
    });
    expect(container.textContent).toContain('Add service');
    expect(container.textContent).not.toContain('Test microphone');
    expect(container.querySelector('input[type=number]')).toBeNull();
  });

  it('closes the saved speech editor and retries only the catalog read', async () => {
    const initial = realSpeechStore.getState();
    const created = { ...provider, baseUrl: 'https://speech.example.test/v1', isLocal: false };
    const commands: string[] = [];
    let reads = 0;
    installTauriRuntimeMock(async command => {
      commands.push(command);
      if (command === 'speech_create_provider_config') return created;
      if (command === 'speech_list_provider_configs') {
        if (++reads < 3) throw new Error('Catalog unavailable');
        return [{ ...created, name: 'Refreshed service' }];
      }
      throw new Error(command);
    });
    realSpeechStore.setState({ isInitialized: true, providerSelectionDisabled: true });
    const click = async (label: string) => {
      await act(async () => button(label)!.click());
    };
    try {
      const { SpeechSettings } = await loadSpeechSettings({ realStore: true });
      await act(async () => {
        root = createRoot(container);
        root.render(<SpeechSettings />);
      });
      await click('Add service');
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      for (const [selector, value] of [['form input', created.name], ['input[type=url]', created.baseUrl]]) {
        const field = container.querySelector<HTMLInputElement>(selector)!;
        await act(async () => {
          setValue.call(field, value);
          field.dispatchEvent(new Event('input', { bubbles: true }));
        });
      }
      await click('Save');
      expect(container.querySelector('form')).toBeNull();
      expect(realSpeechStore.getState().providers).toEqual([created]);
      expect(container.querySelector('[role=alert]')?.textContent).toContain('Catalog unavailable');
      await click('Reload');
      expect(realSpeechStore.getState().providers).toEqual([created]);
      await click('Reload');
      expect(container.querySelector('[role=alert]')).toBeNull();
      expect(container.textContent).toContain('Refreshed service');
      expect(commands).toEqual(['speech_create_provider_config', ...Array(3).fill('speech_list_provider_configs')]);
    } finally {
      act(() => root?.unmount());
      root = null;
      removeTauriRuntimeMock();
      realSpeechStore.setState(initial, true);
    }
  });

  it('identifies remote audio destinations even when they allow keyless access', async () => {
    await renderService({ ...provider, baseUrl: 'https://speech.example.test/v1' });
    const destination = container.querySelector('#speech-destination')?.textContent;
    expect(destination).toContain('speech.example.test');
    expect(destination).not.toContain('on this computer');
    expect(button('Test microphone')?.disabled).toBe(false);
  });

  it('blocks tests without a required key and protects the built-in service against deletion', async () => {
    await renderService({ ...provider, id: 'openai-speech', baseUrl: 'https://speech.example.test', isLocal: false });
    expect(button('Test microphone')?.disabled).toBe(true);
    await act(async () => button('Configure')!.click());
    expect(container.querySelector('input[type=password]')).not.toBeNull();
    expect(button('Test microphone')).toBeUndefined();
    expect(button('Delete')).toBeUndefined();
    await act(async () => button('Cancel')!.click());
    expect(updateService).not.toHaveBeenCalled();
    expect(button('Configure')).toBeDefined();
  });

  it('reports a rejected save once inside the editor and allows retrying', async () => {
    await renderService();
    updateService.mockRejectedValueOnce(new Error('Service unavailable'));
    await act(async () => button('Edit')!.click());
    await act(async () => button('Save')!.click());
    const alerts = container.querySelectorAll('form [role=alert]');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].textContent).toContain('Could not save the service.');
    expect(alerts[0].textContent).toContain('Service unavailable');
    expect(notifyError).not.toHaveBeenCalled();
    await act(async () => button('Save')!.click());
    expect(updateService).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role=alert]')).toBeNull();
  });

  it('reports whitespace-only required fields inside the editor', async () => {
    await renderService({ ...provider, name: '   ' });
    await act(async () => button('Edit')!.click());
    await act(async () => button('Save')!.click());
    expect(container.querySelector('form [role=alert]')?.textContent)
      .toBe('Name, address and model are required.');
    expect(notifyError).not.toHaveBeenCalled();
    expect(updateService).not.toHaveBeenCalled();
  });

  it('rejects a remote HTTP service even when it allows keyless access', async () => {
    await renderService({ ...provider, baseUrl: 'http://speech.example.test/v1' });
    await act(async () => button('Edit')!.click());
    await act(async () => button('Save')!.click());
    expect(container.querySelector('input[type=url]')?.getAttribute('aria-invalid')).toBe('true');
    expect(updateService).not.toHaveBeenCalled();
  });

  it('keeps a saved key unless removal is explicitly selected in the editor', async () => {
    await renderService({ ...provider, hasStoredApiKey: true });
    await act(async () => button('Edit')!.click());
    expect(container.querySelector<HTMLInputElement>('input[type=password]')?.value).toBe('');
    await act(async () => button('Save')!.click());
    expect(updateService).toHaveBeenCalledTimes(1);
    expect(updateService.mock.calls[0][1]).not.toHaveProperty('apiKey');
    await act(async () => button('Edit')!.click());
    await act(async () => container.querySelector<HTMLInputElement>('label input[type=checkbox]')!.click());
    await act(async () => button('Save')!.click());
    expect(updateService).toHaveBeenLastCalledWith(provider.id, expect.objectContaining({ apiKey: '' }));
  });

  it('releases the test controls after the recorder fails without sending audio', async () => {
    await renderService();
    expect(container.querySelector('#speech-destination')?.textContent).toContain('127.0.0.1:9999 on this computer');
    await act(async () => button('Test microphone')!.click());
    expect(container.querySelector('[role=timer]')).not.toBeNull();
    expect(button('Edit')?.disabled).toBe(true);
    await act(async () => failRecording!(new Error('Recording failed')));
    expect(container.querySelector('[role=alert]')).not.toBeNull();
    expect(button('Test microphone')?.disabled).toBe(false);
    expect(button('Edit')?.disabled).toBe(false);
    expect(transcribeMock).not.toHaveBeenCalled();
  });

  it('lets the user replace a duration incrementally before saving', async () => {
    const { SpeechSettings } = await loadSpeechSettings();
    await act(async () => {
      root = createRoot(container);
      root.render(<SpeechSettings />);
    });
    const input = container.querySelector<HTMLInputElement>('input[type=number]')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    input.focus();
    for (const value of ['', '6', '60']) {
      await act(async () => {
        setValue.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(input.value).toBe(value);
      expect(saveDuration).not.toHaveBeenCalled();
    }
    await act(async () => input.blur());
    expect(saveDuration).toHaveBeenCalledWith(60);
  });

  it('calls the fake provider only after the user stops the explicit test', async () => {
    const { SpeechSettings } = await loadSpeechSettings();
    await act(async () => {
      root = createRoot(container);
      root.render(<SpeechSettings />);
      await flush();
    });

    const start = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Test microphone',
    );
    await act(async () => {
      start?.click();
      await flush();
    });
    expect(transcribeMock).not.toHaveBeenCalled();

    const stop = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Stop and transcribe',
    );
    await act(async () => {
      stop?.click();
      await flush();
    });
    expect(transcribeMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      'Fake transcription result',
    );
  });

  it('cancels capture without calling the fake provider', async () => {
    const { SpeechSettings } = await loadSpeechSettings();
    await act(async () => {
      root = createRoot(container);
      root.render(<SpeechSettings />);
      await flush();
    });
    await act(async () => {
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Test microphone',
      )?.click();
      await flush();
    });
    await act(async () => {
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Cancel',
      )?.click();
      await flush();
    });

    expect(cancelRecorderMock).toHaveBeenCalledTimes(1);
    expect(transcribeMock).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Microphone test cancelled.');
  });

  it('keeps the automatic stop in transcription instead of returning to recording', async () => {
    const { SpeechSettings } = await loadSpeechSettings({ autoStopOnStart: true });
    await act(async () => {
      root = createRoot(container);
      root.render(<SpeechSettings />);
      await flush();
    });
    await act(async () => {
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Test microphone',
      )?.click();
      await flush();
    });

    expect(transcribeMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Fake transcription result');
    expect(container.textContent).not.toContain('Stop and transcribe');
  });
});
