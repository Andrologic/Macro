import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { isAppShutdownGateActive, resetAppShutdownGateForTests } from '../../services/appShutdownGate';
import type { RestartSafetySelectorInput } from '../../services/restartSafety';
import type { AppInstallResult } from '../../stores/useAppUpdateStore';

const closeDetailsMock = mock(() => undefined);
const installAndRestartMock = mock(async (_runs: string[]): Promise<AppInstallResult> => ({ outcome: 'started' }));
const resetMock = mock(async () => undefined);
const checkForUpdatesMock = mock(async (): Promise<'ready' | 'error'> => 'ready');
const flushMock = mock(async () => undefined);
const savePreferenceMock = mock(async () => undefined);
const notifyErrorMock = mock((_title: string, _options?: { description?: string }) => undefined);

const readCaptureMock = mock(async (_id: string): Promise<{ authoredSource: string }> => { throw Error('Run not found'); });
const activeRunsMock = mock(async (): Promise<string[]> => []);
let chatState: RestartSafetySelectorInput;
let french = false;
let updateState: Record<string, unknown>;

const useAppUpdateStoreMock = Object.assign(
  (selector: (state: Record<string, unknown>) => unknown) => selector(updateState),
  { getState: () => updateState },
);

mock.module('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallbackOrOptions?: string | Record<string, unknown>, options?: Record<string, unknown>) => {
      if (french && _key === 'updates.cleanupFailed') {
        return 'Impossible de supprimer le paquet de la mise à jour précédente.';
      }
      const fallback = typeof fallbackOrOptions === 'string'
        ? fallbackOrOptions
        : String(fallbackOrOptions?.defaultValue ?? _key);
      const values = typeof fallbackOrOptions === 'object' ? fallbackOrOptions : options;
      return fallback.replace('{{count}}', String(values?.count ?? ''));
    },
  }),
}));

mock.module('../../stores/useAppUpdateStore', () => ({
  useAppUpdateStore: useAppUpdateStoreMock,
}));

mock.module('../../stores/useAppStore', () => ({
  useAppStore: {
    getState: () => ({ projectGroups: [], selectedGroupId: null }),
  },
}));

mock.module('../../stores/useChatStore', () => ({
  useChatStore: { getState: () => chatState },
}));

mock.module('../../services/tauriIpc', () => ({
  appShutdownActiveRuns: activeRunsMock,
  readExecutionSnapshot030: readCaptureMock,
}));

mock.module('../../services/workflowRunAccess', () => ({
  workflowRunAccessSnapshot030: () => [{
    archiveRuns: new Map([['library-run', { runName: 'Prepare release', systemLabel: 'Release flow' }]]),
  }],
}));

const startPilotMock = mock(async () => { expect(isAppShutdownGateActive()).toBe(false); });
mock.module('../../composition/macroPilotDesktop', () => ({
  macroPilotRuntime: { isStarted: () => true, stop: async () => undefined, start: startPilotMock },
}));

mock.module('../../services/preferences', () => ({
  PREF_KEYS: { RELEASE_NOTES_PENDING_UPDATE: 'releaseNotesPendingUpdate' },
  savePreference: savePreferenceMock,
  flushDebouncedPreferenceSaves: flushMock,
}));

