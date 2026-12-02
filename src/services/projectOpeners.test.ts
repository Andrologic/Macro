import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';

const loadPreferenceMock = mock(async (_key: string): Promise<string | null> => null);
const savePreferenceMock = mock(async () => undefined);
const openExternalTargetMock = mock(async () => undefined);
const listExternalAppsMock = mock(async () => ({
  editor: [
    { id: 'none', label: 'Do nothing', action: 'editor', kind: 'none' },
    { id: 'vscode', label: 'Visual Studio Code', action: 'editor', kind: 'detected' },
    { id: 'cursor', label: 'Cursor', action: 'editor', kind: 'detected' },
  ],
  terminal: [
    { id: 'none', label: 'Do nothing', action: 'terminal', kind: 'none' },
    { id: 'terminal', label: 'Terminal', action: 'terminal', kind: 'builtin' },
    { id: 'wezterm', label: 'WezTerm', action: 'terminal', kind: 'detected' },
  ],
  files: [
    { id: 'none', label: 'Do nothing', action: 'files', kind: 'none' },
    { id: 'finder', label: 'Finder', action: 'files', kind: 'builtin' },
  ],
}));

const actualTauriIpc = await import('./tauriIpc');
let importCounter = 0;

const loadProjectOpeners = async () => {
  const actualPreferences = await import(
    `./preferences.ts?project-openers-preferences-test=${importCounter + 1}`
  );

  mock.module('./preferences', () => ({
    ...actualPreferences,
    loadPreference: loadPreferenceMock,
    savePreference: savePreferenceMock,
  }));

  mock.module('./tauriIpc', () => ({
    ...actualTauriIpc,
    isTauriAvailable: () => true,
    listExternalApps: listExternalAppsMock,
    openExternalTarget: openExternalTargetMock,
  }));

  importCounter += 1;
  return import(`./projectOpeners.ts?test=${importCounter}`);
};

describe('projectOpeners', () => {
  beforeEach(() => {
    loadPreferenceMock.mockReset();
    savePreferenceMock.mockReset();
    openExternalTargetMock.mockReset();
    listExternalAppsMock.mockReset();
    listExternalAppsMock.mockImplementation(async () => ({
      editor: [
        { id: 'none', label: 'Do nothing', action: 'editor', kind: 'none' },
        { id: 'vscode', label: 'Visual Studio Code', action: 'editor', kind: 'detected' },
        { id: 'cursor', label: 'Cursor', action: 'editor', kind: 'detected' },
      ],
      terminal: [
        { id: 'none', label: 'Do nothing', action: 'terminal', kind: 'none' },
        { id: 'terminal', label: 'Terminal', action: 'terminal', kind: 'builtin' },
        { id: 'wezterm', label: 'WezTerm', action: 'terminal', kind: 'detected' },
      ],
      files: [
        { id: 'none', label: 'Do nothing', action: 'files', kind: 'none' },
        { id: 'finder', label: 'Finder', action: 'files', kind: 'builtin' },
      ],
    }));
  });

  afterEach(() => {
    mock.restore();
  });

  it('migrates a legacy command preference to a detected app id', async () => {
    loadPreferenceMock.mockImplementation(async (key: string) => {
      if (key === 'projectOpenEditorCommand') {
        return 'code -n';
      }
      return null;
    });

    const { loadProjectOpenSettings } = await loadProjectOpeners();
    const result = await loadProjectOpenSettings();

    expect(result.selectedAppIdsByAction.editor).toBe('vscode');
    expect(savePreferenceMock).toHaveBeenCalledWith('projectOpenEditorApp', 'vscode');
  });

  it('uses none when saved and hides the action', async () => {
    loadPreferenceMock.mockImplementation(async (key: string) => {
      if (key === 'projectOpenTerminalApp') {
        return 'none';
      }
      return null;
    });

    const { loadProjectOpenSettings, shouldRenderProjectOpenAction } = await loadProjectOpeners();
    const result = await loadProjectOpenSettings();

    expect(result.selectedAppIdsByAction.terminal).toBe('none');
    expect(shouldRenderProjectOpenAction(result.selectedAppIdsByAction, 'terminal')).toBe(false);
  });

  it('migrates the Insiders command in preference to the Stable match', async () => {
    const { mapLegacyCommandToAppId, loadProjectOpenSettings } = await loadProjectOpeners();
    const { appsByAction } = await loadProjectOpenSettings();
    appsByAction.editor = [...appsByAction.editor, { id: 'vscode-insiders', label: 'VS Code Insiders', kind: 'detected' }];
    expect(mapLegacyCommandToAppId('editor', '/usr/bin/code-insiders --reuse-window', appsByAction)).toBe('vscode-insiders');
    expect(mapLegacyCommandToAppId('editor', '/usr/bin/code --reuse-window', appsByAction)).toBe('vscode');
  });

  it('uses temporary defaults after a detection failure and keeps the selected application on disk', async () => {
    loadPreferenceMock.mockImplementation(async key => key === 'projectOpenEditorApp' ? 'cursor' : null);
    listExternalAppsMock.mockRejectedValueOnce(new Error('Detection unavailable'));
    const { loadProjectOpenSettings } = await loadProjectOpeners();
    const degraded = await loadProjectOpenSettings();
    expect(degraded.selectedAppIdsByAction.editor).not.toBe('cursor');
    expect(savePreferenceMock).not.toHaveBeenCalled();
    const recovered = await loadProjectOpenSettings();
    expect(recovered.selectedAppIdsByAction.editor).toBe('cursor');
    expect(savePreferenceMock).not.toHaveBeenCalledWith('projectOpenEditorApp', expect.anything());
    expect(listExternalAppsMock).toHaveBeenCalledTimes(2);
  });

  it('opens with the selected app id', async () => {
    const { openProjectInExternalApp } = await loadProjectOpeners();

    await openProjectInExternalApp({
      targetPath: '/workspace/api',
      action: 'editor',
      appId: 'cursor',
    });

    expect(openExternalTargetMock).toHaveBeenCalledWith({
      targetPath: '/workspace/api',
      action: 'editor',
      appId: 'cursor',
    });
  });
  it('falls back to the system file manager only when asked and files are disabled', async () => {
    const { openProjectInExternalApp } = await loadProjectOpeners();
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });

    await openProjectInExternalApp({ targetPath: '/workspace/api', action: 'files', appId: 'none' });
    expect(openExternalTargetMock).not.toHaveBeenCalled();

    await openProjectInExternalApp({
      targetPath: '/workspace/api',
      action: 'files',
      appId: 'none',
      fallbackToSystemFiles: true,
    });
    expect(openExternalTargetMock).toHaveBeenCalledWith({
      targetPath: '/workspace/api',
      action: 'files',
      appId: 'finder',
    });
  });
});
