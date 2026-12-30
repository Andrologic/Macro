import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SkillManifest, SkillSettings } from '../../../types';
import type { SkillInstallResult } from '../../../stores/useSkillsStore';

const loadSettingsMock = mock(async () => undefined);
const refreshSkillsMock = mock(async () => undefined);
const installSkillFromLocalPathMock = mock(async (_path: string): Promise<SkillInstallResult> => skills[0]
  ? { status: 'activated', skill: skills[0] } : { status: 'installed', reason: 'source' });
let createdSkillTemplate: SkillManifest | null = null;
const createSkillTemplateMock = mock(async (_data: unknown): Promise<SkillInstallResult> => createdSkillTemplate
  ? { status: 'activated', skill: createdSkillTemplate } : { status: 'installed', reason: 'source' });
const openSkillLocationMock = mock(async (_skillId: string, _target: 'skillFile' | 'folder') => true);
const setSkillEnabledMock = mock((_skillId: string, _enabled: boolean) => undefined);
const setSkillScriptsEnabledMock = mock((_skillId: string, _enabled: boolean) => undefined);
const openDialogMock = mock(async () => '/tmp/imported-skill');
const notifySuccessMock = mock((_message: string) => undefined);
const notifyWarningMock = mock((_message: string, _options?: unknown) => undefined);
const notifyActionMock = mock((_message: string, _options: { actions: Array<{ onClick: () => void }> }) => undefined);
const notifyErrorMock = mock((_message: string, _options?: unknown) => undefined);

let importCounter = 0;
let skills: SkillManifest[] = [];
let settingsBySkillId: Record<string, SkillSettings> = {};
let lastError: string | null = null;
let sourceErrors: Record<string, string> = {};
let nativeToolsSupported = true;
let runtimeSkillsSupported = true;
let runtimeSkillCreationSupported = true;
let toolRiskLevel: 'strict' | 'automatic' | 'yolo' = 'automatic';
let settingsSearchQuery = '';
let defaultGlobalDestination: string | null = 'global-default';

const defaultSettings: SkillSettings = {
  enabled: false,
  scriptsEnabled: false,
};

const buildSkill = (
  id: string,
  overrides: Partial<SkillManifest> = {},
): SkillManifest => ({
  id,
  name: id.split(':').at(-1) ?? id,
  description: 'Reusable agent guidance',
  rootPath: `/skills/${id.replaceAll(':', '-')}`,
  skillFilePath: `/skills/${id.replaceAll(':', '-')}/SKILL.md`,
  source: id.startsWith('project:')
    ? {
        kind: 'project',
        projectId: 'project-1',
        projectName: 'Web',
        rootPath: '/repo/web',
      }
    : {
        kind: 'global',
        projectId: null,
        projectName: null,
        rootPath: '/Users/test/.agents/skills',
      },
  resources: [{ path: 'references/style.md', kind: 'reference', sizeBytes: 12 }],
  scripts: [{ path: 'scripts/check.sh', kind: 'script', sizeBytes: 20 }],
  validationErrors: [],
  isValid: true,
  contentHash: 'first-version',
  ...overrides,
});

