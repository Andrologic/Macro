import React, { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { changeLanguage, resolveSupportedLanguage } from '../../i18n';
import { SUPPORTED_LANGUAGE_METADATA } from '../../i18n/languages';
import { isLinkedProviderType, providerHasUsableCredentials } from '../../services/providerCredentials';
import { useAppStore } from '../../stores/useAppStore';
import { useProviderStore } from '../../stores/useProviderStore';
import type { ProviderConfig } from '../../types';
import type { ThemeColors } from '../../types/theme';
import { cn } from '../../utils/cn';
import { useThemeCatalog } from '../theme/useThemeCatalog';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { Input } from '../ui/Input';
import { Select } from '../ui/Select';

const errorMessage = (error: unknown): string => {
  if (error && typeof error === 'object' && 'message' in error) return String(error.message);
  return String(error);
};

const ErrorText: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <p role="alert" className="text-xs text-destructive">{children}</p>
);

const ThemeMiniature: React.FC<{ colors: ThemeColors }> = ({ colors }) => (
  <span
    aria-hidden="true"
    className="flex h-12 w-full overflow-hidden rounded-md border"
    style={{ backgroundColor: colors.background, borderColor: colors.border }}
  >
    <span className="flex w-1/4 flex-col gap-1 p-1.5" style={{ backgroundColor: colors.secondary }}>
      <span className="h-1 w-full rounded-sm opacity-60" style={{ backgroundColor: colors.foreground }} />
      <span className="h-1 w-2/3 rounded-sm opacity-30" style={{ backgroundColor: colors.foreground }} />
    </span>
    <span className="flex flex-1 flex-col gap-1 p-1.5">
      <span className="h-1 w-1/2 rounded-sm opacity-60" style={{ backgroundColor: colors.foreground }} />
      <span className="h-1 w-3/4 rounded-sm opacity-30" style={{ backgroundColor: colors.foreground }} />
      <span className="mt-auto h-2 w-1/3 rounded-sm" style={{ backgroundColor: colors.primary }} />
    </span>
  </span>
);

export const WelcomeStep: React.FC = () => {
  const { t, i18n } = useTranslation();
  const activeThemeId = useAppStore((state) => state.activeThemeId);
  const setTheme = useAppStore((state) => state.setTheme);
  const { themes } = useThemeCatalog();
  const languageId = useId();
  const [error, setError] = useState('');

  return (
    <>
      <div className="flex items-center justify-between gap-4 border-b border-border/60 py-3">
        <label htmlFor={languageId} className="text-sm text-foreground">{t('onboarding.welcome.language')}</label>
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
      </div>
      <div role="group" aria-label={t('onboarding.welcome.theme')} className="grid grid-cols-3 gap-x-3 gap-y-3 pt-5 sm:grid-cols-5">
        {themes.map((theme) => {
          const active = theme.id === activeThemeId;
          return (
            <button
              key={theme.id}
              type="button"
              aria-pressed={active}
              title={theme.name}
              onClick={() => setTheme(theme.id)}
              className={cn(
                'group min-w-0 rounded-md text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                active ? 'font-medium text-foreground' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <span className={cn('block rounded-lg p-0.5 ring-1', active ? 'ring-2 ring-primary' : 'ring-transparent group-hover:ring-border')}>
                {theme.colors ? <ThemeMiniature colors={theme.colors} /> : <span className="block h-12 rounded-md bg-muted" />}
              </span>
              <span className="mt-1.5 block truncate">{theme.name}</span>
            </button>
          );
        })}
      </div>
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
