import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import i18n, { changeLanguage } from '../../i18n';
import fr from '../../i18n/locales/fr.json';
import { architectLibrary, type BlueprintDraft } from '../../services/ipc/architectLibrary';
import { clearPreferences, loadPersistedPreference, PREF_KEYS, savePreference } from '../../services/preferences';
import { useAppStore } from '../../stores/useAppStore';
import { useArchitectLibraryStore } from '../../stores/useArchitectLibraryStore';
import { useChatStore } from '../../stores/useChatStore';
import { useProviderStore } from '../../stores/useProviderStore';
import type { ProviderConfig } from '../../types';
import { OnboardingGuide } from './OnboardingGuide';
import type { OnboardingPreferenceState } from './onboardingPreference';

const texts = fr.onboarding;
const finished: OnboardingPreferenceState = {
  version: 1, completedAt: '2026-01-01T00:00:00.000Z', dismissedAt: null, lastStepId: 'done',
};
const provider = (patch: Partial<ProviderConfig>): ProviderConfig => ({
  id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', isLocal: false, isEnabled: false,
  hasStoredApiKey: false, providerType: 'openai', ...patch,
} as ProviderConfig);

const appState = useAppStore.getState();
const libraryState = useArchitectLibraryStore.getState();
const chatState = useChatStore.getState();
const providerState = useProviderStore.getState();

let root: Root | null = null;
let container: HTMLDivElement;
let spies: Array<{ mockRestore: () => void }> = [];

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const button = (label: string) => {
  const found = [...(dialog()?.querySelectorAll('button') ?? [])].find((item) => item.textContent?.trim() === label);
  if (!found) throw new Error(`Button not found: ${label}`);
  return found;
};
const click = async (label: string) => { act(() => button(label).click()); await settle(); };
const type = (selector: string, value: string) => act(() => {
  const field = dialog()!.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
});
const saved = () => loadPersistedPreference<OnboardingPreferenceState>(PREF_KEYS.ONBOARDING_STATE);
const render = async () => {
  root = createRoot(container);
  await act(async () => root?.render(<OnboardingGuide />));
  await settle();
};
const start = async () => {
  act(() => { window.dispatchEvent(new Event('macro:start-onboarding')); });
  await settle();
};
const goToStep = async (index: number) => {
  await start();
  for (let step = 0; step < index; step += 1) await click(fr.common.next);
};

beforeEach(async () => {
  await changeLanguage('fr');
  await clearPreferences();
  await savePreference(PREF_KEYS.ONBOARDING_STATE, finished);
  useAppStore.setState({ mode: 'Implement', settingsOpen: false, activeThemeId: 'macro-dark' });
  container = document.createElement('div');
  document.body.append(container);
});

afterEach(async () => {
  act(() => root?.unmount());
  root = null;
  container.remove();
  spies.forEach((spy) => spy.mockRestore());
  spies = [];
  useAppStore.setState(appState, true);
  useArchitectLibraryStore.setState(libraryState, true);
  useChatStore.setState(chatState, true);
  useProviderStore.setState(providerState, true);
  await changeLanguage('en');
});

