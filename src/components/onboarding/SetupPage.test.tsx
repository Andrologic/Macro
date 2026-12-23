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
const stage = (id: string) => scene().querySelector<HTMLElement>(`.sc-stage[data-scene="${id}"]`)!;
const node = (id: string) => stage('ai').querySelector<HTMLElement>(`.sc-card[data-id="${id}"]`)!;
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

  it('asks one question per page, without a dialog, and opens Architect by default', async () => {
    await render();
    const steps = Object.values(texts.steps);
    expect(steps).toHaveLength(3);
    for (const [index, step] of steps.entries()) {
      expect(title()).toBe(titleOf(step));
      expect(page()?.textContent).toContain(`Étape ${index + 1} sur 3`);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      if (index === 2) {
        await click(texts.start);
        expect(scene().dataset.leaving).toBe('true');
        await sendOff();
      } else await click(fr.common.next);
    }
    expect(container.textContent).toBe('workspace');
    expect(useAppStore.getState().mode).toBe('Architect');
    expect((await saved())?.completedAt).toBeTruthy();
  });

  it('opens the space chosen on the last step', async () => {
    await render();
    await goToStep(2);
    const choices = () => [...page()!.querySelectorAll<HTMLElement>('[role="radio"]')];
    expect(choices().map((item) => item.textContent)).toEqual([
      `Architect${texts.modes.architect}`, `Operate${texts.modes.operate}`, `Chat${texts.modes.chat}`,
    ]);
    expect(choices().map((item) => item.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
    act(() => choices()[1].click());
    expect(choices().map((item) => item.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false']);
    act(() => choices()[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
    expect(choices()[2].getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(choices()[2]);
    await click(texts.start);
    await sendOff();
    expect(useAppStore.getState().mode).toBe('Chat');
  });

  it('draws the chosen space in the last diagram, without anything that looks like a run', async () => {
    await render();
    await goToStep(2);
    const lit = () => [...stage('start').querySelectorAll('.sc-card[data-on="true"]')].map((item) => item.getAttribute('data-id'));
    expect(lit()).toEqual(['you', 'architect', 'blueprint']);
    act(() => page()!.querySelectorAll<HTMLElement>('[role="radio"]')[1].click());
    expect(lit()).toEqual(['blueprint', 'operate', 'result']);
    expect(stage('start').querySelector('.sc-status, .sc-bar, [role="progressbar"]')).toBeNull();
  });

  it('resumes an interrupted setup and goes back', async () => {
    await savePreference(PREF_KEYS.ONBOARDING_STATE, { ...finished, completedAt: null, lastStepId: 'start' });
    await render();
    expect(title()).toBe(titleOf(texts.steps.start));
    await click(fr.common.previous);
    expect(title()).toBe(titleOf(texts.steps.ai));
    expect(await saved()).toMatchObject({ completedAt: null, lastStepId: 'ai' });
    await click(fr.common.previous);
    expect(title()).toBe(titleOf(texts.steps.welcome));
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

  it('mirrors the connected providers in the diagram and highlights the one under the pointer', async () => {
    useProviderStore.setState({
      providerConfigs: [provider({}), provider({ id: 'chatgpt', name: 'ChatGPT', providerType: 'chatgpt', authStatus: 'authenticated' })],
    });
    await render();
    await goToStep(1);
    expect(['chatgpt', 'openai'].map((id) => node(id).dataset.on)).toEqual(['true', 'false']);
    expect(node('openai').dataset.hot).toBe('false');
    const row = [...page()!.querySelectorAll('ul > li')].find((item) => item.textContent?.startsWith('OpenAI'))!;
    act(() => { row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); (row as HTMLElement).focus(); row.dispatchEvent(new FocusEvent('focusin', { bubbles: true })); });
    expect(node('openai').dataset.hot).toBe('true');
    expect(node('chatgpt').dataset.hot).toBe('false');
    act(() => useProviderStore.setState({ providerConfigs: [provider({ hasStoredApiKey: true }), provider({ id: 'chatgpt', name: 'ChatGPT', providerType: 'chatgpt', authStatus: 'authenticated' })] }));
    expect(node('openai').dataset.on).toBe('true');
    expect(stage('ai').textContent).toContain('OpenAI');
  });

  it('keeps the hub with empty slots when there is no provider', async () => {
    useProviderStore.setState({ providerConfigs: [] });
    await render();
    await goToStep(1);
    expect(stage('ai').querySelectorAll('.sc-card[data-ghost="true"]').length).toBeGreaterThan(0);
    expect(stage('ai').querySelector('.sc-hub')).not.toBeNull();
    expect(stage('ai').querySelector('.sc-hub')?.getAttribute('data-on')).toBe('false');
  });
});
