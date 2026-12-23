import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { openExternalUrl } from '../../services/externalUrlOpener';
import { isLinkedProviderType, providerHasUsableCredentials } from '../../services/providerCredentials';
import { useAppStore } from '../../stores/useAppStore';
import { useProviderStore } from '../../stores/useProviderStore';
import type { ProviderConfig } from '../../types';
import { cn } from '../../utils/cn';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { Input } from '../ui/Input';
import { agentIdentity, listAgents, type AgentIdentity } from './agentCatalog';
import { ErrorText, errorMessage } from './ErrorText';
import { useAgentConnection } from './useAgentConnection';

const COPILOT_DEVICE_URL = 'https://github.com/login/device';

const AgentTile: React.FC<{ identity: AgentIdentity; connected: boolean }> = ({ identity: { logo, tile }, connected }) => (
  <span aria-hidden="true" className="ag-tile" style={{ background: tile ?? '#3f3f46' }}>
    {logo
      ? <span className="ag-logo" style={{ WebkitMask: `url(${logo}) center / contain no-repeat`, mask: `url(${logo}) center / contain no-repeat` }} />
      : <Icon name="cpu" size={24} />}
    {connected && <span className="ag-check"><Icon name="check" size={12} /></span>}
  </span>
);

interface AgentCardProps {
  provider: ProviderConfig;
  index: number;
  editing: boolean;
  onEdit: (editing: boolean) => void;
  onError: (message: string) => void;
}