const loadSkillsView = async () => {
  mock.restore();

  mock.module('../search/SettingsSearch', () => ({
    useSettingsSearch: () => ({
      query: settingsSearchQuery,
      setQuery: () => undefined,
      matches: (...values: Array<string | false | null | undefined>) =>
        values.filter(Boolean).join(' ').toLowerCase().includes(settingsSearchQuery.toLowerCase()),
    }),
    SettingsCollectionHeader: ({ action }: { action?: React.ReactNode }) => <div>{action}</div>,
    SettingsSearchEmpty: ({ message }: { message?: React.ReactNode }) => (
      <div>{message ?? 'No matching skills'}</div>
    ),
  }));

  mock.module('react-i18next', () => ({
    useTranslation: () => ({
      t: (
        key: string,
        fallbackOrOptions?: string | { defaultValue?: string; count?: number },
        maybeOptions?: { defaultValue?: string; count?: number },
      ) => {
        const template = typeof fallbackOrOptions === 'string'
          ? fallbackOrOptions
          : maybeOptions?.defaultValue ?? fallbackOrOptions?.defaultValue ?? key;
        const options = typeof fallbackOrOptions === 'string' ? maybeOptions : fallbackOrOptions;
        return template.replaceAll('{{count}}', String(options?.count ?? ''));
      },
    }),
    initReactI18next: {
      type: '3rdParty',
      init: () => undefined,
    },
  }));

  const storeState = {
    skills,
    sourceErrors,
    isLoading: false,
    saving: false,
    lastError,
    loadSettings: loadSettingsMock,
    refreshSkills: refreshSkillsMock,
    installSkillFromLocalPath: installSkillFromLocalPathMock,
    createSkillTemplate: createSkillTemplateMock,
    openSkillLocation: openSkillLocationMock,
    getSkillSettings: (skillId: string) => settingsBySkillId[skillId] ?? defaultSettings,
    setSkillEnabled: setSkillEnabledMock,
    setSkillScriptsEnabled: setSkillScriptsEnabledMock,
  };
  const useSkillsStore = (() => storeState) as unknown as {
    (): typeof storeState;
    getState: () => typeof storeState;
  };
  useSkillsStore.getState = () => storeState;

  mock.module('../../../stores/useSkillsStore', () => ({ useSkillsStore }));

  const providerStoreState = {
    selectedSupportsNativeToolCalling: () => nativeToolsSupported,
  };
  const useProviderStore = ((selector?: (state: typeof providerStoreState) => unknown) =>
    selector ? selector(providerStoreState) : providerStoreState) as unknown as {
    <T>(selector: (state: typeof providerStoreState) => T): T;
  };
  mock.module('../../../stores/useProviderStore', () => ({ useProviderStore }));

  const skillsConfig = {
    installDestinations: {
      'global-default': { scope: 'user', path: '${home}/.agents/skills' },
      'project-default': { scope: 'project', path: '.agents/skills' },
    },
    defaultGlobalDestination,
    defaultProjectDestination: 'project-default',
  };
  const configStoreState = {
    snapshot: {
      effective: { skills: skillsConfig },
      projectEffective: { 'project-1': { skills: skillsConfig } },
    },
    getDocument: mock(async () => ({ etag: 'skills-etag' })),
    patch: mock(async () => ({})),
  };
  const useConfigStore = ((selector: (state: typeof configStoreState) => unknown) =>
    selector(configStoreState)) as unknown as {
    <T>(selector: (state: typeof configStoreState) => T): T;
  };
  const configStoreModule = await import(
    `../../../stores/useConfigStore.ts?skills-view-config-store-test=${importCounter}`
  );
  mock.module('../../../stores/useConfigStore', () => ({
    ...configStoreModule,
    useConfigStore,
  }));

  mock.module('../../../services', () => ({
    getServiceRuntimeCapabilities: () => ({
      skills: runtimeSkillsSupported,
      skillCreation: runtimeSkillCreationSupported,
    }),
  }));

  mock.module('../../../services/preferences', () => ({
    PREF_KEYS: { TOOL_RISK_LEVEL: 'toolRiskLevel' },
    loadPreference: mock(async () => toolRiskLevel),
  }));

  mock.module('@tauri-apps/plugin-dialog', () => ({
    open: openDialogMock,
    save: mock(async () => null),
  }));

  mock.module('../../ui/Icon', () => ({
    Icon: ({ name }: { name: string }) => <span data-icon={name} />,
  }));

  mock.module('../../ui/Input', () => ({
    Input: ({
      onChange,
      ...props
    }: React.InputHTMLAttributes<HTMLInputElement>) => (
      <input
        {...props}
        onChange={onChange}
        onInput={(event) => onChange?.(event as unknown as React.ChangeEvent<HTMLInputElement>)}
      />
    ),
  }));

  mock.module('../../ui/Textarea', () => ({
    Textarea: ({
      onChange,
      ...props
    }: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => (
      <textarea
        {...props}
        onChange={onChange}
        onInput={(event) => onChange?.(event as unknown as React.ChangeEvent<HTMLTextAreaElement>)}
      />
    ),
  }));

  mock.module('../../ui/Switch', () => ({
    Switch: ({
      checked,
      disabled,
      onCheckedChange,
      'aria-label': ariaLabel,
    }: {
      checked: boolean;
      disabled?: boolean;
      onCheckedChange: (value: boolean) => void;
      'aria-label'?: string;
    }) => (
      <input
        type="checkbox"
        aria-label={ariaLabel}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onCheckedChange(event.target.checked)}
      />
    ),
  }));

  mock.module('../../ui/toastService', () => ({
    notify: {
      success: notifySuccessMock,
      warning: notifyWarningMock,
      error: notifyErrorMock,
      info: mock(() => undefined),
      actionRequired: notifyActionMock,
      dismiss: mock(() => undefined),
    },
  }));

  mock.module('../../../utils/cn', () => ({
    cn: (...values: Array<string | false | null | undefined>) =>
      values.filter(Boolean).join(' '),
  }));

  importCounter += 1;
  return import(`./SkillsView.tsx?skills-view-test=${importCounter}`);
};

