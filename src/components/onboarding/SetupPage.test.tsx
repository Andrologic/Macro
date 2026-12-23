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
import { notify } from '../ui/toastService';
import type { ProviderConfig } from '../../types';
import { SetupPage } from './SetupPage';
import { useFirstRunSetup } from './useFirstRunSetup';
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
const page = () => document.querySelector<HTMLElement>('main');
const title = () => page()?.querySelector('h1')?.textContent;
const titleOf = (step: { title: string; body: string }) => `${step.title} ${step.body}`;

const Host = ({ ready = true }: { ready?: boolean }) => {
  const { setup, finish } = useFirstRunSetup(ready);
  if (setup.status === 'open') return <SetupPage initialStepId={setup.lastStepId} onFinish={finish} />;
  return <p>{setup.status === 'done' ? 'workspace' : 'starting'}</p>;
};
const button = (label: string) => {
  const found = [...(page()?.querySelectorAll('button') ?? [])].find((item) => item.textContent?.trim() === label);
  if (!found) throw new Error(`Button not found: ${label}`);
  return found;
};
const click = async (label: string) => { act(() => button(label).click()); await settle(); };
const type = (selector: string, value: string) => act(() => {
  const field = page()!.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
});
const saved = () => loadPersistedPreference<OnboardingPreferenceState>(PREF_KEYS.ONBOARDING_STATE);
const render = async () => {
  root = createRoot(container);
  await act(async () => root?.render(<Host />));
  await settle();
};
const goToStep = async (index: number) => {
  for (let step = 0; step < index; step += 1) await click(fr.common.next);
};

beforeEach(async () => {
  await changeLanguage('fr');
  await clearPreferences();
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

describe('SetupPage', () => {
  it('stays out of the way once the setup is finished or was dismissed in an earlier version', async () => {
    for (const state of [finished, { ...finished, completedAt: null, dismissedAt: '2026-01-01T00:00:00.000Z' }]) {
      await savePreference(PREF_KEYS.ONBOARDING_STATE, state);
      await render();
      expect(page()).toBeNull();
      expect(container.textContent).toBe('workspace');
      act(() => root?.unmount());
    }
  });

  it('waits for the preferences before choosing between the setup and the workspace', async () => {
    root = createRoot(container);
    await act(async () => root?.render(<Host ready={false} />));
    await settle();
    expect(container.textContent).toBe('starting');
    await act(async () => root?.render(<Host />));
    await settle();
    expect(title()).toBe(titleOf(texts.steps.welcome));
  });

  it('asks one question per page, without a dialog, and opens Architect at the end', async () => {
    await render();
    const steps = Object.values(texts.steps);
    expect(steps).toHaveLength(3);
    for (const [index, step] of steps.entries()) {
      expect(title()).toBe(titleOf(step));
      expect(page()?.textContent).toContain(`Étape ${index + 1} sur 3`);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      await click(index === 2 ? texts.architect.skip : fr.common.next);
    }
    expect(container.textContent).toBe('workspace');
    expect(useAppStore.getState().mode).toBe('Architect');
    expect((await saved())?.completedAt).toBeTruthy();
  });

  it('resumes an interrupted setup and goes back', async () => {
    await savePreference(PREF_KEYS.ONBOARDING_STATE, { ...finished, completedAt: null, lastStepId: 'architect' });
    await render();
    expect(title()).toBe(titleOf(texts.steps.architect));
    await click(fr.common.previous);
    expect(title()).toBe(titleOf(texts.steps.ai));
    expect(await saved()).toMatchObject({ completedAt: null, lastStepId: 'ai' });
  });

  it('starts from the beginning when the saved step no longer exists', async () => {
    await savePreference(PREF_KEYS.ONBOARDING_STATE, { ...finished, completedAt: null, lastStepId: 'operate' });
    await render();
    expect(title()).toBe(titleOf(texts.steps.welcome));
  });

  it('applies the language and the theme at once', async () => {
    await render();
    await click(texts.welcome.light);
    expect(useAppStore.getState().activeThemeId).toBe('macro-light');
    act(() => {
      const select = page()!.querySelector('select')!;
      select.value = 'es';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle();
    expect(i18n.resolvedLanguage).toBe('es');
    expect(title()).toStartWith('Bienvenido a Macro.');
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
    const rows = () => [...page()!.querySelectorAll('ul > li')].map((row) => row.textContent);
    expect(rows()).toEqual([`ChatGPT${texts.ai.connected}`, `OpenAI${texts.ai.addKey}`]);
    await click(texts.ai.addKey);
    type('input[type="password"]', ' secret ');
    await click(fr.common.save);
    expect(updates).toEqual([['openai', { apiKey: 'secret' }]]);
    expect(rows()[1]).toContain(texts.ai.connected);
    expect(page()?.querySelector('[role="alert"]')?.textContent).toContain('OpenAI');
    expect(page()?.querySelector('input[type="password"]')).toBeNull();
  });

  it('lists the usual providers, keeps the connected ones and leaves the rest to the settings', async () => {
    useProviderStore.setState({
      providerConfigs: [
        ...Array.from({ length: 7 }, (_, index) => provider({ id: `p${index}`, name: `P${index}`, hasStoredApiKey: index === 6 })),
        provider({ id: 'copilot', name: 'Copilot', providerType: 'copilot' }),
      ],
    });
    await render();
    await goToStep(1);
    expect([...page()!.querySelectorAll('ul > li span:first-child')].map((row) => row.textContent))
      .toEqual(['Copilot', 'P0', 'P1', 'P2', 'P3', 'P6']);
    await click(texts.ai.more);
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, activeSettingsTab: 'providers' });
    expect(title()).toBe(titleOf(texts.steps.ai));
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
    expect(container.textContent).toBe('workspace');
    expect(useAppStore.getState().mode).toBe('Architect');
    expect((await saved())?.completedAt).toBeTruthy();
  });

  it('still opens the blueprint, and says so, when its description could not be kept', async () => {
    const { created, opened } = mockLibrary(async () => { throw new Error('busy'); });
    const warning = spyOn(notify, 'warning').mockImplementation(() => 'id' as never);
    spies.push(warning);
    await render();
    await goToStep(2);
    type('input', 'Veille');
    type('textarea', 'Résumer trois sites');
    await click(texts.architect.create);
    expect(created).toHaveLength(2);
    expect(opened).toEqual([['p1', 'b1', 0]]);
    expect(warning).toHaveBeenCalledWith(texts.architect.goalNotKept);
    expect(container.textContent).toBe('workspace');
  });

  it('stays on the page when the blueprint cannot be created', async () => {
    mockLibrary(async () => ({ conversationId: 'c1' } as BlueprintDraft));
    spies.push(spyOn(architectLibrary, 'createBlueprint').mockImplementation(async () => { throw new Error('disk full'); }));
    await render();
    await goToStep(2);
    type('input', 'Veille');
    await click(texts.architect.create);
    expect(page()?.querySelector('[role="alert"]')).not.toBeNull();
    expect(button(texts.architect.create).disabled).toBe(false);
  });
});
