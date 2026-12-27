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
const card = (id: string) => page()!.querySelector<HTMLElement>(`[data-id="${id}"]`)!;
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
    expect(steps).toHaveLength(3);
    for (const [index, step] of steps.entries()) {
      expect(title()).toBe(titleOf(step));
      expect(page()?.textContent).toContain(`Étape ${index + 1} sur 3`);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      if (index === 2) {
        await click(texts.start);
        expect(page()?.dataset.leaving).toBe('true');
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
    expect(card('chatgpt').textContent).toBe(`ChatGPT${texts.ai.connected}`);
    expect(page()!.querySelector('[data-id="ollama"]')).toBeNull();
    act(() => card('openai').click());
    type('input[type="password"]', ' secret ');
    await click(texts.ai.connect);
    expect(updates).toEqual([['openai', { apiKey: 'secret' }]]);
    expect(card('openai').dataset.state).toBe('connected');
    expect(page()?.querySelector('[role="alert"]')?.textContent).toContain('OpenAI');
    expect(page()?.querySelector('input[type="password"]')).toBeNull();
  });

  it('shows eight usual AIs in a fixed order, keeps the connected ones and leaves the rest to the settings', async () => {
    useProviderStore.setState({
      providerConfigs: [
        provider({ id: 'macro-ai', name: 'Andrologic' }),
        ...Array.from({ length: 9 }, (_, index) => provider({ id: `p${index}`, name: `P${index}`, hasStoredApiKey: index === 8 })),
        provider({ id: 'copilot', name: 'GitHub Copilot', providerType: 'copilot' }),
        provider({ id: 'anthropic', name: 'Anthropic', providerType: 'anthropic' }),
      ],
    });
    await render();
    await goToStep(1);
    expect([...page()!.querySelectorAll<HTMLElement>('[data-id]')].map((item) => item.dataset.id))
      .toEqual(['anthropic', 'copilot', 'p0', 'p1', 'p2', 'p3', 'p4', 'p8']);
    expect(card('anthropic').textContent).toStartWith('Claude');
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

  it('installs Copilot, shows its code and connects it from a single click', async () => {
    const calls: string[] = [];
    const id = 'copilot';
    let finishDownload = () => {};
    let finishLogin = () => {};
    const status = (runtime_status: string, auth_status: string) =>
      useProviderStore.setState({ copilotStatusByProvider: { [id]: { runtime_status, auth_status } as never } });
    useProviderStore.setState({
      providerConfigs: [provider({ id, name: 'GitHub Copilot', providerType: 'copilot' })],
      testConnection: async () => { calls.push('check'); status('missing', 'login_required'); return { success: false } as never; },
      startCopilotRuntimeDownload: async () => {
        calls.push('download');
        useProviderStore.setState({ copilotDownloadStateByProvider: { [id]: { requestId: 'r', phase: '', message: '', downloadedBytes: 40, totalBytes: 100 } } });
        await new Promise<void>((resolve) => { finishDownload = resolve; });
        useProviderStore.setState({ copilotDownloadStateByProvider: {} });
        status('ready', 'login_required');
      },
      startCopilotAuth: async () => {
        calls.push('login');
        useProviderStore.setState({ copilotAuthStateByProvider: { [id]: { requestId: 'r', phase: '', message: '', verificationUrl: null, userCode: 'ABCD-1234' } } });
        await new Promise<void>((resolve) => { finishLogin = resolve; });
        useProviderStore.setState(({ providerConfigs }) => ({
          copilotAuthStateByProvider: {}, providerConfigs: providerConfigs.map((item) => ({ ...item, authStatus: 'connected' as const })),
        }));
      },
    });
    await render();
    await goToStep(1);
    act(() => card(id).click());
    await settle();
    expect(card(id).textContent).toContain('40 %');
    finishDownload();
    await settle();
    expect(card(id).textContent).toContain('ABCD-1234');
    finishLogin();
    await settle();
    expect(calls).toEqual(['check', 'download', 'login']);
    expect(card(id).dataset.state).toBe('connected');
  });

  it('stays quiet when a sign-in is cancelled and reports a failed one', async () => {
    let message = 'ChatGPT login was cancelled.';
    useProviderStore.setState({
      providerConfigs: [provider({ id: 'chatgpt', name: 'ChatGPT', providerType: 'chatgpt' })],
      startChatGptAuth: async () => { throw new Error(message); },
    });
    await render();
    await goToStep(1);
    act(() => card('chatgpt').click());
    await settle();
    expect(page()?.querySelector('[role="alert"]')).toBeNull();
    message = 'offline';
    act(() => card('chatgpt').click());
    await settle();
    expect(page()?.querySelector('[role="alert"]')?.textContent).toBe('offline');
    expect(card('chatgpt').tagName).toBe('BUTTON');
  });

  it('applies the last settings at once', async () => {
    await render();
    await goToStep(2);
    const hints = fr.tools.security;
    const toggle = () => page()!.querySelector<HTMLElement>('[role="switch"]')!;
    const modes = () => useAppStore.getState().notificationChannelModes;
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    act(() => toggle().click());
    await settle();
    expect(modes()).toMatchObject({ task_attention_required: 'toast', task_run_completed: 'off', task_run_error: 'toast' });
    act(() => toggle().click());
    await settle();
    expect(modes()).toMatchObject({ task_attention_required: 'both', task_run_completed: 'desktop', task_run_error: 'both' });

    const choice = (hint: string) => [...page()!.querySelectorAll<HTMLElement>('.pf-choice')].find((item) => item.textContent?.includes(hint))!;
    expect(choice(hints.automaticHint).getAttribute('aria-pressed')).toBe('true');
    act(() => choice(hints.strictHint).click());
    await settle();
    expect(choice(hints.strictHint).getAttribute('aria-pressed')).toBe('true');
    expect(await loadPersistedPreference<string>(PREF_KEYS.TOOL_RISK_LEVEL)).toBe('strict');
  });
});