const AgentCard: React.FC<AgentCardProps> = ({ provider, index, editing, onEdit, onError }) => {
  const { t } = useTranslation();
  const updateProviderConfig = useProviderStore((state) => state.updateProviderConfig);
  const testConnection = useProviderStore((state) => state.testConnection);
  const { phase, progress, userCode, verificationUrl, connect, cancel } = useAgentConnection(provider);
  const [apiKey, setApiKey] = useState('');
  const [saving, setSaving] = useState(false);
  const identity = agentIdentity(provider);
  const connected = providerHasUsableCredentials(provider);
  const linked = isLinkedProviderType(provider.providerType);
  const busy = !connected && phase !== 'idle';
  const asking = editing && !connected;

  const guard = (action: () => Promise<void>) => {
    onError('');
    void action().catch((failure) => {
      const code = useProviderStore.getState().authErrorsByProvider[provider.id]?.code;
      onError(code ? t(`providers.authErrors.${code}`, errorMessage(failure)) : errorMessage(failure));
    });
  };
  const saveKey = async () => {
    setSaving(true);
    try {
      await updateProviderConfig(provider.id, { apiKey: apiKey.trim() });
      setApiKey('');
      onEdit(false);
      // The key stays saved: the service may only be out of reach for now.
      const reachable = await testConnection(provider.id).then((result) => result.success, () => false);
      if (!reachable) onError(t('onboarding.ai.keyUnverified', { name: identity.name }));
    } finally {
      setSaving(false);
    }
  };
  const openGitHub = async () => {
    // Without the clipboard the code can still be read on the card.
    if (userCode) await navigator.clipboard?.writeText(userCode).catch(() => undefined);
    await openExternalUrl(verificationUrl || COPILOT_DEVICE_URL);
  };

  const style = { '--i': index } as React.CSSProperties;
  const name = <span className="block w-full truncate text-[15px] font-semibold leading-tight text-foreground">{identity.name}</span>;

  if (!connected && !busy && !asking) {
    return (
      <li className="ag-item" style={style}>
        <button
          type="button"
          className="ag-card group"
          data-id={provider.id}
          aria-label={t('onboarding.ai.connectName', { name: identity.name })}
          onClick={() => (linked ? guard(connect) : (onError(''), onEdit(true)))}
        >
          <AgentTile identity={identity} connected={false} />
          {name}
          <span className="block w-full truncate text-xs text-muted-foreground">
            {t(linked ? 'onboarding.ai.withAccount' : 'onboarding.ai.withKey')}
          </span>
          <span className="ag-action">{t('onboarding.ai.connect')}</span>
        </button>
      </li>
    );
  }

  return (
    <li className="ag-item" style={style}>
      <div className="ag-card" data-id={provider.id} data-state={connected ? 'connected' : 'open'}>
        {asking ? (
          <form className="flex h-full w-full flex-col gap-2" onSubmit={(event) => { event.preventDefault(); if (apiKey.trim() && !saving) guard(saveKey); }}>
            {name}
            <Input
              type="password"
              autoFocus
              autoComplete="off"
              value={apiKey}
              aria-label={t('onboarding.ai.keyLabel', { name: identity.name })}
              placeholder={t('onboarding.ai.keyPlaceholder')}
              onChange={(event) => setApiKey(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Escape') onEdit(false); }}
            />
            {identity.keyUrl && (
              <button type="button" className="ag-link" onClick={() => guard(() => openExternalUrl(identity.keyUrl!))}>
                {t('onboarding.ai.getKey')}
                <Icon name="external-link" size={11} />
              </button>
            )}
            <span className="mt-auto flex w-full items-center justify-between gap-1">
              <Button type="button" size="sm" variant="ghost" className="px-2" disabled={saving} onClick={() => onEdit(false)}>{t('common.cancel')}</Button>
              <Button type="submit" size="sm" className="px-3" disabled={!apiKey.trim()} isLoading={saving}>{t('onboarding.ai.connect')}</Button>
            </span>
          </form>
        ) : (
          <>
            {!userCode && <AgentTile identity={identity} connected={connected} />}
            {name}
            {connected && <span className="ag-status" role="status">{t('onboarding.ai.connected')}</span>}
            {busy && (
              <>
                <span className="block w-full text-xs text-muted-foreground" role="status">
                  {phase === 'installing' ? t('onboarding.ai.installing', { progress: progress === null ? '' : `${progress} %` }).trim()
                    : t(userCode ? 'onboarding.ai.enterCode' : phase === 'browser' ? 'onboarding.ai.inBrowser' : 'onboarding.ai.connecting')}
                </span>
                {userCode && (
                  <>
                    <span className="select-text font-mono text-lg font-semibold tracking-wider text-foreground">{userCode}</span>
                    <Button size="sm" className="w-full px-2" onClick={() => guard(openGitHub)}>{t('onboarding.ai.openGitHub')}</Button>
                  </>
                )}
                {phase !== 'checking' && (
                  <button type="button" className="ag-link mt-auto" onClick={() => guard(cancel)}>{t('common.cancel')}</button>
                )}
              </>
            )}
          </>
        )}
      </div>
    </li>
  );
};

/** The AI step: every AI is a card, and the card itself connects it. */
export const AgentGallery: React.FC = () => {
  const { t } = useTranslation();
  const providers = useProviderStore((state) => state.providerConfigs);
  const openSettings = useAppStore((state) => state.openSettings);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [error, setError] = useState('');

  return (
    <div className="-mx-2 flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pt-1">
      <ul className="ag-grid">
        {listAgents(providers).map((provider, index) => (
          <AgentCard
            key={provider.id}
            provider={provider}
            index={index}
            editing={editingId === provider.id}
            onEdit={(editing) => setEditingId(editing ? provider.id : null)}
            onError={setError}
          />
        ))}
      </ul>
      {error && <ErrorText className="mt-3">{error}</ErrorText>}
      <button
        type="button"
        onClick={() => openSettings('providers')}
        className={cn('mt-3 flex shrink-0 items-center gap-1.5 self-start rounded-md py-2 text-sm text-muted-foreground transition-colors hover:text-foreground',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70')}
      >
        {t('onboarding.ai.more')}
        <Icon name="chevron-right" size={13} />
      </button>
    </div>
  );
};