mock.module('../chat/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));

mock.module('../ui/toastService', () => ({
  notify: { error: notifyErrorMock },
}));

const { default: UpdateModal } = await import('./UpdateModal');

describe('UpdateModal', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    chatState = { conversations: [], conversationRuntimeById: {} };
    readCaptureMock.mockClear();
    activeRunsMock.mockReset();
    activeRunsMock.mockImplementation(async () => []);
    resetAppShutdownGateForTests();
    french = false;
    updateState = {
      phase: 'ready',
      availableUpdate: {
        currentVersion: '0.1.0',
        version: '0.1.1',
        date: '2026-08-19T10:00:00Z',
        notes: '## Changes',
      },
      error: null,
      errorOperation: null,
      detailsOpen: true,
      closeDetails: closeDetailsMock,
      installAndRestart: installAndRestartMock,
      reset: resetMock,
      checkForUpdates: checkForUpdatesMock,
    };
    closeDetailsMock.mockClear();
    installAndRestartMock.mockClear();
    installAndRestartMock.mockImplementation(async () => ({ outcome: 'started' }));
    resetMock.mockClear();
    checkForUpdatesMock.mockClear();
    startPilotMock.mockClear();
    flushMock.mockClear();
    flushMock.mockImplementation(async () => undefined);
    savePreferenceMock.mockClear();
    notifyErrorMock.mockClear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    resetAppShutdownGateForTests();
    document.querySelectorAll('[data-macro-dialog-root]').forEach((element) => element.remove());
    container.remove();
  });

  const renderModal = async () => {
    await act(async () => root.render(<UpdateModal />));
  };

  const buttonByText = (text: string): HTMLButtonElement | undefined =>
    Array.from(document.querySelectorAll('button')).find((button) => button.textContent === text);

  it('prepares the application and installs when no work is active', async () => {
    await renderModal();

    await act(async () => buttonByText('Install now')?.click());

    expect(flushMock).toHaveBeenCalledTimes(1);
    expect(activeRunsMock).toHaveBeenCalledTimes(2);
    expect(installAndRestartMock).toHaveBeenCalledWith([]);
    expect(savePreferenceMock).toHaveBeenCalledWith('releaseNotesPendingUpdate', {
      version: '0.1.1',
      content: '## Changes',
    });
    expect(installAndRestartMock).toHaveBeenCalledTimes(1);
    expect(startPilotMock).not.toHaveBeenCalled();
  });

  it('blocks new work and rechecks even an initially idle process after flushing', async () => {
    flushMock.mockImplementationOnce(async () => {
      expect(isAppShutdownGateActive()).toBe(true);
      activeRunsMock.mockResolvedValueOnce(['late-run']);
    });
    await renderModal();

    await act(async () => buttonByText('Install now')?.click());

    expect(flushMock).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('late-run');
    expect(installAndRestartMock).not.toHaveBeenCalled();
    expect(isAppShutdownGateActive()).toBe(false);
    expect(startPilotMock).toHaveBeenCalledTimes(1);
  });

  it('warns about active agents and keeps waiting as the safe action', async () => {
    chatState = {
      conversations: [{ id: 'conversation-1', title: 'Release agent' }],
      conversationRuntimeById: { 'conversation-1': { phase: 'streaming', sessionId: 'session' } },
    };
    await renderModal();

    await act(async () => buttonByText('Install now')?.click());

    expect(document.body.textContent).toContain('Macro v0.1.1');
    expect(document.body.textContent).toContain('Restarting may interrupt 1');
    expect(document.body.textContent).toContain('The current reply may be incomplete.');
    expect(document.activeElement).toBe(buttonByText('Later')!);
    expect(document.body.textContent).toContain('Release agent');
    expect(installAndRestartMock).not.toHaveBeenCalled();

    await act(async () => buttonByText('Later')?.click());
    expect(closeDetailsMock).toHaveBeenCalledTimes(1);
  });

  it('lists native runs without Chat and lets the user wait without shutting down', async () => {
    activeRunsMock.mockResolvedValue(['native-run']);
    await renderModal();
    await act(async () => buttonByText('Install now')?.click());
    expect(document.body.textContent).toContain('native-run');
    expect(document.body.textContent).toContain('You may not be able to resume this run.');
    await act(async () => buttonByText('Later')?.click());
    expect(closeDetailsMock).toHaveBeenCalledTimes(1);
    expect(isAppShutdownGateActive()).toBe(false);
    expect(flushMock).not.toHaveBeenCalled();
    expect(savePreferenceMock).not.toHaveBeenCalled();
    expect(installAndRestartMock).not.toHaveBeenCalled();
  });

  it('explains each risk and resolves local names without changing the approved identities', async () => {
    chatState = {
      conversations: [{ id: 'one', title: 'Review' }, { id: 'two', title: 'Plan' }],
      conversationRuntimeById: { one: { phase: 'persisting', sessionId: 'session' } },
      conversationCompactionStatusById: { two: { phase: 'compacting' } },
    };
    activeRunsMock.mockResolvedValue(['library-run', 'project-run']);
    readCaptureMock.mockResolvedValueOnce({ authoredSource: '{"title":"Build installer"}' });
    await renderModal();
    await act(async () => buttonByText('Install now')?.click());
    expect(document.querySelector('[role="status"]')?.textContent).toContain('4 activities');
    const rows = Array.from(document.querySelectorAll('article li'), el => el.textContent);
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatch(/Review.*latest messages may not be saved/);
    expect(rows[1]).toMatch(/Plan.*summary may be interrupted/);
    expect(rows[2]).toMatch(/Prepare release.*may not be able to resume/);
    expect(rows[3]).toMatch(/Build installer.*may not be able to resume/);
    expect(readCaptureMock.mock.calls).toEqual([['project-run']]);
    await act(async () => buttonByText('Stop work and install')?.click());
    expect(installAndRestartMock.mock.calls).toEqual([[['library-run', 'project-run']]]);
  });

  it('distinguishes identical titles and keeps a missing title visible without blocking Later', async () => {
    let finish!: (value: { authoredSource: string }) => void;
    activeRunsMock.mockResolvedValue(['library-run', 'second', 'pending']);
    readCaptureMock.mockResolvedValueOnce({ authoredSource: '{"title":"Prepare release"}' })
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await renderModal();
    await act(async () => buttonByText('Install now')?.click());
    expect(Array.from(document.querySelectorAll<HTMLElement>('li code'), el => el.title)).toEqual(['library-run', 'second', 'pending']);
    await act(async () => buttonByText('Later')?.click());
    await act(async () => finish({ authoredSource: '{"title":"Late result"}' }));
    expect(document.body.textContent).not.toContain('Late result');
    expect(installAndRestartMock).not.toHaveBeenCalled();
  });

  it('keeps focus on the status when opened during installation and restores the opener', async () => {
    const opener = document.createElement('button');
    container.before(opener);
    try {
      opener.focus();
      updateState.phase = 'installing';
      await renderModal();
      expect(document.activeElement?.getAttribute('role')).toBe('status');

      updateState.detailsOpen = false;
      await renderModal();
      expect(document.activeElement).toBe(opener);
    } finally {
      opener.remove();
    }
  });

  it('replaces the warning with installation status, then offers recovery if unconfirmed', async () => {
    activeRunsMock.mockResolvedValue(['running']);
    await renderModal();
    await act(async () => buttonByText('Install now')?.click());
    updateState.phase = 'installing';
    await renderModal();
    const status = document.querySelector('[role="status"]');
    expect(document.activeElement).toBe(status);
    expect(status?.textContent).toContain('Installing update');
    expect(status?.textContent).toContain('Macro will reopen');
    expect(document.querySelector('article button')).toBeNull();
    expect(document.querySelector('article li')).toBeNull();
    Object.assign(updateState, { phase: 'error', errorOperation: 'install',
      availableUpdate: { version: '0.1.1', notes: '', activationPhase: 'unconfirmed' } });
    await renderModal();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Macro could not confirm the installation.');
    expect(buttonByText('Download again')?.disabled).toBe(false);
    expect(buttonByText('Stop work and install')).toBeUndefined();
  });

  it('prepares only approved runs still present after the flush, before installation', async () => {
    activeRunsMock.mockResolvedValueOnce(['finished', 'running']).mockResolvedValueOnce(['running']);
    installAndRestartMock.mockImplementationOnce(async () => {
      expect(isAppShutdownGateActive()).toBe(true);
      expect(flushMock).toHaveBeenCalledTimes(1);
      return { outcome: 'started' };
    });
    await renderModal();
    await act(async () => buttonByText('Install now')?.click());
    await act(async () => buttonByText('Stop work and install')?.click());
    expect(installAndRestartMock.mock.calls).toEqual([[['running']]]);
    expect(installAndRestartMock).toHaveBeenCalledTimes(1);
    expect(startPilotMock).not.toHaveBeenCalled();
  });

  it('requires fresh consent when a different native run appears during preparation', async () => {
    activeRunsMock.mockResolvedValueOnce(['first']).mockResolvedValueOnce(['replacement']);
    await renderModal();
    await act(async () => buttonByText('Install now')?.click());
    const confirm = buttonByText('Stop work and install')!;
    confirm.focus();
    await act(async () => confirm.click());
    expect(document.body.textContent).toContain('replacement');
    expect(document.activeElement).toBe(buttonByText('Later')!);
    expect(document.body.textContent).not.toContain('first');
    expect(isAppShutdownGateActive()).toBe(false);
    expect(startPilotMock).toHaveBeenCalledTimes(1);
    await act(async () => buttonByText('Later')?.click());
    expect(installAndRestartMock).not.toHaveBeenCalled();
  });

  for (const activity of ['a new turn', 'a summary']) {
    it(`requires fresh consent for ${activity} in the same conversation`, async () => {
      const reply = { phase: 'streaming', sessionId: 'session', turnId: 'turn-a' } as const;
      chatState = {
        conversations: [{ id: 'chat', title: 'Release agent' }],
        conversationRuntimeById: { chat: reply },
      };
      await renderModal();
      await act(async () => buttonByText('Install now')!.click());
      expect(document.body.textContent).toContain('The current reply may be incomplete.');

      const confirm = buttonByText('Stop work and install')!;
      confirm.focus();
      chatState = activity === 'a new turn'
        ? { ...chatState, conversationRuntimeById: { chat: { ...reply, turnId: 'turn-b' } } }
        : {
          ...chatState,
          conversationRuntimeById: {},
          conversationCompactionStatusById: { chat: { phase: 'compacting' } },
        };
      await act(async () => confirm.click());

      expect(installAndRestartMock).not.toHaveBeenCalled();
      expect(isAppShutdownGateActive()).toBe(false);
      expect(document.activeElement).toBe(buttonByText('Later')!);
      expect(document.body.textContent).toContain('Release agent');
      if (activity === 'a summary') {
        expect(document.body.textContent).toContain('The conversation summary may be interrupted.');
        expect(document.body.textContent).not.toContain('The current reply may be incomplete.');
      } else {
        expect(document.body.textContent).toContain('The current reply may be incomplete.');
      }

      await act(async () => buttonByText('Stop work and install')!.click());
      expect(installAndRestartMock).toHaveBeenCalledTimes(1);
    });
  }

  it('honors Later while the final native read is pending', async () => {
    let finish!: (runs: string[]) => void;
    activeRunsMock.mockResolvedValueOnce(['run']).mockImplementationOnce(
      () => new Promise(resolve => { finish = resolve; }),
    );
    await renderModal();
    await act(async () => buttonByText('Install now')?.click());
    await act(async () => buttonByText('Stop work and install')?.click());
    await act(async () => buttonByText('Later')?.click());
    await act(async () => finish(['run']));
    expect(isAppShutdownGateActive()).toBe(false);
    expect(installAndRestartMock).not.toHaveBeenCalled();
    expect(notifyErrorMock).not.toHaveBeenCalled();
  });

  it('ignores a late result for a replaced update and allows a new attempt', async () => {
    let finish!: (runs: string[]) => void;
    activeRunsMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await renderModal();
    await act(async () => buttonByText('Install now')?.click());
    updateState.availableUpdate = { version: '0.1.2', notes: '' };
    await renderModal();
    await act(async () => finish([]));
    expect(installAndRestartMock).not.toHaveBeenCalled();
    await act(async () => buttonByText('Install now')?.click());
    expect(installAndRestartMock).toHaveBeenCalledTimes(1);
  });

  it('does not retire work for a package replaced while saving the release notes', async () => {
    savePreferenceMock.mockImplementationOnce(async () => {
      updateState.availableUpdate = { version: '0.1.2', notes: '' };
    });
    await renderModal();
    await act(async () => buttonByText('Install now')?.click());
    expect(installAndRestartMock).not.toHaveBeenCalled();
    expect(isAppShutdownGateActive()).toBe(false);
    expect(startPilotMock).toHaveBeenCalledTimes(1);
  });

  for (const stage of ['initial', 'final', 'prepare', 'flush'] as const) {
    it(`blocks installation and restores admission on a reversible ${stage} failure`, async () => {
      if (stage === 'initial') activeRunsMock.mockRejectedValueOnce(Error('read failed'));
      if (stage === 'final') activeRunsMock.mockResolvedValueOnce([]).mockRejectedValueOnce(Error('read failed'));
      if (stage === 'prepare') installAndRestartMock.mockResolvedValueOnce({ outcome: 'prepareFailed', shutdownStarted: false });
      if (stage === 'flush') flushMock.mockRejectedValueOnce(Error('flush failed'));
      await renderModal();
      await act(async () => buttonByText('Install now')?.click());
      expect(isAppShutdownGateActive()).toBe(false);
      expect(startPilotMock).toHaveBeenCalledTimes(stage === 'initial' ? 0 : 1);
      expect(installAndRestartMock).toHaveBeenCalledTimes(stage === 'prepare' ? 1 : 0);
      expect(savePreferenceMock).toHaveBeenCalledTimes(stage === 'prepare' ? 1 : 0);
      expect(notifyErrorMock.mock.calls).toEqual([['Macro could not prepare the restart']]);
    });
  }

  it('discards a failed staged package before downloading it again', async () => {
    updateState.phase = 'error';
    updateState.error = 'The update could not be installed';
    updateState.errorOperation = 'install';
    await renderModal();

    await act(async () => buttonByText('Download again')?.click());

    expect(resetMock).toHaveBeenCalledTimes(1);
    expect(checkForUpdatesMock).toHaveBeenCalledWith({ explicit: true });
    expect(installAndRestartMock).toHaveBeenCalledTimes(0);
  });
  it('identifies a failed check before a replacement download starts', async () => {
    updateState.phase = 'error';
    updateState.errorOperation = 'install';
    checkForUpdatesMock.mockImplementationOnce(async () => {
      updateState.errorOperation = 'check';
      return 'error' as const;
    });
    await renderModal();
    await act(async () => buttonByText('Download again')?.click());
    expect(notifyErrorMock).toHaveBeenCalledWith('Unable to check for updates');
  });

  it('offers another cleanup attempt before checking for updates after a failed discard', async () => {
    Object.assign(updateState, { phase: 'error', errorOperation: 'install' });
    resetMock.mockImplementationOnce(async () => {
      Object.assign(updateState, { errorOperation: 'cleanup', error: null });
      throw new Error('cache busy');
    });
    await renderModal();
    await act(async () => buttonByText('Download again')?.click());
    await renderModal();
    const alertText = () => document.querySelector('[role="alert"]')?.textContent;
    expect(alertText()).toContain('The previous update package could not be removed.');
    french = true;
    await renderModal();
    expect(alertText()).toContain('Impossible de supprimer le paquet de la mise à jour précédente.');
    expect(alertText()).not.toContain('The previous update package could not be removed.');
    expect(resetMock).toHaveBeenCalledTimes(1);
    expect(checkForUpdatesMock).not.toHaveBeenCalled();
    await act(async () => buttonByText('Retry')?.click());
    expect(resetMock).toHaveBeenCalledTimes(2);
    expect(checkForUpdatesMock).toHaveBeenCalledWith({ explicit: true });
  });

  it('keeps admission closed when retirement is incomplete', async () => {
    installAndRestartMock.mockResolvedValueOnce({ outcome: 'prepareFailed', shutdownStarted: true });
    await renderModal();
    await act(async () => buttonByText('Install now')?.click());
    expect(isAppShutdownGateActive()).toBe(true);
    expect(startPilotMock).not.toHaveBeenCalled();
    expect(notifyErrorMock.mock.calls).toEqual([['shutdown.retirementPending']]);
  });

  it('restores admission and Pilot on native downgrade refusal', async () => {
    installAndRestartMock.mockResolvedValueOnce({ outcome: 'cancelled' });
    await renderModal();
    await act(async () => buttonByText('Install now')?.click());
    expect(isAppShutdownGateActive()).toBe(false);
    expect(startPilotMock).toHaveBeenCalledTimes(1);
    expect(notifyErrorMock).not.toHaveBeenCalled();
  });

  for (const failure of ['reported failure', 'throw'] as const) {
    it(`keeps Pilot stopped and reports an install failure once after ${failure}`, async () => {
      installAndRestartMock.mockImplementationOnce(async () => {
        Object.assign(updateState, { phase: 'error', error: 'The update could not be installed' });
        if (failure === 'throw') throw Error('Install failed');
        return { outcome: 'installFailed', shutdownStarted: true };
      });
      await renderModal();
      await act(async () => buttonByText('Install now')?.click());
      expect(installAndRestartMock).toHaveBeenCalledTimes(1);
      expect(startPilotMock).not.toHaveBeenCalled();
      expect(isAppShutdownGateActive()).toBe(true);
      expect(notifyErrorMock.mock.calls).toEqual([
        ['The update could not be installed', { description: 'shutdown.retirementPending' }],
      ]);
    });
  }

  it('installs once without a preparation error when two modals share the update', async () => {
    let finishFlush!: () => void;
    flushMock.mockImplementationOnce(() => new Promise<undefined>(resolve => {
      finishFlush = () => resolve(undefined);
    }));
    const otherContainer = document.createElement('div');
    document.body.append(otherContainer);
    const otherRoot = createRoot(otherContainer);
    try {
      await renderModal();
      await act(async () => otherRoot.render(<UpdateModal />));
      const buttons = Array.from(document.querySelectorAll('button'))
        .filter(button => button.textContent === 'Install now');
      expect(buttons).toHaveLength(2);

      await act(async () => buttons[0].click());
      expect(isAppShutdownGateActive()).toBe(true);
      await act(async () => buttons[1].click());
      expect(installAndRestartMock).not.toHaveBeenCalled();
      await act(async () => finishFlush());

      expect(flushMock).toHaveBeenCalledTimes(1);
      expect(installAndRestartMock).toHaveBeenCalledTimes(1);
      expect(notifyErrorMock).not.toHaveBeenCalled();
    } finally {
      await act(async () => otherRoot.unmount());
      otherContainer.remove();
    }
  });
});
