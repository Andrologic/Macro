import { createContext, useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  connectionOf, eligibleModels, invalidDraftFields, providerAlias, validProviderKey, PROVIDER_PROTOCOLS,
  type DraftField, type PersonalProvider, type ProviderDraft, type ProviderProtocol, type ProviderSettings, type ServerProviders,
} from '../../../services/macroPilot/serverProviders';
import { Button } from '../../ui/Button';
import { Input } from '../../ui/Input';
import { PrivateSecretInput } from '../../ui/PrivateSecretInput';
import { Select } from '../../ui/Select';
import { Textarea } from '../../ui/Textarea';
import { Confirm } from './ServerAccessPanels';

/** Providers of the connected server, null without one. */
export const ServerProvidersContext = createContext<ServerProviders | null>(null);

const PROTOCOLS: Record<ProviderProtocol, { label: string; address: string; alias: string }> = {
  'openai-responses': { label: 'OpenAI Responses', alias: 'openai', address: 'https://api.openai.com/v1' },
  'chat-completions': { label: 'Chat Completions', alias: '', address: '' },
  'anthropic-messages': { label: 'Anthropic Messages', alias: 'anthropic', address: 'https://api.anthropic.com' },
};

/** Empty the field before the key is sent, so that no later render finds it. */
function takeKey(field: HTMLInputElement | null) {
  const key = field?.value.trim() ?? '';
  if (!field || !validProviderKey(key)) return null;
  field.value = '';
  return key;
}

function KeyForm({ service, id, busy, close }: { service: ServerProviders; id: string; busy: boolean; close: () => void }) {
  const { t } = useTranslation();
  const field = useRef<HTMLInputElement>(null);
  const [invalid, setInvalid] = useState(false);
  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const key = takeKey(field.current);
    setInvalid(!key);
    if (key) void service.setKey(id, key).then(saved => { if (saved) close(); });
  }
  return <form className="space-y-2" onSubmit={submit}>
    <label className="block">{t('settings.server.providers.newKey')}
      <PrivateSecretInput ref={field} error={invalid} aria-invalid={invalid} disabled={busy} />
    </label>
    {invalid && <p role="alert">{t('settings.server.providers.invalid.key')}</p>}
    <div className="flex flex-wrap gap-2">
      <Button type="submit" size="sm" disabled={busy}>{t('settings.server.access.save')}</Button>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={close}>{t('common.cancel')}</Button>
    </div>
  </form>;
}

function ProviderForm({ service, settings, provider, busy, close }: {
  service: ServerProviders; settings: ProviderSettings; provider?: PersonalProvider; busy: boolean; close: () => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const key = useRef<HTMLInputElement>(null);
  const first = !settings.providers.length;
  const preset = (protocol: ProviderProtocol) => {
    const { address, alias } = PROTOCOLS[protocol];
    return { destination: address, alias: settings.providers.some(item => providerAlias(item) === alias) ? '' : alias };
  };
  const [draft, setDraft] = useState<ProviderDraft>(() => ({
    ...(provider ? { alias: providerAlias(provider), destination: provider.destination } : preset('openai-responses')),
    protocol: provider?.protocol ?? 'openai-responses', makeDefault: false,
    models: provider ? [...new Set(provider.models.map(model => model.model_id))] : [],
  }));
  const [invalid, setInvalid] = useState<DraftField[]>([]);
  const change = (next: Partial<ProviderDraft>) => setDraft(current => ({ ...current, ...next }));
  const error = (name: DraftField) => invalid.includes(name)
    && <p role="alert" id={`${id}-${name}`}>{t(`settings.server.providers.invalid.${name}`)}</p>;
  const described = (name: DraftField) => ({ 'aria-invalid': invalid.includes(name),
    'aria-describedby': invalid.includes(name) ? `${id}-${name}` : undefined });

  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const fields = invalidDraftFields(draft, settings, provider?.connection_id)
      .filter(name => !provider || name === 'models');
    if (!provider && !validProviderKey(key.current?.value.trim() ?? '')) fields.push('key');
    setInvalid(fields);
    if (fields.length) return;
    const saving = provider ? service.edit(provider.connection_id, draft) : service.add(draft, takeKey(key.current)!);
    void saving.then(saved => { if (saved) close(); });
  }

  return <form className="space-y-2 border-t border-border pt-2" onSubmit={submit}>
    <Select label={t('settings.server.providers.protocol')} value={draft.protocol} disabled={busy}
      onChange={event => {
        const protocol = event.target.value as ProviderProtocol;
        const previous = preset(draft.protocol);
        const next = preset(protocol);
        change({
          protocol,
          ...(!provider && draft.alias === previous.alias && { alias: next.alias }),
          ...(!provider && draft.destination === previous.destination && { destination: next.destination }),
        });
      }}>
      {PROVIDER_PROTOCOLS.map(protocol => <option key={protocol} value={protocol}>{PROTOCOLS[protocol].label}</option>)}
    </Select>
    {!provider && <label className="block">{t('settings.server.providers.alias')}
      <Input value={draft.alias} placeholder="openai" autoCapitalize="none" spellCheck={false} disabled={busy} error={invalid.includes('alias')}
        {...described('alias')} onChange={event => change({ alias: event.target.value })} />
    </label>}
    {error('alias')}
    {provider ? <p>{t('settings.server.providers.fixedAddress')}</p> : <label className="block">{t('settings.server.providers.address')}
      <Input dir="ltr" type="url" value={draft.destination} placeholder="https://" spellCheck={false} disabled={busy}
        error={invalid.includes('destination')} {...described('destination')} onChange={event => change({ destination: event.target.value })} />
    </label>}
    {error('destination')}
    <label className="block">{t('settings.server.providers.models')}
      <Textarea dir="ltr" rows={3} value={draft.models.join('\n')} spellCheck={false} disabled={busy} error={invalid.includes('models')} {...described('models')}
        onChange={event => change({ models: event.target.value.split('\n') })} />
    </label>
    {error('models')}
    {!provider && <label className="block">{t('settings.server.providers.key')}
      <PrivateSecretInput key={draft.destination} ref={key} disabled={busy} error={invalid.includes('key')} {...described('key')} />
    </label>}
    {error('key')}
    <label className="flex items-center gap-2">
      <input type="checkbox" checked={first || draft.makeDefault} disabled={busy || first}
        onChange={event => change({ makeDefault: event.target.checked })} />
      {t('settings.server.providers.makeDefault')}
    </label>
    <div className="flex flex-wrap gap-2">
      <Button type="submit" size="sm" disabled={busy}>{t('common.save')}</Button>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={close}>{t('common.cancel')}</Button>
    </div>
  </form>;
}

