import React, { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { changeLanguage, resolveSupportedLanguage } from '../../i18n';
import { SUPPORTED_LANGUAGE_METADATA } from '../../i18n/languages';
import {
  getDesktopNotificationStatus,
  initializeDesktopNotifications,
  subscribeDesktopNotificationStatus,
} from '../../services/desktopNotifications';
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
import { Switch } from '../ui/Switch';
import { Textarea } from '../ui/Textarea';

const errorMessage = (error: unknown): string => {
  if (error && typeof error === 'object' && 'message' in error) return String(error.message);
  return String(error);
};

const Field: React.FC<{ label: string; htmlFor: string; children: React.ReactNode }> = ({ label, htmlFor, children }) => (
  <div className="space-y-1.5">
    <label htmlFor={htmlFor} className="block text-xs font-medium text-foreground">{label}</label>
    {children}
  </div>
);

const ErrorText: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <p role="alert" className="text-xs text-destructive">{children}</p>
);

export const WelcomeStep: React.FC = () => {
  const { t, i18n } = useTranslation();
  const activeThemeId = useAppStore((state) => state.activeThemeId);
  const setTheme = useAppStore((state) => state.setTheme);
  const languageId = useId();
  const [error, setError] = useState('');

  return (
    <div className="space-y-4">
      <Field label={t('onboarding.welcome.language')} htmlFor={languageId}>
        <Select
          id={languageId}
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
      </Field>
      <div className="space-y-1.5">
        <p className="text-xs font-medium text-foreground">{t('onboarding.welcome.theme')}</p>
        <div className="grid grid-cols-2 gap-2">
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
                'flex items-center justify-center gap-2 rounded-lg border px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70',
                activeThemeId === id
                  ? 'border-primary/40 bg-primary/10 text-primary'
                  : 'border-border text-muted-foreground hover:bg-accent hover:text-foreground',
              )}
            >
              <Icon name={icon} size={14} />
              {label}
            </button>
          ))}
        </div>
      </div>
      {error && <ErrorText>{error}</ErrorText>}
    </div>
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
      <span className="flex items-center gap-1.5 text-xs font-medium text-emerald-600">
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
    action = <Button size="sm" variant="ghost" onClick={onConfigure}>{t('onboarding.ai.configure')}</Button>;
  } else if (!editing) {
    action = <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>{t('onboarding.ai.addKey')}</Button>;
  }

  return (
    <li className="space-y-2 px-3 py-2">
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

export const AiStep: React.FC = () => {
  const { t } = useTranslation();
  const providers = useProviderStore((state) => state.providerConfigs);
  const openSettings = useAppStore((state) => state.openSettings);
  const configure = () => openSettings('providers');
  // Local servers count as usable before anything runs: they are set up in the settings.
  const listed = providers
    .filter((provider) => !provider.isLocal)
    .sort((a, b) => Number(isLinkedProviderType(b.providerType)) - Number(isLinkedProviderType(a.providerType)));

  return (
    <div className="space-y-2">
      {listed.length > 0 && (
        <ul className="max-h-56 divide-y divide-border overflow-y-auto rounded-lg border border-border">
          {listed.map((provider) => <ProviderRow key={provider.id} provider={provider} onConfigure={configure} />)}
        </ul>
      )}
      <Button size="sm" variant="ghost" className="-ml-3" onClick={configure} rightIcon={<Icon name="chevron-right" size={12} />}>
        {t('onboarding.ai.more')}
      </Button>
    </div>
  );
};

export interface CreatedBlueprint {
  name: string;
  hasGoal: boolean;
}

export const ArchitectStep: React.FC<{
  created: CreatedBlueprint | null;
  onCreated: (blueprint: CreatedBlueprint) => void;
}> = ({ created, onCreated }) => {
  const { t } = useTranslation();
  const { t: tAgsdl } = useAgsdlTranslation();
  const projects = useArchitectLibraryStore((state) => state.projects);
  const selectedProjectId = useArchitectLibraryStore((state) => state.projectId);
  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [chosenProjectId, setChosenProjectId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const nameId = useId();
  const goalId = useId();
  const projectFieldId = useId();
  const projectList = projects.status === 'ready' ? projects.value : [];
  const projectId = chosenProjectId ?? selectedProjectId ?? projectList[0]?.id ?? null;

  useEffect(() => { void useArchitectLibraryStore.getState().refreshProjects(); }, []);

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim() || busy || projects.status !== 'ready') return;
    setBusy(true);
    setError('');
    try {
      let destination = projectId;
      if (!destination) {
        const project = await architectLibrary.createProject(t('onboarding.architect.defaultProject'));
        destination = project.id;
        await useArchitectLibraryStore.getState().refreshProjects();
        setChosenProjectId(destination);
      }
      const title = name.trim();
      const blueprint = await architectLibrary.createBlueprint(destination, title, createEmptyBlueprintDocument(title));
      // The blueprint exists by now: a later failure must not offer to create it again.
      let hasGoal = false;
      if (goal.trim()) {
        try {
          // The description must be in place before the conversation opens. The user sends it.
          const { conversationId } = await architectLibrary.ensureConversation(blueprint.id);
          if (conversationId) {
            useChatStore.getState().setComposerDraft(conversationId, goal.trim());
            hasGoal = true;
          }
        } catch { /* The confirmation then asks for the description in Architect. */ }
      }
      const library = useArchitectLibraryStore.getState();
      await Promise.all([library.selectBlueprint(destination, blueprint.id), library.refreshProjectBlueprints(destination)]);
      onCreated({ name: title, hasGoal });
    } catch (failure) {
      setError(agsdlErrorText(failure, tAgsdl));
    } finally {
      setBusy(false);
    }
  };

  if (created) {
    return (
      <div role="status" className="flex gap-3 rounded-lg border border-border bg-muted/40 p-3 text-sm">
        <Icon name="check-circle" size={16} className="mt-0.5 shrink-0 text-emerald-600" />
        <div className="min-w-0 space-y-1">
          <p className="break-words font-medium text-foreground">{t('onboarding.architect.created', { name: created.name })}</p>
          <p className="text-muted-foreground">
            {t(created.hasGoal ? 'onboarding.architect.createdWithGoal' : 'onboarding.architect.createdWithoutGoal')}
          </p>
        </div>
      </div>
    );
  }

  return (
    <form className="space-y-3" onSubmit={(event) => void create(event)}>
      <div className={cn('grid gap-3', projectList.length > 0 && 'grid-cols-2')}>
        <Field label={t('onboarding.architect.name')} htmlFor={nameId}>
          <Input id={nameId} value={name} placeholder={t('onboarding.architect.namePlaceholder')} onChange={(event) => setName(event.target.value)} />
        </Field>
        {projectList.length > 0 && (
          <Field label={t('onboarding.architect.project')} htmlFor={projectFieldId}>
            <Select id={projectFieldId} className="h-9 !py-1" value={projectId ?? ''} onChange={(event) => setChosenProjectId(event.target.value)}>
              {projectList.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
            </Select>
          </Field>
        )}
      </div>
      <Field label={t('onboarding.architect.goal')} htmlFor={goalId}>
        <Textarea id={goalId} rows={3} className="resize-none" value={goal} placeholder={t('onboarding.architect.goalPlaceholder')} onChange={(event) => setGoal(event.target.value)} />
      </Field>
      <div className="flex items-center gap-3">
        <Button type="submit" size="sm" variant="secondary" disabled={!name.trim() || projects.status !== 'ready'} isLoading={busy}>
          {t('onboarding.architect.create')}
        </Button>
        <span className="text-xs text-muted-foreground">{t('onboarding.architect.later')}</span>
      </div>
      {projects.status === 'error' && <ErrorText>{t('onboarding.architect.unavailable')}</ErrorText>}
      {error && <ErrorText>{error}</ErrorText>}
    </form>
  );
};

export const OperateStep: React.FC = () => {
  const { t } = useTranslation();
  const mode = useAppStore((state) => state.notificationChannelModes.task_attention_required);
  const setMode = useAppStore((state) => state.setNotificationChannelMode);
  const status = useSyncExternalStore(subscribeDesktopNotificationStatus, getDesktopNotificationStatus, getDesktopNotificationStatus);
  const switchId = useId();
  const enabled = mode === 'both' || mode === 'desktop';

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-4 rounded-lg border border-border p-3">
        <div className="min-w-0 space-y-0.5">
          <label htmlFor={switchId} className="text-sm font-medium text-foreground">{t('onboarding.operate.notify')}</label>
          <p className="text-xs text-muted-foreground">{t('onboarding.operate.notifyHint')}</p>
        </div>
        <Switch
          id={switchId}
          checked={enabled}
          onCheckedChange={(checked) => {
            setMode('task_attention_required', checked ? 'both' : 'toast');
            if (checked) void initializeDesktopNotifications();
          }}
        />
      </div>
      {enabled && status === 'denied' && (
        <p role="status" className="text-xs text-amber-600">{t('onboarding.operate.denied')}</p>
      )}
    </div>
  );
};

