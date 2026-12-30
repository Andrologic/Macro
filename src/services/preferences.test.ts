import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { installTauriRuntimeMock, removeTauriRuntimeMock } from '../test-utils/tauriRuntime';
import { useConfigStore } from '../stores/useConfigStore';
import { useSpeechToTextStore } from '../stores/useSpeechToTextStore';
import { MACRO_AI_SPEECH_PROVIDER_ID } from '../config/macroAi';

let isolatedImportCounter = 0;

const loadPreferencesModule = async () => {
  isolatedImportCounter += 1;
  return import(`./preferences.ts?json-config=${isolatedImportCounter}`);
};

const baseDocuments = {
  settings: {
    kind: 'settings',
    scope: { type: 'user' },
    value: { $schema: './schemas/v1/settings.schema.json', schemaVersion: 1 },
    etag: 'settings-etag',
    readOnly: false,
    invalid: false,
    filePath: 'settings.json',
    diagnostics: [],
  },
  agents: {
    kind: 'agents',
    scope: { type: 'user' },
    value: { $schema: './schemas/v1/agents.schema.json', schemaVersion: 1 },
    etag: 'agents-etag',
    readOnly: false,
    invalid: false,
    filePath: 'agents.json',
    diagnostics: [],
  },
} as const;

const installConfigRuntime = (prompts?: Record<string, string>) => {
  const calls: Array<{ command: string; payload?: Record<string, unknown> }> = [];
  const invoke = installTauriRuntimeMock(mock(async (command, payload) => {
    calls.push({ command, payload });
    if (command === 'config_get_snapshot') {
      return {
        schemaVersion: 1,
        effective: {
          settings: { language: 'fr', appearance: { theme: 'macro-dark' } },
          agents: { maxTurns: 0, prompts },
          providers: { speech: { maxDurationSeconds: 120, enhancementEnabled: false } },
          tools: { riskLevel: 'automatic' },
          skills: {},
          git: {},
          runtime: {},
        },
        documents: Object.values(baseDocuments),
        provenance: [],
        diagnostics: [],
        pendingRestartPaths: [],
      };
    }
    if (command === 'config_get_document') {
      const kind = payload?.kind as keyof typeof baseDocuments;
      if (kind === 'agents' && prompts) {
        return { ...baseDocuments.agents, value: { ...baseDocuments.agents.value, prompts } };
      }
      return baseDocuments[kind];
    }
    if (command === 'config_apply_patch') {
      const request = payload?.request as { kind: keyof typeof baseDocuments };
      return {
        status: 'applied',
        document: baseDocuments[request.kind],
        pendingChange: null,
        restartRequired: false,
      };
    }
    if (command === 'state_get_snapshot') {
      return { schemaVersion: 1, values: {} };
    }
    if (command === 'state_set_value') {
      return { schemaVersion: 1, values: { [String(payload?.key)]: payload?.value } };
    }
    return undefined;
  }));
  return { calls, invoke };
};