describe('SkillsView', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  const dialog = () => document.querySelector<HTMLElement>('[role=dialog]')!;
  const closeDetails = async () => {
    await act(async () => dialog().querySelector<HTMLButtonElement>('[aria-label=Close]')!.click());
  };

  beforeEach(() => {
    loadSettingsMock.mockClear();
    refreshSkillsMock.mockClear();
    installSkillFromLocalPathMock.mockClear();
    createSkillTemplateMock.mockClear();
    openSkillLocationMock.mockClear();
    setSkillEnabledMock.mockClear();
    setSkillScriptsEnabledMock.mockClear();
    openDialogMock.mockClear();
    notifySuccessMock.mockClear();
    notifyWarningMock.mockClear();
    notifyActionMock.mockClear();
    notifyErrorMock.mockClear();
    skills = [];
    settingsBySkillId = {};
    sourceErrors = {};
    createdSkillTemplate = null;
    lastError = null;
    nativeToolsSupported = true;
    runtimeSkillsSupported = true;
    runtimeSkillCreationSupported = true;
    toolRiskLevel = 'automatic';
    settingsSearchQuery = '';
    defaultGlobalDestination = 'global-default';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
      await Promise.resolve();
    });
    container?.remove();
    root = null;
    container = null;
    mock.restore();
  });

  it('renders compact skill cards and reveals details from the skill row', async () => {
    skills = [
      buildSkill('project:project-1:docs', {
        name: 'docs',
        description: 'Project documentation rules',
        resources: [
          { path: 'references/style.md', kind: 'reference', sizeBytes: 12 },
          { path: 'assets/template.md', kind: 'asset', sizeBytes: 24 },
        ],
      }),
      buildSkill('global:broken', {
        name: 'broken',
        description: '',
        isValid: false,
        validationErrors: ['Missing required name.'],
        scripts: [],
      }),
    ];

    const { SkillsView } = await loadSkillsView();
    await act(async () => {
      root?.render(<SkillsView />);
      await Promise.resolve();
    });

    expect(loadSettingsMock).toHaveBeenCalledTimes(1);
    expect(container?.textContent).toContain('Project documentation rules');
    expect(container?.textContent).toContain('Web');
    expect(container?.textContent).not.toContain('No description');
    expect(container?.textContent).toContain('Invalid');
    expect(container?.textContent).not.toContain('2 resources');
    expect(container?.textContent).not.toContain('Missing required name.');

    const detailButtons = Array.from(
      container?.querySelectorAll('button[title="Details"]') ?? []
    );
    expect(detailButtons).toHaveLength(2);

    await act(async () => {
      detailButtons[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(dialog().textContent).toContain('2 resources');
    expect(dialog().textContent).toContain('1 scripts');
    expect(dialog().textContent).toContain('/skills/project-project-1-docs/SKILL.md');
    expect(dialog().querySelectorAll('[aria-label="Scripts"]')).toHaveLength(1);
    await closeDetails();

    await act(async () => {
      detailButtons[1].dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(dialog().textContent).toContain('Missing required name.');
    expect(dialog().textContent).toContain('User');
    expect(dialog().textContent).not.toContain('0 scripts');
    expect(dialog().textContent).not.toContain('0 resources');
    expect(dialog().querySelector('[aria-label="Scripts"]')).toBeNull();
    await closeDetails();
    expect(container!.querySelector('li:last-child input')?.hasAttribute('disabled')).toBe(true);
  });

  it('explains model and script restrictions without labelling the entire skill unavailable', async () => {
    nativeToolsSupported = false;
    toolRiskLevel = 'strict';
    const disabledSkill = buildSkill('global:test-skill', { name: 'test-skill' });
    const enabledRunner = buildSkill('project:project-1:runner', { name: 'runner' });
    skills = [
      disabledSkill,
      enabledRunner,
      buildSkill('global:broken', {
        name: 'broken',
        isValid: false,
        validationErrors: ['Missing required description.'],
      }),
    ];
    settingsBySkillId = {
      [enabledRunner.id]: { enabled: true, scriptsEnabled: true },
    };

    const { SkillsView } = await loadSkillsView();
    await act(async () => {
      root?.render(<SkillsView />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container!.textContent).toContain('Select skills manually with this model.');
    expect(container!.textContent).not.toContain('Unavailable');
    expect(container!.textContent).toContain('Review scripts');
    await act(async () => container!.querySelectorAll<HTMLButtonElement>('button[title="Details"]')[1].click());
    expect(dialog().textContent).toContain('Strict mode blocks scripts.');
    expect(dialog().textContent).toContain('Review the changed skill');
    const scripts = dialog().querySelector<HTMLInputElement>('[aria-label=Scripts]')!;
    expect(scripts.checked).toBe(false);
    expect(scripts.disabled).toBe(true);
    expect(setSkillScriptsEnabledMock).not.toHaveBeenCalled();
    const approve = Array.from(dialog().querySelectorAll('button'))
      .find(button => button.textContent === 'Approve this version');
    await act(async () => approve!.click());
    expect(setSkillScriptsEnabledMock).toHaveBeenCalledWith(enabledRunner.id, true);
    expect(setSkillEnabledMock).not.toHaveBeenCalled();
    await closeDetails();
    await act(async () => container!.querySelectorAll<HTMLButtonElement>('button[title="Details"]')[2].click());
    expect(dialog().textContent).toContain('Missing required description.');
  });

  it('lets a now invalid skill be turned off in its row or details without counting it as active', async () => {
    const invalid = buildSkill('global:invalid', { isValid: false });
    skills = [invalid];
    settingsBySkillId = { [invalid.id]: { enabled: true, scriptsEnabled: false } };
    const { SkillsView } = await loadSkillsView();
    await act(async () => root?.render(<SkillsView />));
    expect(container!.textContent).toContain('Enabled (0)');
    await act(async () => container!.querySelector<HTMLInputElement>('li [aria-label=Enable]')!.click());
    expect(setSkillEnabledMock).toHaveBeenCalledWith(invalid.id, false);
    await act(async () => container!.querySelector<HTMLButtonElement>('button[title=Details]')!.click());
    await act(async () => dialog().querySelector<HTMLInputElement>('[aria-label="Enable skill"]')!.click());
    expect(setSkillEnabledMock).toHaveBeenCalledTimes(2);
    expect(setSkillScriptsEnabledMock).not.toHaveBeenCalled();
  });

  it('shows the failed source and keeps recovery actions without suggesting the library is empty', async () => {
    sourceErrors = { codex: 'Read failed' };
    const { SkillsView } = await loadSkillsView();
    await act(async () => root?.render(<SkillsView />));
    expect(container!.textContent).toContain('Some sources could not be read.');
    expect(container!.textContent).not.toContain('No skills discovered');
    expect(container!.querySelector('[aria-label="Import"]')).toBeTruthy();
    await act(async () => container!.querySelector<HTMLButtonElement>('[role=tabpanel] button')!.click());
    expect(container!.textContent).toContain('Could not read this source');
  });

  it('reports an activation problem after a copy without suggesting another import', async () => {
    installSkillFromLocalPathMock.mockImplementationOnce(async () =>
      ({ status: 'installed', reason: 'permission', error: 'Write failed' } as const));
    const { SkillsView } = await loadSkillsView();
    await act(async () => root?.render(<SkillsView />));
    await act(async () => container!.querySelector<HTMLButtonElement>('[aria-label="Import"]')!.click());
    expect(notifyWarningMock).toHaveBeenCalledWith('Skill installed. Could not save activation.', { description: 'Write failed' });
    expect(notifyErrorMock).not.toHaveBeenCalled();
    expect(notifySuccessMock).not.toHaveBeenCalled();
  });

  it('shows remote mode as unsupported for skills', async () => {
    runtimeSkillsSupported = false;

    const { SkillsView } = await loadSkillsView();
    await act(async () => {
      root?.render(<SkillsView />);
      await Promise.resolve();
    });

    expect(container?.textContent).toContain('Skills are not supported in remote mode yet.');
    expect(loadSettingsMock).not.toHaveBeenCalled();
    expect(container?.querySelector('button[aria-label="Import"]')).toBeNull();
  });

  it('filters skills by search query', async () => {
    skills = [
      buildSkill('project:project-1:docs', { name: 'docs' }),
      buildSkill('global:lint', { name: 'lint', description: 'Linting conventions' }),
    ];
    settingsSearchQuery = 'lint';
    const { SkillsView } = await loadSkillsView();
    await act(async () => {
      root?.render(<SkillsView />);
      await Promise.resolve();
    });

    expect(container?.textContent).toContain('Linting conventions');
    expect(container?.textContent).not.toContain('docs');
  });

  it('filters by activation without changing permissions and shows custom sources', async () => {
    const shared = buildSkill('global:alpha', {
      source: { kind: 'global', rootPath: '/shared', namespace: 'shared' },
    });
    skills = [shared, buildSkill('global:beta')];
    settingsBySkillId = { [shared.id]: { enabled: true, scriptsEnabled: false } };
    const { SkillsView } = await loadSkillsView();
    await act(async () => root?.render(<SkillsView />));
    const filter = container!.querySelector<HTMLButtonElement>('button[aria-pressed=false]')!;
    await act(async () => filter.click());
    expect(container!.querySelectorAll('li')).toHaveLength(1);
    expect(container!.textContent).toContain('shared');
    expect(container!.textContent).not.toContain('beta');
    await act(async () => filter.click());
    expect(container!.textContent).toContain('beta');
    expect(setSkillEnabledMock).not.toHaveBeenCalled();
    expect(setSkillScriptsEnabledMock).not.toHaveBeenCalled();
  });

  it('updates toggles and imports a local skill folder', async () => {
    const skill = buildSkill('project:project-1:runner', { name: 'runner' });
    skills = [skill];
    settingsBySkillId = {
      [skill.id]: { enabled: false, scriptsEnabled: false },
    };
    const { SkillsView } = await loadSkillsView();
    await act(async () => {
      root?.render(<SkillsView />);
      await Promise.resolve();
    });

    const globalSwitch = container?.querySelector(
      'input[type="checkbox"][aria-label="Enable"]',
    ) as HTMLInputElement | null;
    expect(globalSwitch).toBeTruthy();

    await act(async () => {
      globalSwitch!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(setSkillEnabledMock).toHaveBeenCalledWith(skill.id, true);
    expect(setSkillScriptsEnabledMock).not.toHaveBeenCalled();

    const detailButton = container?.querySelector('button[title="Details"]');
    expect(detailButton).toBeTruthy();
    await act(async () => {
      detailButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const scriptsSwitch = dialog().querySelector(
      'input[type="checkbox"][aria-label="Scripts"]',
    ) as HTMLInputElement | null;
    expect(scriptsSwitch).toBeTruthy();

    await act(async () => {
      scriptsSwitch!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(setSkillScriptsEnabledMock).toHaveBeenCalledWith(skill.id, true);

    await closeDetails();
    const importButton = container?.querySelector<HTMLButtonElement>('button[aria-label="Import"]');
    expect(importButton).toBeTruthy();
    await act(async () => {
      importButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(openDialogMock).toHaveBeenCalledWith({
      directory: true,
      multiple: false,
      title: 'Select a skill folder',
    });
    expect(installSkillFromLocalPathMock).toHaveBeenCalledWith('/tmp/imported-skill');
    expect(notifySuccessMock).toHaveBeenCalledWith('Skill imported');
  });

  it('guides users to folders before opening the picker if no import destination is selected', async () => {
    defaultGlobalDestination = null;
    const { SkillsView } = await loadSkillsView();
    await act(async () => root?.render(<SkillsView />));
    const importButton = container!.querySelector<HTMLButtonElement>('button[aria-label="Import"]')!;
    expect(importButton.disabled).toBe(true);
    const folders = Array.from(container!.querySelectorAll('button'))
      .find(button => button.textContent === 'Folders' && button.getAttribute('role') !== 'tab');
    await act(async () => folders!.click());
    expect(container!.textContent).toContain('Source folders');
    expect(openDialogMock).not.toHaveBeenCalled();
  });

  it('links to source folders when the import cannot be found in the library', async () => {
    const { SkillsView } = await loadSkillsView();
    await act(async () => root?.render(<SkillsView />));
    await act(async () => container!.querySelector<HTMLButtonElement>('button[aria-label="Import"]')!.click());
    expect(notifySuccessMock).not.toHaveBeenCalled();
    expect(notifyActionMock).toHaveBeenCalledTimes(1);
    await act(async () => notifyActionMock.mock.calls[0][1].actions[0].onClick());
    expect(container!.textContent).toContain('Source folders');
  });

  it.each(['succeeds', 'fails'])('opens the created template when catalog refresh %s', async (result) => {
    const error = result === 'fails' ? 'Catalog unavailable' : null;
    const skill = buildSkill('global:agents:docs:aaa111', { name: 'docs' });
    skills = [skill];
    createdSkillTemplate = buildSkill('global:agents:new-skill:bbb222', {
      name: 'new-skill',
      rootPath: '/Users/test/.agents/skills/new-skill',
    });
    if (error) {
      createSkillTemplateMock.mockResolvedValueOnce({ status: 'installed', reason: 'refresh', error, skill: createdSkillTemplate });
    }
    const writeTextMock = mock(async (_value: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    const { SkillsView } = await loadSkillsView();
    await act(async () => {
      root?.render(<SkillsView />);
      await Promise.resolve();
    });

    const detailButton = container?.querySelector('button[title="Details"]');
    await act(async () => {
      detailButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const buttons = Array.from(dialog().querySelectorAll('button'));
    await act(async () => buttons.find(button => button.textContent === 'Open SKILL.md')!.click());
    expect(openSkillLocationMock).toHaveBeenCalledWith(skill.id, 'skillFile');
    await act(async () => {
      buttons.find((button) => button.textContent?.includes('Open folder'))
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(openSkillLocationMock).toHaveBeenCalledWith(skill.id, 'folder');

    await act(async () => {
      buttons.find((button) => button.getAttribute('aria-label') === 'Copy path')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(writeTextMock).toHaveBeenCalledWith(skill.skillFilePath);
    await closeDetails();
    const actions = Array.from(container!.querySelectorAll('button'));

    await act(async () => {
      actions.find((button) =>
        button.getAttribute('aria-label') === 'Refresh'
      )?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(refreshSkillsMock).toHaveBeenCalled();

    await act(async () => {
      actions.find((button) => button.getAttribute('aria-label') === 'New skill')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain('Create skill');

    const nameInput = document.body.querySelector<HTMLInputElement>('input[placeholder="release-review"]');
    const descriptionInput = document.body.querySelector('textarea') as HTMLTextAreaElement | null;
    const locationSelect = document.body.querySelector(
      'select[aria-label="Location"]',
    ) as HTMLSelectElement | null;
    expect(nameInput?.value).toBe('');
    expect(descriptionInput?.value).toBe('');
    expect(locationSelect).toBeTruthy();

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
        nameInput,
        'project-helper',
      );
      nameInput!.dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
        descriptionInput,
        'Use when project work needs focused guidance.',
      );
      descriptionInput!.dispatchEvent(new Event('input', { bubbles: true }));
      // Only the user's own folders are offered.
      expect([...locationSelect!.options].map(option => option.value)).toEqual(['global-default']);
      await Promise.resolve();
    });

    const dialogButtons = Array.from(dialog().querySelectorAll('button'));
    await act(async () => {
      dialogButtons.find((button) => button.textContent?.includes('Create'))
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(createSkillTemplateMock).toHaveBeenCalledWith({
      name: 'project-helper',
      description: 'Use when project work needs focused guidance.',
      destinationKind: 'global',
      destinationId: 'global-default',
      projectId: null,
    });
    expect(openSkillLocationMock).toHaveBeenCalledWith(createdSkillTemplate!.id, 'skillFile');
    expect(document.body.textContent).not.toContain('Create skill');
    expect(notifyErrorMock).not.toHaveBeenCalled();
    if (error) {
      expect(notifyWarningMock).toHaveBeenCalledWith('Skill created, but the catalog could not be updated', {
        description: error,
      });
    } else {
      expect(notifySuccessMock).toHaveBeenCalledWith('Skill template created');
    }
  });

  it('keeps script permission independent from the global skill switch', async () => {
    const skill = buildSkill('project:project-1:runner', { name: 'runner' });
    const trust = { contentHash: skill.contentHash!, grantedBy: 'user' as const, grantedAt: '2026-08-20T12:00:00Z' };
    skills = [skill];
    settingsBySkillId = {
      [skill.id]: { enabled: true, scriptsEnabled: true, trust },
    };
    const { SkillsView } = await loadSkillsView();
    await act(async () => {
      root?.render(<SkillsView />);
      await Promise.resolve();
    });

    const globalSwitch = container?.querySelector(
      'input[type="checkbox"][aria-label="Enable"]'
    ) as HTMLInputElement | null;
    expect(globalSwitch).toBeTruthy();

    await act(async () => {
      globalSwitch!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(setSkillEnabledMock).toHaveBeenCalledWith(skill.id, false);
    expect(setSkillScriptsEnabledMock).not.toHaveBeenCalled();

    settingsBySkillId = {
      [skill.id]: { enabled: false, scriptsEnabled: true, trust },
    };
    await act(async () => {
      root?.render(<SkillsView />);
      await Promise.resolve();
    });

    const globalSwitchWhileDisabled = container?.querySelector(
      'input[type="checkbox"][aria-label="Enable"]',
    ) as HTMLInputElement | null;
    await act(async () => container!.querySelector<HTMLButtonElement>('button[title="Details"]')!.click());
    const scriptsSwitchWhileDisabled = dialog().querySelector(
      'input[type="checkbox"][aria-label="Scripts"]',
    ) as HTMLInputElement | null;
    expect(globalSwitchWhileDisabled).toBeTruthy();
    expect(scriptsSwitchWhileDisabled?.checked).toBe(true);

    await act(async () => {
      scriptsSwitchWhileDisabled?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(setSkillScriptsEnabledMock).toHaveBeenCalledWith(skill.id, false);
    await closeDetails();

    await act(async () => {
      globalSwitchWhileDisabled?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(setSkillEnabledMock).toHaveBeenCalledWith(skill.id, true);
  });
});