function ProviderRow({ service, settings, provider, busy }: {
  service: ServerProviders; settings: ProviderSettings; provider: PersonalProvider; busy: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState<'key' | 'edit' | null>(null);
  const id = provider.connection_id;
  const connection = connectionOf(settings, id);
  const state = connection?.state ?? 'reauth_required';
  const close = () => setOpen(null);
  return <li className="space-y-2 break-all border-t border-border pt-2">
    <strong><bdi>{providerAlias(provider)}</bdi> · {t(`settings.server.providers.${state}`)}</strong>
    <p dir="ltr">{PROTOCOLS[provider.protocol].label} · {provider.destination}</p>
    <p dir="ltr" className="font-mono">{provider.models.map(model => model.name).join(', ')}</p>
    {open === 'key' && <KeyForm service={service} id={id} busy={busy} close={close} />}
    {open === 'edit' && <ProviderForm service={service} settings={settings} provider={provider} busy={busy} close={close} />}
    {!open && <fieldset disabled={busy} className="flex flex-wrap gap-2">
      <Button type="button" size="sm" onClick={() => setOpen('key')}>
        {t(state === 'active' ? 'settings.server.providers.rotate' : 'settings.server.providers.reconnect')}
      </Button>
      <Button type="button" size="sm" variant="secondary" onClick={() => setOpen('edit')}>{t('common.edit')}</Button>
      {connection && state !== 'revoked' && <Confirm key={connection.generation} label={t('settings.server.providers.disable')}
        confirm={() => service.disable(id)} />}
      <Confirm label={t('settings.server.providers.remove')} confirm={() => service.remove(id)} />
    </fieldset>}
  </li>;
}

export function ServerProvidersSection({ service }: { service: ServerProviders }) {
  const { t } = useTranslation();
  const { settings, busy, notice } = useSyncExternalStore(service.subscribe, service.snapshot);
  const [adding, setAdding] = useState(false);
  const blocked = service.blocked();
  useEffect(() => {
    if (!blocked && !service.snapshot().settings) void service.refresh();
  }, [blocked, service]);

  const title = t('settings.server.providers.title');
  if (blocked) return <section aria-label={title} className="space-y-2 border-t border-border pt-3">
    <h4 className="font-medium">{title}</h4>
    <p>{t(`settings.server.providers.${blocked}`)}</p>
  </section>;

  const eligible = settings ? eligibleModels(settings) : [];
  const current = settings?.default_model ?? null;
  const usable = current !== null && eligible.includes(current);
  // A key without a declaration: an interrupted change, or a removal made elsewhere.
  const unused = settings?.connections.filter(connection => connection.state !== 'revoked'
    && !settings.providers.some(provider => provider.connection_id === connection.connection_id)) ?? [];
  return <section aria-label={title} aria-busy={busy} className="space-y-3 border-t border-border pt-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h4 className="font-medium">{title}</h4>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void service.refresh()}>{t('settings.server.refresh')}</Button>
    </div>
    <p className="text-muted-foreground">{t('settings.server.providers.privacy')}</p>
    {notice && <p role={notice === 'saved' ? 'status' : 'alert'}>{t(`settings.server.providers.notice.${notice}`)}</p>}
    {!settings && busy && <p role="status">{t('settings.server.providers.reading')}</p>}
    {settings && <>
      <p>{t(settings.providers.length ? 'settings.server.providers.configured' : 'settings.server.providers.empty')}</p>
      {current !== null && <>
        <Select label={t('settings.server.providers.default')} value={current} disabled={busy}
          onChange={event => void service.setDefault(event.target.value)}>
          {!usable && <option value={current} disabled>{current}</option>}
          {eligible.map(name => <option key={name} value={name}>{name}</option>)}
        </Select>
        {!usable && <p role="alert">{t('settings.server.providers.defaultDisabled')}</p>}
      </>}
      {settings.providers.length > 0 && <ul className="space-y-3">{settings.providers.map(provider =>
        <ProviderRow key={provider.connection_id} service={service} settings={settings} provider={provider} busy={busy} />)}</ul>}
      {unused.map(connection => <fieldset key={connection.connection_id} disabled={busy} className="space-y-2 break-all border-t border-border pt-2">
        <p>{t('settings.server.providers.unused')} · <bdi>{connection.connection_id}</bdi></p>
        <Confirm label={t('settings.server.providers.disable')} confirm={() => service.disable(connection.connection_id)} />
      </fieldset>)}
      {adding ? <ProviderForm service={service} settings={settings} busy={busy} close={() => setAdding(false)} />
        : <Button type="button" size="sm" variant={settings.providers.length ? 'secondary' : 'primary'} disabled={busy} onClick={() => setAdding(true)}>{t('settings.server.providers.add')}</Button>}
    </>}
  </section>;
}
