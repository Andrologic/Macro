import React, { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { changeLanguage, resolveSupportedLanguage } from '../../i18n';
import { SUPPORTED_LANGUAGE_METADATA } from '../../i18n/languages';
import { createEmptyBlueprintDocument } from '../../services/agsdl/design';
import { architectLibrary } from '../../services/ipc/architectLibrary';
import { isLinkedProviderType, providerHasUsableCredentials } from '../../services/providerCredentials';
import { useAppStore } from '../../stores/useAppStore';
import { useArchitectLibraryStore } from '../../stores/useArchitectLibraryStore';
import { useChatStore } from '../../stores/useChatStore';
import { useProviderStore } from '../../stores/useProviderStore';
import type { ProviderConfig } from '../../types';
import { cn } from '../../utils/cn';
import { agsdlErrorText } from '../agsdl/errorText';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';
import { Button } from '../ui/Button';
import { Icon, type IconName } from '../ui/Icon';
import { Input } from '../ui/Input';
import { Select } from '../ui/Select';
import { Textarea } from '../ui/Textarea';
import { notify } from '../ui/toastService';

const errorMessage = (error: unknown): string => {
  if (error && typeof error === 'object' && 'message' in error) return String(error.message);
  return String(error);
};

const Row: React.FC<{ label: string; htmlFor?: string; children: React.ReactNode }> = ({ label, htmlFor, children }) => (
  <div className="grid gap-x-8 gap-y-2 border-b border-border/60 py-4 sm:grid-cols-[8rem_minmax(0,1fr)]">
    {htmlFor
      ? <label htmlFor={htmlFor} className="text-sm leading-9 text-muted-foreground">{label}</label>
      : <span className="text-sm leading-9 text-muted-foreground">{label}</span>}
    <div className="min-w-0">{children}</div>
  </div>
);

const ErrorText: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <p role="alert" className="text-xs text-destructive">{children}</p>
);

// Static miniatures of the two bundled themes: they must not follow the active theme.
const THEME_PREVIEWS: Record<string, { background: string; sidebar: string; border: string; text: string; primary: string }> = {
  'macro-dark': { background: '#09090b', sidebar: '#27272a', border: '#27272a', text: '#a1a1aa', primary: '#6366f1' },
  'macro-light': { background: '#ffffff', sidebar: '#f4f4f5', border: '#e4e4e7', text: '#71717a', primary: '#4f46e5' },
};

const ThemeMiniature: React.FC<{ themeId: string }> = ({ themeId }) => {
  const colors = THEME_PREVIEWS[themeId];
  return (
    <span
      aria-hidden="true"
      className="flex h-24 w-full overflow-hidden rounded-md border"
      style={{ backgroundColor: colors.background, borderColor: colors.border }}
    >
      <span className="flex w-1/4 flex-col gap-1.5 border-r p-2" style={{ backgroundColor: colors.sidebar, borderColor: colors.border }}>
        <span className="h-1.5 w-full rounded-sm" style={{ backgroundColor: colors.primary }} />
        <span className="h-1.5 w-3/4 rounded-sm opacity-60" style={{ backgroundColor: colors.text }} />
        <span className="h-1.5 w-2/3 rounded-sm opacity-60" style={{ backgroundColor: colors.text }} />
      </span>
      <span className="flex flex-1 flex-col gap-1.5 p-2.5">
        <span className="h-1.5 w-1/3 rounded-sm opacity-80" style={{ backgroundColor: colors.text }} />
        <span className="h-1.5 w-2/3 rounded-sm opacity-40" style={{ backgroundColor: colors.text }} />
        <span className="mt-auto h-3 w-1/4 rounded-sm" style={{ backgroundColor: colors.primary }} />
      </span>
    </span>
  );
};

