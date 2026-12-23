import React, { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { changeLanguage, resolveSupportedLanguage } from '../../i18n';
import { SUPPORTED_LANGUAGE_METADATA } from '../../i18n/languages';
import { isLinkedProviderType, providerHasUsableCredentials } from '../../services/providerCredentials';
import { useAppStore } from '../../stores/useAppStore';
import { useProviderStore } from '../../stores/useProviderStore';
import type { AppMode, ProviderConfig } from '../../types';
import { cn } from '../../utils/cn';
import { ThemeCardGrid } from '../settings/views/ThemeCardGrid';
import { useThemeCatalog } from '../theme/useThemeCatalog';
import { Button } from '../ui/Button';
import { Icon, type IconName } from '../ui/Icon';
import { Input } from '../ui/Input';

const errorMessage = (error: unknown): string => {
  if (error && typeof error === 'object' && 'message' in error) return String(error.message);
  return String(error);
};

const ErrorText: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <p role="alert" className="text-xs text-destructive">{children}</p>
);

export const WelcomeStep: React.FC = () => {
  const { t, i18n } = useTranslation();
  const activeThemeId = useAppStore((state) => state.activeThemeId);
  const setTheme = useAppStore((state) => state.setTheme);
  const { themes, isLoading } = useThemeCatalog();
  const language = resolveSupportedLanguage(i18n.resolvedLanguage || i18n.language);
  const [error, setError] = useState('');
  const [atEnd, setAtEnd] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const revealed = useRef(false);

  // Bring the current theme into view once, when the catalog first appears.
  useEffect(() => {
    const box = scroller.current;
    const active = box?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!box || !active || revealed.current) return;
    revealed.current = true;
    box.scrollTop = Math.max(0, active.offsetTop - box.offsetTop - 8);
  }, [themes]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5">
      <div role="group" aria-label={t('onboarding.welcome.language')} className="flex shrink-0 flex-wrap gap-2">
        {SUPPORTED_LANGUAGE_METADATA.map((item) => (
          <button
            key={item.code}
            type="button"
            lang={item.code}
            aria-pressed={item.code === language}
            onClick={() => {
              setError('');
              void changeLanguage(item.code, { announce: false }).catch((failure) => setError(errorMessage(failure)));
            }}
            className={cn(
              'rounded-full border px-3 py-1.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              item.code === language
                ? 'border-primary/40 bg-primary/15 text-primary'
                : 'border-border/60 bg-muted/40 text-muted-foreground hover:text-foreground',
            )}
          >
            {item.nativeName}
          </button>
        ))}
      </div>
      {error && <ErrorText>{error}</ErrorText>}
      <div role="group" aria-label={t('onboarding.welcome.theme')} className="relative min-h-0 flex-1">
        <div
          ref={scroller}
          onScroll={(event) => {
            const box = event.currentTarget;
            setAtEnd(box.scrollTop + box.clientHeight >= box.scrollHeight - 4);
          }}
          className="relative h-full overflow-y-auto overscroll-contain p-1 pb-10"
          style={atEnd ? undefined : { maskImage: 'linear-gradient(to bottom, black calc(100% - 3.5rem), transparent)' }}
        >
          <ThemeCardGrid
            themes={themes}
            isLoading={isLoading}
            activeThemeId={activeThemeId}
            onSelect={setTheme}
            className="grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-3"
          />
        </div>
      </div>
    </div>
  );
};

const ProviderRow: React.FC<{ provider: ProviderConfig; onConfigure: () => void; onHover: (id: string | null) => void }> = ({ provider, onConfigure, onHover }) => {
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
    <li
      className="space-y-2 py-2.5"
      onMouseEnter={() => onHover(provider.id)}
      onMouseLeave={() => onHover(null)}
      onFocus={() => onHover(provider.id)}
      onBlur={() => onHover(null)}
    >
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

interface AiStepProps { providers: ProviderConfig[]; onHover: (id: string | null) => void }

export const AiStep: React.FC<AiStepProps> = ({ providers, onHover }) => {
  const { t } = useTranslation();
  const openSettings = useAppStore((state) => state.openSettings);
  const configure = () => openSettings('providers');

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      {providers.length > 0 && (
        <ul className="divide-y divide-border/60 border-b border-border/60">
          {providers.map((provider) => <ProviderRow key={provider.id} provider={provider} onConfigure={configure} onHover={onHover} />)}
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
    </div>
  );
};

const START_MODES: Array<{ mode: AppMode; icon: IconName; label: string; key: string }> = [
  { mode: 'Architect', icon: 'compass', label: 'Architect', key: 'architect' },
  { mode: 'Implement', icon: 'workflow', label: 'Operate', key: 'operate' },
  { mode: 'Chat', icon: 'message-circle', label: 'Chat', key: 'chat' },
];

export const StartStep: React.FC<{ mode: AppMode; labelledBy: string; onChange: (mode: AppMode) => void }> = ({ mode, labelledBy, onChange }) => {
  const { t } = useTranslation();
  const rows = useRef<Array<HTMLButtonElement | null>>([]);

  const move = (event: React.KeyboardEvent, index: number) => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
    const target = event.key === 'Home' ? 0 : event.key === 'End' ? START_MODES.length - 1
      : step === undefined ? null : (index + step + START_MODES.length) % START_MODES.length;
    if (target === null) return;
    event.preventDefault();
    onChange(START_MODES[target].mode);
    rows.current[target]?.focus();
  };

  return (
    <div role="radiogroup" aria-labelledby={labelledBy} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-1">
      {START_MODES.map((item, index) => {
        const selected = item.mode === mode;
        return (
          <button
            key={item.mode}
            ref={(node) => { rows.current[index] = node; }}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(item.mode)}
            onKeyDown={(event) => move(event, index)}
            className={cn(
              'flex items-center gap-3.5 rounded-xl border px-4 py-3.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              selected ? 'border-primary bg-primary/10' : 'border-muted-foreground/30 bg-card hover:border-muted-foreground/50',
            )}
          >
            <span className={cn('grid size-10 shrink-0 place-items-center rounded-lg', selected ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground')}>
              <Icon name={item.icon} size={18} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-semibold text-foreground">{item.label}</span>
              <span className="mt-0.5 block text-sm text-muted-foreground">{t(`onboarding.modes.${item.key}`)}</span>
            </span>
            <span className={cn('grid size-4 shrink-0 place-items-center rounded-full border', selected ? 'border-primary' : 'border-muted-foreground/50')} aria-hidden="true">
              {selected && <span className="size-2 rounded-full bg-primary" />}
            </span>
          </button>
        );
      })}
    </div>
  );
};
