import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import i18n, { changeLanguage } from '../../i18n';
import fr from '../../i18n/locales/fr.json';
import manifest from '../../../public/themes/manifest.json';
import { clearPreferences, loadPersistedPreference, PREF_KEYS, savePreference } from '../../services/preferences';
import { useAppStore } from '../../stores/useAppStore';
import { useProviderStore } from '../../stores/useProviderStore';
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

const originalFetch = globalThis.fetch;
const appState = useAppStore.getState();
const providerState = useProviderStore.getState();

let root: Root | null = null;
let container: HTMLDivElement;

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
const scene = () => page()!.querySelector<HTMLElement>('.sc-root')!;
const sendOff = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 700)); });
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
  globalThis.fetch = (async (url: string) =>
    new Response(JSON.stringify(url === '/themes/manifest.json' ? manifest : {}))) as unknown as typeof fetch;
  container = document.createElement('div');
  document.body.append(container);
});

afterEach(async () => {
  act(() => root?.unmount());
  root = null;
  container.remove();
  globalThis.fetch = originalFetch;
  useAppStore.setState(appState, true);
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
    expect(steps).toHaveLength(2);
    for (const [index, step] of steps.entries()) {
      expect(title()).toBe(titleOf(step));
      expect(page()?.textContent).toContain(`Étape ${index + 1} sur 2`);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      if (index === 1) {
        await click(texts.start);
        expect(scene().dataset.leaving).toBe('true');
        await sendOff();
      } else await click(fr.common.next);
    }
    expect(container.textContent).toBe('workspace');
    expect(useAppStore.getState().mode).toBe('Architect');
    expect((await saved())?.completedAt).toBeTruthy();
  });

  it('resumes an interrupted setup and goes back', async () => {
    await savePreference(PREF_KEYS.ONBOARDING_STATE, { ...finished, completedAt: null, lastStepId: 'ai' });
    await render();
    expect(title()).toBe(titleOf(texts.steps.ai));
    await click(fr.common.previous);
    expect(title()).toBe(titleOf(texts.steps.welcome));
    expect(await saved()).toMatchObject({ completedAt: null, lastStepId: 'welcome' });
  });

  it('starts from the beginning when the saved step no longer exists', async () => {
    await savePreference(PREF_KEYS.ONBOARDING_STATE, { ...finished, completedAt: null, lastStepId: 'operate' });
    await render();
    expect(title()).toBe(titleOf(texts.steps.welcome));
  });

  it('offers every bundled theme and applies the choices at once', async () => {
    await render();
    const group = page()!.querySelector(`[role="group"][aria-label="${texts.welcome.theme}"]`)!;
    expect([...group.querySelectorAll('button .font-semibold')].map((item) => item.textContent))
      .toEqual(manifest.themes.map((theme) => theme.name));
    act(() => [...group.querySelectorAll('button')].find((item) => item.textContent?.includes('Tokyo Night'))!.click());
    await settle();
    expect(useAppStore.getState().activeThemeId).toBe('tokyo-night');
    await click('Español');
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

  it('shows the workflow titles in the chosen language', async () => {
    await render();
    expect(scene().textContent).toContain('Nouvelle demande');
    for (const [label, title] of [['Deutsch', 'Neue Anfrage'], ['日本語', '新しい依頼'], ['English', 'New request']]) {
      await click(label);
      expect(scene().textContent).toContain(title);
    }
    expect(scene().closest('[aria-hidden="true"]')).toBe(scene());
  });

  it('names on the agent blocks the pointed AI, then the connected one, without playing a run', async () => {
    const anthropic = provider({ id: 'anthropic', name: 'Anthropic' });
    const names = () => new Set([...scene().querySelectorAll('.sc-ai')].map((item) => item.textContent));
    useProviderStore.setState({ providerConfigs: [provider({}), anthropic] });
    await render();
    expect(names().size).toBe(0);
    await goToStep(1);
    expect(scene().dataset.lit).toBe('false');
    expect(names()).toEqual(new Set([texts.scene.noAi]));
    const row = [...page()!.querySelectorAll('ul > li')].find((item) => item.textContent?.startsWith('Anthropic'))!;
    act(() => { row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
    expect(names()).toEqual(new Set(['Anthropic']));
    expect(scene().dataset.lit).toBe('false');
    act(() => { row.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })); });
    act(() => useProviderStore.setState({ providerConfigs: [provider({ hasStoredApiKey: true }), anthropic] }));
    expect(names()).toEqual(new Set(['OpenAI']));
    expect(scene().dataset.lit).toBe('true');
  });
});