export const WelcomeStep: React.FC = () => {
  const { t, i18n } = useTranslation();
  const activeThemeId = useAppStore((state) => state.activeThemeId);
  const setTheme = useAppStore((state) => state.setTheme);
  const languageId = useId();
  const [error, setError] = useState('');

  return (
    <>
      <Row label={t('onboarding.welcome.language')} htmlFor={languageId}>
        <Select
          id={languageId}
          fullWidth={false}
          className="w-56 max-w-full"
          value={resolveSupportedLanguage(i18n.resolvedLanguage || i18n.language)}
          onChange={(event) => {
            setError('');
            void changeLanguage(resolveSupportedLanguage(event.target.value)).catch((failure) => setError(errorMessage(failure)));
          }}
        >
          {SUPPORTED_LANGUAGE_METADATA.map((language) => (
            <option key={language.code} value={language.code}>{language.nativeName}</option>
          ))}
        </Select>
      </Row>
      <Row label={t('onboarding.welcome.theme')}>
        <div className="grid grid-cols-2 gap-3">
          {([
            ['macro-dark', 'moon', t('onboarding.welcome.dark')],
            ['macro-light', 'sun', t('onboarding.welcome.light')],
          ] as Array<[string, IconName, string]>).map(([id, icon, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={activeThemeId === id}
              onClick={() => setTheme(id)}
              className={cn(
                'flex flex-col gap-2.5 rounded-lg border p-2.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70',
                activeThemeId === id
                  ? 'border-primary bg-primary/10 text-primary'
                  : 'border-border text-muted-foreground hover:bg-accent hover:text-foreground',
              )}
            >
              <ThemeMiniature themeId={id} />
              <span className="flex items-center justify-center gap-2">
                <Icon name={icon} size={14} />
                {label}
              </span>
            </button>
          ))}
        </div>
      </Row>
      {error && <ErrorText>{error}</ErrorText>}
    </>
  );
};

const ProviderRow: React.FC<{ provider: ProviderConfig; onConfigure: () => void }> = ({ provider, onConfigure }) => {
  const { t } = useTranslation();
  const startChatGptAuth = useProviderStore((state) => state.startChatGptAuth);
  const updateProviderConfig = useProviderStore((state) => state.updateProviderConfig);
  const testConnection = useProviderStore((state) => state.testConnection);
  const [editing, setEditing] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const keyId = useId();
  const connected = providerHasUsableCredentials(provider);
  const authorizing = provider.authStatus === 'authorizing';

  const signIn = async () => {
    setError('');
    try { await startChatGptAuth(provider.id); } catch (failure) { setError(errorMessage(failure)); }
  };
  const saveKey = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!apiKey.trim() || saving) return;
    setSaving(true);
    setError('');
    try {
      await updateProviderConfig(provider.id, { apiKey: apiKey.trim() });
      setApiKey('');
      setEditing(false);
      // The key stays saved: the service may only be out of reach for now.
      const reachable = await testConnection(provider.id).then((result) => result.success, () => false);
      if (!reachable) setError(t('onboarding.ai.keyUnverified', { name: provider.name }));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setSaving(false);
    }
  };

  let action: React.ReactNode;
  if (connected) {
    action = (
      <span className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-emerald-600 dark:text-emerald-400">
        <Icon name="check" size={13} />
        {t('onboarding.ai.connected')}
      </span>
    );
  } else if (provider.providerType === 'chatgpt') {
    action = (
      <Button size="sm" variant="secondary" isLoading={authorizing} onClick={() => void signIn()}>
        {t(authorizing ? 'onboarding.ai.connecting' : 'onboarding.ai.signIn')}
      </Button>
    );
  } else if (isLinkedProviderType(provider.providerType)) {
    action = <Button size="sm" variant="secondary" className="shrink-0" onClick={onConfigure}>{t('onboarding.ai.configure')}</Button>;
  } else if (!editing) {
    action = <Button size="sm" variant="secondary" className="shrink-0" onClick={() => setEditing(true)}>{t('onboarding.ai.addKey')}</Button>;
  }

  return (
    <li className="space-y-2 py-2.5">
      <div className="flex min-h-8 items-center justify-between gap-3">
        <span className="min-w-0 truncate text-sm text-foreground">{provider.name}</span>
        {action}
      </div>
      {editing && !connected && (
        <form className="flex gap-2" onSubmit={(event) => void saveKey(event)}>
          <Input
            id={keyId}
            type="password"
            autoFocus
            autoComplete="off"
            value={apiKey}
            aria-label={t('onboarding.ai.keyLabel', { name: provider.name })}
            placeholder={t('onboarding.ai.keyLabel', { name: provider.name })}
            onChange={(event) => setApiKey(event.target.value)}
          />
          <Button type="submit" size="sm" disabled={!apiKey.trim()} isLoading={saving}>{t('common.save')}</Button>
        </form>
      )}
      {error && <ErrorText>{error}</ErrorText>}
    </li>
  );
};