describe('OnboardingGuide', () => {
  it('walks through five steps without changing the mode or the panels behind it', async () => {
    await render();
    expect(dialog()).toBeNull();
    await start();
    const before = useAppStore.getState();
    const steps = Object.values(texts.steps);
    expect(steps).toHaveLength(5);
    for (const [index, step] of steps.entries()) {
      expect(dialog()?.querySelector('h3')?.textContent).toBe(step.title);
      expect(dialog()?.textContent).toContain(step.body);
      expect(dialog()?.textContent).toContain(`Étape ${index + 1} sur 5`);
      await click(index === 4 ? fr.common.finish : fr.common.next);
    }
    expect(dialog()).toBeNull();
    const after = useAppStore.getState();
    expect([after.mode, after.isLeftPanelOpen, after.isRightPanelOpen])
      .toEqual([before.mode, before.isLeftPanelOpen, before.isRightPanelOpen]);
    expect((await saved())?.completedAt).toBeTruthy();
  });

  it('jumps to a step from the list and marks the earlier ones as done', async () => {
    await render();
    await start();
    act(() => dialog()!.querySelectorAll<HTMLButtonElement>('nav li button')[3].click());
    await settle();
    expect(dialog()?.querySelector('h3')?.textContent).toBe(texts.steps.operate.title);
    expect(dialog()?.querySelector('[aria-current="step"]')?.textContent).toContain(texts.steps.operate.label);
    expect((await saved())?.lastStepId).toBe('operate');
  });

  it('opens on the first launch, resumes an interrupted setup and remembers a dismissal', async () => {
    await clearPreferences();
    await savePreference(PREF_KEYS.ONBOARDING_STATE, { ...finished, completedAt: null, lastStepId: 'operate' });
    await render();
    expect(dialog()?.querySelector('h3')?.textContent).toBe(texts.steps.operate.title);
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    await settle();
    expect(dialog()).toBeNull();
    expect(await saved()).toMatchObject({ completedAt: null, dismissedAt: expect.any(String), lastStepId: 'operate' });
  });

  it('starts from the beginning when the saved step no longer exists', async () => {
    await savePreference(PREF_KEYS.ONBOARDING_STATE, { ...finished, completedAt: null, lastStepId: 'chat-toolbox' });
    await render();
    expect(dialog()?.querySelector('h3')?.textContent).toBe(texts.steps.welcome.title);
  });

  it('applies the language and the theme at once', async () => {
    await render();
    await start();
    await click(texts.welcome.light);
    expect(useAppStore.getState().activeThemeId).toBe('macro-light');
    act(() => {
      const select = dialog()!.querySelector('select')!;
      select.value = 'es';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle();
    expect(i18n.resolvedLanguage).toBe('es');
    expect(dialog()?.querySelector('h3')?.textContent).toBe('Bienvenido a Macro');
  });

  it('saves an API key in place and says when the service could not confirm it', async () => {
    const updates: unknown[] = [];
    useProviderStore.setState({
      providerConfigs: [provider({}), provider({ id: 'chatgpt', name: 'ChatGPT', providerType: 'chatgpt', authStatus: 'authenticated' }),
        provider({ id: 'ollama', name: 'Ollama', providerType: 'ollama', isLocal: true, isEnabled: true })],
      updateProviderConfig: async (id, patch) => {
        updates.push([id, patch]);
        useProviderStore.setState(({ providerConfigs }) => ({
          providerConfigs: providerConfigs.map((item) => item.id === id ? { ...item, hasStoredApiKey: true } : item),
        }));
      },
      testConnection: async () => { throw new Error('offline'); },
    });
    await render();
    await goToStep(1);
    const rows = () => [...dialog()!.querySelectorAll('ul > li')].map((row) => row.textContent);
    expect(rows()).toEqual([`ChatGPT${texts.ai.connected}`, `OpenAI${texts.ai.addKey}`]);
    await click(texts.ai.addKey);
    type('input[type="password"]', ' secret ');
    await click(fr.common.save);
    expect(updates).toEqual([['openai', { apiKey: 'secret' }]]);
    expect(rows()[1]).toContain(texts.ai.connected);
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain('OpenAI');
    expect(dialog()?.querySelector('input[type="password"]')).toBeNull();
  });

  it('gives way to the settings and comes back at the same step', async () => {
    await render();
    await goToStep(1);
    await click(texts.ai.more);
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, activeSettingsTab: 'providers' });
    expect(dialog()).toBeNull();
    act(() => useAppStore.getState().closeSettings());
    await settle();
    expect(dialog()?.querySelector('h3')?.textContent).toBe(texts.steps.ai.title);
  });

  const mockLibrary = (ensure: () => Promise<BlueprintDraft>) => {
    const created: string[] = [];
    const drafts: Array<[string, string]> = [];
    const opened: unknown[] = [];
    let projects: Array<{ id: string; name: string }> = [];
    spies.push(
      spyOn(architectLibrary, 'listProjects').mockImplementation(async () => projects as never),
      spyOn(architectLibrary, 'createProject').mockImplementation(async (name) => {
        created.push(`project:${name}`);
        projects = [{ id: 'p1', name }];
        return projects[0] as never;
      }),
      spyOn(architectLibrary, 'createBlueprint').mockImplementation(async (projectId, name) => {
        created.push(`blueprint:${projectId}:${name}`);
        return { id: 'b1', projectId, name } as BlueprintDraft;
      }),
      spyOn(architectLibrary, 'ensureConversation').mockImplementation(ensure),
    );
    useArchitectLibraryStore.setState({
      projectId: null,
      refreshProjectBlueprints: async () => undefined,
      // The conversation opens with the blueprint: the description has to be there first.
      selectBlueprint: async (projectId, blueprintId) => { opened.push([projectId, blueprintId, drafts.length]); },
    });
    useChatStore.setState({ setComposerDraft: (id, text) => { drafts.push([id, text]); } });
    return { created, drafts, opened };
  };

  it('creates the first blueprint, leaves its description ready to send and opens it', async () => {
    const { created, drafts, opened } = mockLibrary(async () => ({ conversationId: 'c1' } as BlueprintDraft));
    await render();
    await goToStep(2);
    expect(button(texts.architect.create).disabled).toBe(true);
    type('input', 'Veille');
    type('textarea', 'Résumer trois sites');
    await click(texts.architect.create);
    expect(created).toEqual([`project:${texts.architect.defaultProject}`, 'blueprint:p1:Veille']);
    expect(drafts).toEqual([['c1', 'Résumer trois sites']]);
    expect(opened).toEqual([['p1', 'b1', 1]]);
    expect(dialog()?.textContent).toContain(texts.architect.createdWithGoal);
    await click(fr.common.next);
    await click(fr.common.next);
    await click('Ouvrir « Veille »');
    expect(dialog()).toBeNull();
    expect(useAppStore.getState().mode).toBe('Architect');
    expect((await saved())?.completedAt).toBeTruthy();
  });

  it('does not offer to create the blueprint again when its conversation fails', async () => {
    const { created, opened } = mockLibrary(async () => { throw new Error('busy'); });
    await render();
    await goToStep(2);
    type('input', 'Veille');
    type('textarea', 'Résumer trois sites');
    await click(texts.architect.create);
    expect(created).toHaveLength(2);
    expect(opened).toEqual([['p1', 'b1', 0]]);
    expect(dialog()?.textContent).toContain(texts.architect.createdWithoutGoal);
    expect(dialog()?.querySelector('form')).toBeNull();
  });

  it('switches desktop alerts for agent requests', async () => {
    await render();
    await goToStep(3);
    const toggle = dialog()!.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    act(() => toggle.click());
    expect(useAppStore.getState().notificationChannelModes.task_attention_required).toBe('toast');
    act(() => toggle.click());
    expect(useAppStore.getState().notificationChannelModes.task_attention_required).toBe('both');
  });
});