export const ChatStep: React.FC<{
  created: CreatedBlueprint | null;
  onOpen: (mode: 'Architect' | 'Chat') => void;
}> = ({ created, onOpen }) => {
  const { t } = useTranslation();
  const choices: Array<{ mode: 'Architect' | 'Chat'; icon: IconName; label: string }> = [
    {
      mode: 'Architect',
      icon: 'layout-template',
      label: created ? t('onboarding.chat.openBlueprint', { name: created.name }) : t('onboarding.chat.openArchitect'),
    },
    { mode: 'Chat', icon: 'message-circle', label: t('onboarding.chat.openChat') },
  ];
  return (
    <div className="space-y-2">
      <p className="text-xs font-medium text-foreground">{t('onboarding.chat.start')}</p>
      {choices.map((choice) => (
        <button
          key={choice.mode}
          type="button"
          onClick={() => onOpen(choice.mode)}
          className="flex w-full items-center gap-3 rounded-lg border border-border px-3 py-2.5 text-left text-sm text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
        >
          <Icon name={choice.icon} size={16} className="shrink-0 text-primary" />
          <span className="min-w-0 flex-1 truncate">{choice.label}</span>
          <Icon name="chevron-right" size={14} className="shrink-0 text-muted-foreground" />
        </button>
      ))}
    </div>
  );
};