// The settings hold the complete list: this page only shows the usual choices.
const LISTED_PROVIDERS = 5;

export const AiStep: React.FC = () => {
  const { t } = useTranslation();
  const providers = useProviderStore((state) => state.providerConfigs);
  const openSettings = useAppStore((state) => state.openSettings);
  const configure = () => openSettings('providers');
  // Local servers count as usable before anything runs: they are set up in the settings.
  const listed = providers
    .filter((provider) => !provider.isLocal)
    .sort((a, b) => Number(isLinkedProviderType(b.providerType)) - Number(isLinkedProviderType(a.providerType)))
    .filter((provider, index) => index < LISTED_PROVIDERS || providerHasUsableCredentials(provider));

  return (
    <>
      {listed.length > 0 && (
        <ul className="divide-y divide-border/60 border-b border-border/60">
          {listed.map((provider) => <ProviderRow key={provider.id} provider={provider} onConfigure={configure} />)}
        </ul>
      )}
      <button
        type="button"
        onClick={configure}
        className="flex w-full items-center gap-3 rounded-md py-3.5 text-left text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
      >
        <Icon name="settings" size={14} className="shrink-0" />
        <span className="min-w-0 flex-1">{t('onboarding.ai.more')}</span>
        <Icon name="chevron-right" size={12} className="shrink-0" />
      </button>
    </>
  );
};

export const BlueprintStep: React.FC<{
  formId: string;
  onStateChange: (state: { canSubmit: boolean; busy: boolean }) => void;
  onCreated: () => void;
}> = ({ formId, onStateChange, onCreated }) => {
  const { t } = useTranslation();
  const { t: tAgsdl } = useAgsdlTranslation();
  const projects = useArchitectLibraryStore((state) => state.projects);
  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const nameId = useId();
  const goalId = useId();
  const canSubmit = Boolean(name.trim()) && projects.status === 'ready' && !busy;

  useEffect(() => { void useArchitectLibraryStore.getState().refreshProjects(); }, []);
  useEffect(() => { onStateChange({ canSubmit, busy }); }, [canSubmit, busy, onStateChange]);

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSubmit || projects.status !== 'ready') return;
    setBusy(true);
    setError('');
    try {
      const library = useArchitectLibraryStore.getState();
      const title = name.trim();
      let projectId = library.projectId ?? projects.value[0]?.id;
      if (!projectId) {
        projectId = (await architectLibrary.createProject(t('onboarding.architect.defaultProject'))).id;
        // A second try must reuse this project.
        await library.refreshProjects();
      }
      const blueprint = await architectLibrary.createBlueprint(projectId, title, createEmptyBlueprintDocument(title));
      // The blueprint exists by now: a later failure must not offer to create it again.
      try {
        if (goal.trim()) {
          // The description must be in place before the conversation opens. The user sends it.
          const { conversationId } = await architectLibrary.ensureConversation(blueprint.id);
          if (!conversationId) throw new Error('The blueprint has no conversation.');
          useChatStore.getState().setComposerDraft(conversationId, goal.trim());
        }
      } catch {
        notify.warning(t('onboarding.architect.goalNotKept'));
      }
      await Promise.allSettled([library.selectBlueprint(projectId, blueprint.id), library.refreshProjectBlueprints(projectId)]);
      onCreated();
    } catch (failure) {
      setError(agsdlErrorText(failure, tAgsdl));
      setBusy(false);
    }
  };

  return (
    <form id={formId} onSubmit={(event) => void create(event)}>
      <Row label={t('onboarding.architect.name')} htmlFor={nameId}>
        <Input id={nameId} value={name} placeholder={t('onboarding.architect.namePlaceholder')} onChange={(event) => setName(event.target.value)} />
      </Row>
      <Row label={t('onboarding.architect.goal')} htmlFor={goalId}>
        <Textarea id={goalId} rows={5} className="resize-none" value={goal} placeholder={t('onboarding.architect.goalPlaceholder')} onChange={(event) => setGoal(event.target.value)} />
        <p className="mt-2 text-xs text-muted-foreground">{t('onboarding.architect.hint')}</p>
      </Row>
      <div className="pt-3">
        {projects.status === 'error' && <ErrorText>{t('onboarding.architect.unavailable')}</ErrorText>}
        {error && <ErrorText>{error}</ErrorText>}
      </div>
    </form>
  );
};
