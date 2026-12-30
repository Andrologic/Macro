import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act } from 'react';
import { StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { create } from 'zustand';

const initializeMock = mock(async () => undefined);
const checkForUpdatesMock = mock(async () => 'upToDate' as const);
const openDetailsMock = mock(() => undefined);
const reset = async (beforeReset?: () => Promise<'stable' | 'preview' | void>) => {
  const channel = await beforeReset?.();
  if (channel) useAppUpdateStoreMock.setState({ channel });
};
const resetMock = mock(reset);
const loadUpdateChannelMock = mock(async (): Promise<'stable' | 'preview'> => 'preview');
const saveUpdateChannelMock = mock(async (_channel?: 'stable' | 'preview'): Promise<void> => undefined);
const notifyErrorMock = mock(() => undefined);
const notifyActionRequiredMock = mock(() => undefined);

let french = false;
const useAppUpdateStoreMock = create<Record<string, unknown>>(() => ({}));

mock.module('react-i18next', () => ({
  useTranslation: () => ({
    t: (
      key: string,
      fallbackOrOptions?: string | Record<string, unknown>,
      maybeOptions?: Record<string, unknown>,
    ) => {
      if (french && key === 'updates.cleanupFailed') {
        return 'Impossible de supprimer le paquet de la mise à jour précédente.';
      }
      const fallback = typeof fallbackOrOptions === 'string'
        ? fallbackOrOptions
        : String(fallbackOrOptions?.defaultValue ?? key);
      const values = typeof fallbackOrOptions === 'object' ? fallbackOrOptions : maybeOptions;
      return Object.entries(values ?? {}).reduce(
        (text, [name, value]) => text.replace(`{{${name}}}`, String(value)),
        fallback,
      );
    },
  }),
}));

mock.module('../../../services/appUpdater', () => ({
  isAutomaticUpdaterEnabled: () => false,
}));

mock.module('../../../services/updateChannels', () => ({
  loadUpdateChannel: loadUpdateChannelMock,
  saveUpdateChannel: saveUpdateChannelMock,
}));

mock.module('../../../stores/useAppUpdateStore', () => ({
  useAppUpdateStore: useAppUpdateStoreMock,
}));

mock.module('../../ui/Icon', () => ({
  Icon: ({ name }: { name: string }) => <span data-icon={name} />,
}));

mock.module('../../ui/ConfirmPromptModal', () => ({
  ConfirmPromptModal: ({
    isOpen,
    title,
    confirmLabel,
    onConfirm,
  }: {
    isOpen: boolean;
    title: string;
    confirmLabel: string;
    onConfirm: () => void;
  }) => isOpen ? (
    <div role="dialog">
      <p>{title}</p>
      <button type="button" onClick={onConfirm}>{confirmLabel}</button>
    </div>
  ) : null,
}));

mock.module('../../ui/toastService', () => ({
  notify: { error: notifyErrorMock, actionRequired: notifyActionRequiredMock },
}));

const { UpdateChannelSettings } = await import('./UpdateChannelSettings');

describe('UpdateChannelSettings', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    french = false;
    useAppUpdateStoreMock.setState({
      channel: null,
      phase: 'ready',
      currentVersion: '0.1.1',
      availableUpdate: { version: '0.1.2-nightly.20260828.6' },
      downloadedBytes: 0,
      totalBytes: 0,
      checkInProgress: false,
      error: null,
      initialize: initializeMock,
      checkForUpdates: checkForUpdatesMock,
      openDetails: openDetailsMock,
      reset: resetMock,
    }, true);
    initializeMock.mockClear();
    checkForUpdatesMock.mockClear();
    openDetailsMock.mockClear();
    resetMock.mockClear();
    loadUpdateChannelMock.mockClear();
    loadUpdateChannelMock.mockImplementation(async () => 'preview');
    saveUpdateChannelMock.mockClear();
    notifyErrorMock.mockClear();
    notifyActionRequiredMock.mockClear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const renderSettings = async (strictMode = false) => {
    await act(async () => {
      root.render(strictMode ? <StrictMode><UpdateChannelSettings /></StrictMode> : <UpdateChannelSettings />);
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  const buttonByText = (text: string): HTMLButtonElement | undefined =>
    Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === text,
    );

  it('presents update channels as a compact segmented control', async () => {
    await renderSettings();

    const legend = container.querySelector('legend');
    const choices = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    expect(legend?.className).toContain('text-sm');
    expect(legend?.className).toContain('text-foreground');
    expect(choices).toHaveLength(2);
    expect(choices[0]?.textContent).toContain('Stable');
    expect(choices[1]?.textContent).toContain('Preview');
    expect(choices[1]?.getAttribute('aria-checked')).toBe('true');
    expect(choices[1]?.getAttribute('aria-label')).toContain('nightly and release candidate builds');
    expect(choices[0]?.getAttribute('aria-label')).toContain('production releases only');
    expect(container.querySelector('[data-icon="shield"]')).toBeNull();
    expect(container.querySelector('[data-icon="sparkles"]')).toBeNull();
    expect(container.querySelector('select')).toBeNull();
  });

  it('shows the saved channel before updater initialization finishes', async () => {
    let finish!: () => void;
    useAppUpdateStoreMock.setState({ initialize: () => new Promise<void>((resolve) => { finish = resolve; }) });
    await renderSettings();
    expect(buttonByText('Preview')?.getAttribute('aria-checked')).toBe('true');

    await act(async () => buttonByText('Stable')?.click());
    await act(async () => buttonByText('Switch to Stable')?.click());
    await act(async () => finish());
    expect(saveUpdateChannelMock).toHaveBeenCalledWith('stable');
    expect(buttonByText('Stable')?.getAttribute('aria-checked')).toBe('true');
  });

  it('keeps a new choice when the initial channel read finishes after updater initialization', async () => {
    let finish!: (channel: 'stable' | 'preview') => void;
    loadUpdateChannelMock.mockImplementationOnce(() => new Promise<'stable' | 'preview'>((resolve) => {
      finish = resolve;
    }));
    await renderSettings();
    await act(async () => buttonByText('Preview')?.click());
    expect(saveUpdateChannelMock).toHaveBeenCalledWith('preview');

    await act(async () => finish('stable'));
    expect(buttonByText('Preview')?.getAttribute('aria-checked')).toBe('true');
  });

  for (const succeeds of [true, false]) {
    it(`tracks the confirmed channel after reopening while a save ${succeeds ? 'succeeds' : 'fails'}`, async () => {
      loadUpdateChannelMock.mockImplementation(async () => 'stable');
      let finish!: () => void;
      saveUpdateChannelMock.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => { finish = resolve; });
        if (!succeeds) throw new Error('preference write denied');
      });
      await renderSettings();
      await act(async () => buttonByText('Preview')!.click());
      expect(saveUpdateChannelMock).toHaveBeenCalledWith('preview');

      await act(async () => root.unmount());
      root = createRoot(container);
      await renderSettings();
      expect(buttonByText('Stable')?.getAttribute('aria-checked')).toBe('true');

      await act(async () => finish());
      expect(buttonByText('Stable')?.getAttribute('aria-checked')).toBe(String(!succeeds));
      expect(buttonByText('Preview')?.getAttribute('aria-checked')).toBe(String(succeeds));
    });
  }

  it('keeps only the ready update and its actions below the channel control', async () => {
    await renderSettings();

    expect(container.textContent).not.toContain('Current version');
    expect(container.textContent).not.toContain('Macro v0.1.1');
    expect(container.textContent).toContain('Macro v0.1.2-nightly.20260828.6 is ready');
    expect(container.querySelector('[data-icon="check-circle"]')).toBeNull();
    expect(buttonByText('Install now')).toBeDefined();
    expect(buttonByText('Check for updates')?.disabled).toBe(true);

    await act(async () => buttonByText('Install now')?.click());
    expect(openDetailsMock).toHaveBeenCalledTimes(1);
  });

  it('confirms a switch from Preview to Stable before saving it', async () => {
    await renderSettings();

    const stableChoice = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
      .find((button) => button.textContent?.includes('Stable'));
    await act(async () => stableChoice?.click());

    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(saveUpdateChannelMock).not.toHaveBeenCalled();

    await act(async () => {
      buttonByText('Switch to Stable')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(saveUpdateChannelMock).toHaveBeenCalledWith('stable');
    expect(resetMock).toHaveBeenCalledTimes(1);
    expect(buttonByText('Stable')?.getAttribute('aria-checked')).toBe('true');

    await act(async () => useAppUpdateStoreMock.setState({ channel: 'preview' }));
    expect(buttonByText('Preview')?.getAttribute('aria-checked')).toBe('true');
  });

  it('supports arrow-key navigation between channel choices', async () => {
    loadUpdateChannelMock.mockImplementationOnce(async () => 'stable');
    await renderSettings();

    const stableChoice = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
      .find((button) => button.textContent?.includes('Stable'));
    await act(async () => {
      stableChoice?.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'ArrowRight',
        bubbles: true,
      }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(saveUpdateChannelMock).toHaveBeenCalledWith('preview');
    expect(resetMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the saved channel visible and retries the updater refresh when reset fails', async () => {
    loadUpdateChannelMock.mockImplementation(async () => 'stable');
    resetMock.mockImplementationOnce(async (beforeReset): Promise<void> => {
      await reset(beforeReset);
      throw new Error('cache reset denied');
    });
    await renderSettings(true);

    const previewChoice = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
      .find((button) => button.textContent?.includes('Preview'));
    await act(async () => {
      previewChoice?.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const choices = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    expect(choices[0]?.getAttribute('aria-checked')).toBe('false');
    expect(choices[1]?.getAttribute('aria-checked')).toBe('true');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Update channel saved, but update information could not be refreshed.',
    );
    expect(buttonByText('Retry')).toBeDefined();
    expect(notifyActionRequiredMock).not.toHaveBeenCalled();

    await act(async () => {
      buttonByText('Retry')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(resetMock).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(choices[1]?.getAttribute('aria-checked')).toBe('true');
  });

  it('offers another cleanup attempt before checking for updates after a failed discard', async () => {
    useAppUpdateStoreMock.setState({ phase: 'error', errorOperation: 'install' });
    resetMock.mockImplementationOnce(async () => {
      useAppUpdateStoreMock.setState({ availableUpdate: null, errorOperation: 'cleanup', error: null });
      throw new Error('cache busy');
    });
    await renderSettings();
    await act(async () => buttonByText('Download again')?.click());
    await renderSettings();
    const alertText = () => container.querySelector('[role="alert"]')?.textContent;
    expect(alertText()).toContain('The previous update package could not be removed.');
    french = true;
    await renderSettings();
    expect(alertText()).toContain('Impossible de supprimer le paquet de la mise à jour précédente.');
    expect(alertText()).not.toContain('The previous update package could not be removed.');
    expect(resetMock).toHaveBeenCalledTimes(1);
    expect(checkForUpdatesMock).not.toHaveBeenCalled();
    await act(async () => buttonByText('Retry')?.click());
    expect(resetMock).toHaveBeenCalledTimes(2);
    expect(checkForUpdatesMock).toHaveBeenCalledWith({ explicit: true });
  });

  it('restores the previous channel when saving the preference fails', async () => {
    loadUpdateChannelMock.mockImplementationOnce(async () => 'stable');
    saveUpdateChannelMock.mockImplementationOnce(async () => {
      throw new Error('preference write denied');
    });
    await renderSettings();

    const previewChoice = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
      .find((button) => button.textContent?.includes('Preview'));
    await act(async () => {
      previewChoice?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const choices = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    expect(choices[0]?.getAttribute('aria-checked')).toBe('true');
    expect(choices[1]?.getAttribute('aria-checked')).toBe('false');
    expect(resetMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('preference write denied');
    expect(notifyErrorMock).not.toHaveBeenCalled();
  });

  it('distinguishes an active installer from an unconfirmed installation', async () => {
    useAppUpdateStoreMock.setState({ phase: 'installing', availableUpdate: { version: '2.0.0', activationPhase: 'activating' } });
    await renderSettings();
    const notice = container.querySelector('[role="status"]');
    expect(notice?.textContent).toContain('Installing update');
    expect(notice?.textContent).toContain('v2.0.0');
    expect(notice?.textContent).toContain('Macro will reopen');
    expect(buttonByText('Check for updates')).toBeUndefined();
    expect(container.textContent).not.toContain('Install now');
    await act(async () => useAppUpdateStoreMock.setState({
      phase: 'error', errorOperation: 'install', error: 'Installation failed',
      availableUpdate: { version: '2.0.0', activationPhase: 'unconfirmed' },
    }));
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Macro could not confirm the installation.');
    expect(alert?.textContent).toContain('v2.0.0');
    expect(buttonByText('Check for updates')).toBeUndefined();
    expect(container.textContent).toContain('Download again');
    expect(container.textContent).not.toContain('Install now');
  });

  it('only displays a percentage when the download size is known', async () => {
    useAppUpdateStoreMock.setState({ phase: 'downloading', downloadedBytes: 25, totalBytes: null });
    await renderSettings();
    expect(container.textContent).toContain('Downloading update');
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    await act(async () => useAppUpdateStoreMock.setState({ totalBytes: 100 }));
    const progress = container.querySelector('[role="progressbar"]');
    expect(progress?.getAttribute('aria-valuenow')).toBe('25');
    expect(progress?.getAttribute('aria-label')).toBe('Downloading update');
  });

  it('shows a failed manual check next to the button without a notification', async () => {
    useAppUpdateStoreMock.setState({ phase: 'idle', availableUpdate: null });
    await renderSettings();
    await act(async () => buttonByText('Search')!.click());
    expect(checkForUpdatesMock).toHaveBeenCalledWith({ explicit: true });
    await act(async () => {
      useAppUpdateStoreMock.setState({ phase: 'error', errorOperation: 'check', error: 'Connection timed out' });
    });
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Unable to check for updates');
    expect(alert?.textContent).toContain('Connection timed out');
    expect(notifyErrorMock).not.toHaveBeenCalled();
  });
});