describe('preferences JSON configuration adapter', () => {
  beforeEach(() => {
    localStorage.clear();
    removeTauriRuntimeMock();
    useConfigStore.setState({
      snapshot: null,
      status: 'idle',
      error: null,
      activeProjectIds: [],
      pendingChanges: [],
    });
  });

  afterEach(() => {
    removeTauriRuntimeMock();
  });

  it('keeps the whole Git document unchanged when an intermediate atomic patch operation fails', async () => {
    let document = { kind: 'git', scope: { type: 'user' }, value: {
      schemaVersion: 1, metadataAutoPush: false,
    } as Record<string, unknown>, etag: 'git-0', readOnly: false, invalid: false,
      filePath: 'git.json', diagnostics: [] };
    let fail = true;
    const requests: Array<{ patch: Array<{ op: string; path: string; value: unknown }> }> = [];
    installTauriRuntimeMock(mock(async (command, payload) => {
      if (command === 'config_get_document') return structuredClone(document);
      if (command === 'config_apply_patch') {
        const request = payload?.request as typeof requests[number];
        requests.push(request);
        const candidate = structuredClone(document.value);
        for (const [index, operation] of request.patch.entries()) {
          if (fail && index === 3) throw new Error('injected fourth-operation failure');
          if (operation.op === 'remove') delete candidate[operation.path.slice(1)];
          else candidate[operation.path.slice(1)] = operation.value;
        }
        document = { ...document, value: candidate, etag: 'git-1' };
        return { status: 'applied', document: structuredClone(document), pendingChange: null, restartRequired: false };
      }
      if (command === 'config_get_snapshot') return { schemaVersion: 1, effective: { git: document.value },
        projectEffective: {}, documents: [document], provenance: [], diagnostics: [], pendingRestartPaths: [] };
      if (command === 'config_list_pending_changes') return [];
      return undefined;
    }));
    const { saveConfigPreferencesAtomically, PREF_KEYS } = await loadPreferencesModule();
    const values = {
      [PREF_KEYS.ARCHITECT_GIT_MAIN_BRANCH]: 'trunk',
      [PREF_KEYS.ARCHITECT_GIT_BASE_BRANCH]: 'develop',
      [PREF_KEYS.ARCHITECT_COMPLETION_MERGE_POLICY]: 'fast_forward',
      [PREF_KEYS.ARCHITECT_PLAN_BRANCH_TEMPLATE]: 'roadmap/{planSlug}',
      [PREF_KEYS.ARCHITECT_FEATURE_BRANCH_TEMPLATE]: 'work/{planSlug}/{featureSlug}',
      [PREF_KEYS.ARCHITECT_STANDALONE_FEATURE_BRANCH_TEMPLATE]: 'work/{featureSlug}',
      [PREF_KEYS.ARCHITECT_RELEASE_BRANCH_TEMPLATE]: 'ship/{releaseSlug}',
      [PREF_KEYS.ARCHITECT_HOTFIX_BRANCH_TEMPLATE]: 'patch/{hotfixSlug}',
      [PREF_KEYS.ARCHITECT_BUGFIX_BRANCH_TEMPLATE]: 'fix/{bugfixSlug}',
      [PREF_KEYS.ARCHITECT_SYNC_TARGET_BEFORE_FINISH]: false,
    };
    await expect(saveConfigPreferencesAtomically(values)).rejects.toThrow('fourth-operation');
    expect(requests).toHaveLength(1);
    expect(requests[0].patch.length).toBeGreaterThan(3);
    expect(document.value).toEqual({ schemaVersion: 1, metadataAutoPush: false });
    fail = false;
    await saveConfigPreferencesAtomically(values);
    expect(requests).toHaveLength(2);
    expect(document.value).toMatchObject({ mainBranch: 'trunk', baseBranch: 'develop', completionMergePolicy: 'fast_forward',
      branchTemplates: { plan: 'roadmap/{planSlug}', bugfix: 'fix/{bugfixSlug}' }, syncTargetBeforeFinish: false, metadataAutoPush: false });
  });

  it('rejects native write failures without publishing a cache value or change', async () => {
    installTauriRuntimeMock(mock(async (command) => {
      if (command === 'state_get_snapshot') return { schemaVersion: 1, values: { windowWidth: 1250 } };
      if (command === 'state_set_value' || command === 'state_clear') throw new Error('disk unavailable');
      return undefined;
    }));
    const prefs = await loadPreferencesModule();
    await prefs.loadPreference(prefs.PREF_KEYS.WINDOW_WIDTH);
    const changed = mock(() => undefined);
    const failed = mock(() => undefined);
    const unsubscribe = prefs.subscribePreference(prefs.PREF_KEYS.WINDOW_WIDTH, changed);
    const unsubscribeErrors = prefs.subscribePreferencePersistenceErrors(failed);
    await expect(prefs.savePreference(prefs.PREF_KEYS.WINDOW_WIDTH, 1337)).rejects.toThrow('disk unavailable');
    expect(prefs.getCachedPreference(prefs.PREF_KEYS.WINDOW_WIDTH)).toBe(1250);
    expect(changed).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledTimes(1);
    await expect(prefs.clearPreferences()).rejects.toThrow('disk unavailable');
    expect(prefs.getCachedPreference(prefs.PREF_KEYS.WINDOW_WIDTH)).toBe(1250);
    unsubscribe();
    unsubscribeErrors();
  });

  it('rejects invalid native acknowledgments and permits retrying failed reads', async () => {
    let failRead = true;
    installTauriRuntimeMock(mock(async (command) => {
      if (command === 'state_get_snapshot') {
        if (failRead) throw new Error('read unavailable');
        return { schemaVersion: 1, values: { windowWidth: 1250 } };
      }
      return { schemaVersion: 0, values: {} };
    }));
    const prefs = await loadPreferencesModule();
    await expect(prefs.loadPersistedPreference(prefs.PREF_KEYS.WINDOW_WIDTH)).rejects.toThrow('read unavailable');
    failRead = false;
    expect(await prefs.loadPersistedPreference(prefs.PREF_KEYS.WINDOW_WIDTH)).toBe(1250);
    await expect(prefs.savePreference(prefs.PREF_KEYS.WINDOW_WIDTH, 1337)).rejects.toThrow('Invalid native state snapshot');
    expect(prefs.getCachedPreference(prefs.PREF_KEYS.WINDOW_WIDTH)).toBe(1250);
  });

  it('isolates malformed persisted state without breaking startup collections', async () => {
    installTauriRuntimeMock(mock(async () => ({ schemaVersion: 1, values: {
      recentProjects: 'oops',
      macroEnabledProjects: [{ projectId: 'p', groupId: null, name: 'Project', path: 42, lastOpenedAt: 'now' }],
      architectPinnedPlanIds: [42],
      windowWidth: 'wide',
      isMaximized: {},
      lastActiveMode: 'invalid',
      terminalLastManualProjectByTask: { task: 42 },
      windowHeight: 900,
    } })));
    const prefs = await loadPreferencesModule();
    const loaded = await prefs.loadPreferences([
      prefs.PREF_KEYS.RECENT_PROJECTS, prefs.PREF_KEYS.MACRO_ENABLED_PROJECTS,
      prefs.PREF_KEYS.ARCHITECT_PINNED_PLAN_IDS, prefs.PREF_KEYS.WINDOW_WIDTH,
      prefs.PREF_KEYS.IS_MAXIMIZED, prefs.PREF_KEYS.LAST_ACTIVE_MODE,
      prefs.PREF_KEYS.TERMINAL_LAST_MANUAL_PROJECT_BY_TASK, prefs.PREF_KEYS.WINDOW_HEIGHT,
    ]);
    expect(loaded.recentProjects.filter(() => true)).toEqual([]);
    expect(loaded.macroEnabledProjects).toEqual([]);
    expect(loaded.architectPinnedPlanIds).toEqual([]);
    expect(loaded.windowWidth).toBe(1200);
    expect(loaded.isMaximized).toBe(false);
    expect(loaded.lastActiveMode).toBe('Implement');
    expect(loaded.terminalLastManualProjectByTask).toEqual({});
    expect(loaded.windowHeight).toBe(900);
    expect(await prefs.loadPersistedPreference(prefs.PREF_KEYS.RECENT_PROJECTS)).toBeUndefined();
    await expect(prefs.savePreference(prefs.PREF_KEYS.RECENT_PROJECTS, 'oops')).rejects.toThrow('Invalid preference value');
  });

  it('does not import or delete legacy preferences during the clean reset', async () => {
    localStorage.setItem('macro_implementExecutionMode', JSON.stringify('full_auto'));
    const { purgeLegacyImplementExecutionModePreference } = await loadPreferencesModule();

    await purgeLegacyImplementExecutionModePreference();

    expect(localStorage.getItem('macro_implementExecutionMode')).toBe('"full_auto"');
  });

  it('ignores legacy localStorage and reads the effective JSON snapshot', async () => {
    localStorage.setItem('macro_language', JSON.stringify('de'));
    installConfigRuntime();
    const { loadPreference, PREF_KEYS } = await loadPreferencesModule();

    expect(await loadPreference(PREF_KEYS.LANGUAGE)).toBe('fr');
  });

  it('writes a durable setting to the correct sparse document with an ETag', async () => {
    const { calls } = installConfigRuntime();
    const { savePreference, PREF_KEYS } = await loadPreferencesModule();

    await savePreference(PREF_KEYS.THEME, 'light');

    const patchCall = calls.find((call) => call.command === 'config_apply_patch');
    expect(patchCall?.payload).toEqual({
      request: {
        kind: 'settings',
        scope: { type: 'user' },
        expectedEtag: 'settings-etag',
        patch: [{
          op: 'add',
          path: '/appearance',
          value: { theme: 'light' },
          from: null,
        }],
        source: 'userInterface',
      },
    });
    expect(localStorage.getItem('macro_theme')).toBeNull();
  });

  it('serializes concurrent speech preferences against the latest providers ETag', async () => {
    let revision = 0;
    let providersDocument = {
      kind: 'providers' as const,
      scope: { type: 'user' as const },
      value: { $schema: './schemas/v1/providers.schema.json', schemaVersion: 1 } as Record<string, unknown>,
      etag: 'providers-etag-0',
      readOnly: false,
      invalid: false,
      filePath: 'providers.json',
      diagnostics: [],
    };
    const appliedEtags: string[] = [];
    installTauriRuntimeMock(mock(async (command, payload) => {
      if (command === 'config_get_document') {
        return structuredClone(providersDocument);
      }
      if (command === 'config_apply_patch') {
        const request = payload?.request as {
          expectedEtag: string;
          patch: Array<{ op: string; path: string; value: unknown }>;
        };
        if (request.expectedEtag !== providersDocument.etag) {
          throw new Error('stale ETag');
        }
        appliedEtags.push(request.expectedEtag);
        const operation = request.patch[0];
        if (operation?.op === 'add' && operation.path === '/speech') {
          providersDocument = {
            ...providersDocument,
            value: { ...providersDocument.value, speech: operation.value },
            etag: `providers-etag-${++revision}`,
          };
        }
        return {
          status: 'applied',
          document: structuredClone(providersDocument),
          pendingChange: null,
          restartRequired: false,
        };
      }
      if (command === 'config_get_snapshot') {
        return {
          schemaVersion: 1,
          effective: { providers: providersDocument.value },
          projectEffective: {},
          documents: [structuredClone(providersDocument)],
          provenance: [],
          diagnostics: [],
          pendingRestartPaths: [],
        };
      }
      if (command === 'config_list_pending_changes') return [];
      return undefined;
    }));
    const { savePreference, PREF_KEYS } = await loadPreferencesModule();

    await Promise.all([
      savePreference(PREF_KEYS.SPEECH_PROVIDER_ID, 'speech-custom'),
      savePreference(PREF_KEYS.SPEECH_MAX_DURATION_SECONDS, 240),
    ]);

    expect(appliedEtags).toEqual(['providers-etag-0', 'providers-etag-1']);
    expect(providersDocument.value).toMatchObject({
      speech: {
        providerId: 'speech-custom',
        maxDurationSeconds: 240,
      },
    });
  });

  it('keeps speech opt-out and restores the preferred duration after switching, fallback and restart', async () => {
    const initial = useSpeechToTextStore.getState();
    const builtin = { id: MACRO_AI_SPEECH_PROVIDER_ID, isEnabled: true };
    const custom = { id: 'speech-custom', isEnabled: true };
    let catalogue = [builtin, custom];
    let speech: Record<string, unknown> = { providerId: '', maxDurationSeconds: 600 };
    let revision = 0;
    const document = () => ({ ...baseDocuments.settings, kind: 'providers', value: { schemaVersion: 1, speech }, etag: String(revision) });
    installTauriRuntimeMock(mock(async (command, payload) => {
      if (command === 'speech_list_provider_configs') return catalogue;
      if (command === 'config_get_document') return document();
      if (command === 'config_apply_patch') {
        const request = payload?.request as { expectedEtag: string; patch: Array<{ op: string; path: string; value: unknown }> };
        expect(request.expectedEtag).toBe(String(revision));
        for (const { op, path, value } of request.patch) {
          if (path === '/speech') speech = op === 'remove' ? {} : value as Record<string, unknown>;
          else if (op === 'remove') delete speech[path.slice('/speech/'.length)];
          else speech = { ...speech, [path.slice('/speech/'.length)]: value };
        }
        revision += 1;
        return { status: 'applied', document: document(), pendingChange: null, restartRequired: false };
      }
      if (command === 'config_get_snapshot') {
        return { schemaVersion: 1, effective: { providers: document().value }, documents: [document()], pendingRestartPaths: [] };
      }
      if (command === 'config_list_pending_changes') return [];
      return undefined;
    }));
    try {
      await initial.initialize();
      expect(useSpeechToTextStore.getState()).toMatchObject({ isInitialized: true, selectedProviderId: null });
      await initial.reloadProviders();
      expect(useSpeechToTextStore.getState().selectedProviderId).toBeNull();
      expect(speech.providerId).toBe('');

      await initial.selectProvider(custom.id);
      expect(useSpeechToTextStore.getState().maxDurationSeconds).toBe(600);
      expect(speech).toMatchObject({ providerId: custom.id, maxDurationSeconds: 600 });
      await initial.setMaxDurationSeconds(300);
      await initial.selectProvider(builtin.id);
      expect(useSpeechToTextStore.getState().maxDurationSeconds).toBe(120);
      expect(speech.maxDurationSeconds).toBe(300);
      await initial.selectProvider(custom.id);
      expect(useSpeechToTextStore.getState().maxDurationSeconds).toBe(300);

      catalogue = [builtin];
      await initial.reloadProviders();
      expect(useSpeechToTextStore.getState()).toMatchObject({ selectedProviderId: builtin.id, maxDurationSeconds: 120 });
      expect(speech).toEqual({ maxDurationSeconds: 300 });

      catalogue = [builtin, custom];
      useConfigStore.setState({ snapshot: null, status: 'idle' });
      useSpeechToTextStore.setState(initial, true);
      await initial.initialize();
      expect(useSpeechToTextStore.getState()).toMatchObject({ selectedProviderId: builtin.id, maxDurationSeconds: 120 });
      await initial.selectProvider(custom.id);
      expect(useSpeechToTextStore.getState().maxDurationSeconds).toBe(300);
    } finally {
      useSpeechToTextStore.setState(initial, true);
    }
  });

  it('stores the dedicated metadata model in the agents model-selection format', async () => {
    const { calls } = installConfigRuntime();
    const { savePreference, PREF_KEYS } = await loadPreferencesModule();

    await savePreference(PREF_KEYS.METADATA_MODEL_CONFIG, {
      mode: 'dedicated',
      providerId: 'openai',
      modelId: 'gpt-5.6',
      reasoningEffort: 'medium',
    });

    const patchCall = calls.find((call) => call.command === 'config_apply_patch');
    expect(patchCall?.payload).toEqual({
      request: {
        kind: 'agents',
        scope: { type: 'user' },
        expectedEtag: 'agents-etag',
        patch: [{
          op: 'add',
          path: '/models',
          value: {
            metadata: {
              providerId: 'openai',
              modelId: 'gpt-5.6',
              reasoningEffort: 'medium',
            },
          },
          from: null,
        }],
        source: 'userInterface',
      },
    });
  });

  it('writes window and panel state to state.json instead of configuration', async () => {
    const { calls } = installConfigRuntime();
    const { savePreference, PREF_KEYS } = await loadPreferencesModule();

    await savePreference(PREF_KEYS.WINDOW_WIDTH, 1440);

    expect(calls).toContainEqual({
      command: 'state_set_value',
      payload: { key: 'windowWidth', value: 1440 },
    });
  });

  it('uses defaults in a non-Tauri test environment and validates values', async () => {
    const { loadPreference, PREF_KEYS } = await loadPreferencesModule();

    expect(await loadPreference(PREF_KEYS.CHAT_MAX_TURNS)).toBeNull();
    expect(await loadPreference(PREF_KEYS.SPEECH_MAX_DURATION_SECONDS)).toBe(120);
    expect(await loadPreference(PREF_KEYS.SPEECH_ENHANCEMENT_ENABLED)).toBe(false);
  });

  it('still reads existing mode and planning instructions without opening settings', async () => {
    const { calls } = installConfigRuntime({ architect: 'Design instructions', chat: '', plan_explorer: 'Planning instructions' });
    const { loadPreference, MODE_PROMPT_KEYS_BY_MODE, INTERNAL_AGENT_PROFILE_PROMPT_KEYS } = await loadPreferencesModule();
    expect(await loadPreference(MODE_PROMPT_KEYS_BY_MODE.Architect)).toBe('Design instructions');
    expect(await loadPreference(MODE_PROMPT_KEYS_BY_MODE.Chat)).toBe('');
    expect(await loadPreference(INTERNAL_AGENT_PROFILE_PROMPT_KEYS.plan_explorer)).toBe('Planning instructions');
    expect(calls.some(call => call.command === 'config_apply_patch')).toBe(false);
  });

  it('saves prompt edits and restores in one patch while preserving unrelated instructions', async () => {
    const { calls } = installConfigRuntime({
      architect: 'Updated elsewhere', plan_explorer: 'Old planning prompt', task_reviewer: 'Existing profile',
    });
    const { saveConfigPreferencesAtomically, getDefaultPromptForPreferenceKey } = await loadPreferencesModule();
    await saveConfigPreferencesAtomically({ promptChat: '', promptPlanExplorer: getDefaultPromptForPreferenceKey('promptPlanExplorer') });
    const patches = calls.filter(call => call.command === 'config_apply_patch');
    expect(patches).toHaveLength(1);
    expect(patches[0].payload?.request).toEqual({
      kind: 'agents', expectedEtag: 'agents-etag', scope: { type: 'user' }, source: 'userInterface',
      patch: [{
        op: 'add', path: '/prompts', from: null,
        value: { architect: 'Updated elsewhere', chat: '', task_reviewer: 'Existing profile' },
      }],
    });
  });

  it('keeps the Architect prompt aligned with the conversation-first workflow', async () => {
    const { getDefaultPromptForPreferenceKey, PREF_KEYS } = await loadPreferencesModule();
    const prompt = getDefaultPromptForPreferenceKey(PREF_KEYS.PROMPT_ARCHITECT);

    expect(prompt).toContain('design an agentic system');
    expect(prompt).toContain('Use the AgSDL authoring tools');
    expect(prompt).not.toContain('strategy');
  });

  it('notifies same-window subscribers once for an immediate preference save', async () => {
    const { PREF_KEYS, savePreference, subscribePreference } = await loadPreferencesModule();
    const listener = mock((_value: unknown) => undefined);
    const unsubscribe = subscribePreference(PREF_KEYS.METADATA_MODEL_CONFIG, listener);

    await savePreference(PREF_KEYS.METADATA_MODEL_CONFIG, { mode: 'conversation' });

    unsubscribe();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith({ mode: 'conversation' }, PREF_KEYS.METADATA_MODEL_CONFIG);
  });

  it('does not emit a second same-window notification when a debounced save flushes to the store', async () => {
    const {
      PREF_KEYS,
      savePreference,
      savePreferenceDebounced,
      subscribePreference,
    } = await loadPreferencesModule();
    const listener = mock((_value: unknown) => undefined);
    const unsubscribe = subscribePreference(PREF_KEYS.WINDOW_WIDTH, listener);

    await savePreference(PREF_KEYS.WINDOW_WIDTH, 1201);
    savePreferenceDebounced(PREF_KEYS.WINDOW_WIDTH, 1202, 1);
    await new Promise((resolve) => setTimeout(resolve, 10));

    unsubscribe();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('flushes the last pending panel width before its timer expires', async () => {
    const { calls } = installConfigRuntime();
    const { PREF_KEYS, savePreferenceDebounced, flushDebouncedPreferenceSaves } = await loadPreferencesModule();
    savePreferenceDebounced(PREF_KEYS.LEFT_PANEL_WIDTH, 280, 60_000);
    savePreferenceDebounced(PREF_KEYS.LEFT_PANEL_WIDTH, 320, 60_000);
    savePreferenceDebounced(PREF_KEYS.RIGHT_PANEL_WIDTH, 350, 60_000);
    expect(calls).toHaveLength(0);
    await flushDebouncedPreferenceSaves();
    expect(calls.filter(({ command }) => command === 'state_set_value').map(({ payload }) => payload)).toEqual([
      { key: PREF_KEYS.LEFT_PANEL_WIDTH, value: 320 },
      { key: PREF_KEYS.RIGHT_PANEL_WIDTH, value: 350 },
    ]);
  });

  it('reports failed shortcut resets through the preference service', async () => {
    const { useShortcutsStore } = await import('../stores/useShortcutsStore');
    const { PREF_KEYS, subscribePreferencePersistenceErrors } = await import('./preferences');
    const errors = mock((_error: unknown, _key: string) => undefined);
    installTauriRuntimeMock(mock(async (command) => {
      if (command === 'state_set_value') throw new Error('shortcut write failed');
      return { schemaVersion: 1, values: {} };
    }));
    const unsubscribe = subscribePreferencePersistenceErrors(errors);
    try {
      useShortcutsStore.getState().resetAll();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(errors.mock.calls.map(([, key]) => key).sort()).toEqual([
        PREF_KEYS.SHORTCUT_BINDINGS, PREF_KEYS.PROMPT_HISTORY_NAV_MODE, PREF_KEYS.ACTIVE_TURN_SEND_BEHAVIOR,
      ].sort());
    } finally { unsubscribe(); }
  });

  it('rejects a failed JSON configuration write without retaining a phantom preference', async () => {
    const calls: string[] = [];
    installTauriRuntimeMock(mock(async (command) => {
      calls.push(command);
      if (command === 'config_get_document') return baseDocuments.settings;
      if (command === 'config_apply_patch') throw new Error('disk is read-only');
      if (command === 'config_get_snapshot') {
        return {
          schemaVersion: 1,
          effective: {
            settings: { appearance: { theme: 'macro-dark' } },
            agents: {}, providers: {}, tools: {}, skills: {}, git: {}, runtime: {},
          },
          projectEffective: {},
          documents: Object.values(baseDocuments),
          provenance: [], diagnostics: [], pendingRestartPaths: [],
        };
      }
      if (command === 'config_list_pending_changes') return [];
      return undefined;
    }));
    const {
      getCachedPreference,
      loadPreference,
      PREF_KEYS,
      savePreference,
      subscribePreferencePersistenceErrors,
    } = await loadPreferencesModule();
    const persistenceError = mock((_error: unknown, _key: unknown) => undefined);
    const unsubscribe = subscribePreferencePersistenceErrors(persistenceError);

    await expect(savePreference(PREF_KEYS.THEME, 'light')).rejects.toThrow('disk is read-only');
    unsubscribe();
    expect(persistenceError).toHaveBeenCalledWith(expect.any(Error), PREF_KEYS.THEME);
    expect(getCachedPreference(PREF_KEYS.THEME)).toBe('macro-dark');
    expect(await loadPreference(PREF_KEYS.THEME)).toBe('macro-dark');
    expect(calls).toContain('config_apply_patch');
  });

  it('reports a failed debounced JSON configuration write without caching it as saved', async () => {
    installTauriRuntimeMock(mock(async (command) => {
      if (command === 'config_get_document') return baseDocuments.settings;
      if (command === 'config_apply_patch') throw new Error('write failed');
      return undefined;
    }));
    const {
      getCachedPreference,
      PREF_KEYS,
      savePreferenceDebounced,
      subscribePreferencePersistenceErrors,
    } = await loadPreferencesModule();
    const listener = mock((_error: unknown, _key: unknown) => undefined);
    const unsubscribe = subscribePreferencePersistenceErrors(listener);

    savePreferenceDebounced(PREF_KEYS.THEME, 'light', 1);
    await new Promise((resolve) => setTimeout(resolve, 20));

    unsubscribe();
    expect(listener).toHaveBeenCalledWith(expect.any(Error), PREF_KEYS.THEME);
    expect(getCachedPreference(PREF_KEYS.THEME)).toBe('macro-dark');
  });
});
