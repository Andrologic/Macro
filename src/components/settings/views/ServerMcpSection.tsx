import { createContext, useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { VersionKey } from '../../../services/ipc/architectLibrary';
import { validMcpSecret, type ServerMcp } from '../../../services/macroPilot/serverMcp';
import {
  servesMcp, validMcpHeader, type McpConnection, type McpDeclaration, type McpPublicationSource, type McpService, type McpSystem,
} from '../../../services/macroPilot/serverMcpDeclarations';
import { Button } from '../../ui/Button';
import { Input } from '../../ui/Input';
import { PrivateSecretInput } from '../../ui/PrivateSecretInput';
import { Select } from '../../ui/Select';

/** MCP connections of the connected server, null without one. */
export const ServerMcpContext = createContext<ServerMcp | null>(null);

/** Empty the field before the secret is sent, so that no later render finds it. */
function takeSecret(field: HTMLInputElement | null) {
  const secret = field?.value.trim() ?? '';
  if (!field || !validMcpSecret(secret)) return null;
  field.value = '';
  return secret;
}

function RevokeButton({ label, revoke }: { label: string; revoke: () => void }) {
  const { t } = useTranslation();
  const [review, setReview] = useState(false);
  if (!review) return <Button type="button" size="sm" variant="ghost" onClick={() => setReview(true)}>{label}</Button>;
  return <>
    <Button type="button" size="sm" variant="error" onClick={() => { setReview(false); revoke(); }}>
      {t('settings.server.access.confirm')} · {label}
    </Button>
    <Button type="button" size="sm" variant="ghost" onClick={() => setReview(false)}>{t('common.cancel')}</Button>
  </>;
}

function SecretForm({ name, busy, save, close }: {
  name: string; busy: boolean; save: (secret: string) => Promise<boolean>; close: () => void;
}) {
  const { t } = useTranslation();
  const field = useRef<HTMLInputElement>(null);
  const [invalid, setInvalid] = useState(false);
  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const secret = takeSecret(field.current);
    setInvalid(!secret);
    if (secret) void save(secret).then(saved => { if (saved) close(); });
  }
  return <form className="space-y-2" onSubmit={submit}>
    <label className="block">{t('settings.server.mcp.newSecret')} · <bdi>{name}</bdi>
      <PrivateSecretInput ref={field} error={invalid} aria-invalid={invalid} disabled={busy} />
    </label>
    {invalid && <p role="alert">{t('settings.server.mcp.invalid.secret')}</p>}
    <div className="flex flex-wrap gap-2">
      <Button type="submit" size="sm" disabled={busy}>{t('settings.server.access.save')}</Button>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={close}>{t('common.cancel')}</Button>
    </div>
  </form>;
}

function ConnectionRow({ service, connection, connections, busy }: {
  service: ServerMcp; connection: McpConnection; connections: readonly McpConnection[]; busy: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const { connection_id: id, state, declaration } = connection;
  const keyless = declaration?.delivery.kind === 'none';
  const account = declaration?.delivery.kind === 'account';
  const duplicate = declaration && state === 'active'
    && connections.some(item => item !== connection && item.state === 'active' && servesMcp(item, declaration));
  return <li className="space-y-2 break-all border-t border-border pt-2">
    <strong><bdi>{declaration?.server ?? id}</bdi> · {t(`settings.server.access.${state}`)}</strong>
    {declaration ? <>
      <p dir="ltr">{declaration.destination}</p>
      <p>{t('settings.server.mcp.tools')} · <bdi className="font-mono">{declaration.read_tools.join(', ') || '—'}</bdi></p>
    </> : <p>{t('settings.server.mcp.incomplete')}</p>}
    {duplicate && <p role="alert">{t('settings.server.mcp.duplicate')}</p>}
    {open && declaration?.secret_name ? <SecretForm name={declaration.secret_name} busy={busy} close={() => setOpen(false)}
      save={secret => service.setSecret(id, secret)} />
      : <fieldset disabled={busy} className="flex flex-wrap gap-2">
        {declaration && !(keyless && state === 'active') && <Button type="button" size="sm"
          onClick={() => { if (keyless) void service.setSecret(id, null); else if (account) void service.connectAccount(declaration); else setOpen(true); }}>
          {t(account ? 'settings.server.mcp.authorize' : state === 'active' ? 'settings.server.access.renew' : 'settings.server.access.connect')}
        </Button>}
        {state !== 'revoked' && <RevokeButton key={connection.generation} label={t('settings.server.access.revoke')}
          revoke={() => void service.revoke(id)} />}
      </fieldset>}
  </li>;
}

type Invalid = 'header' | 'readOnly' | 'secret';

/** The archive fixes the address, the secret name and the tools. The person only
 * checks them, adjusts the header if needed and types the secret. */
function DeclarationForm({ service, declared, connections, busy, close }: {
  service: ServerMcp; declared: McpDeclaration; connections: readonly McpConnection[]; busy: boolean; close: () => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  // Another version of the system may still need the tools allowed before.
  const known = connections.filter(item => servesMcp(item, declared)).sort((a, b) => Number(b.state === 'active') - Number(a.state === 'active'))[0]?.declaration;
  const start = known?.delivery ?? declared.delivery;
  const keyless = declared.delivery.kind === 'none';
  const [kind, setKind] = useState(start.kind);
  const account = kind === 'account';
  const typed = !keyless && !account;
  const [header, setHeader] = useState(start.kind === 'header' ? start.name : '');
  const [legacy, setLegacy] = useState(known?.protocol === 'legacy');
  const [readOnly, setReadOnly] = useState(false);
  const [invalid, setInvalid] = useState<Invalid[]>([]);
  const tools = [...new Set([...declared.read_tools, ...known?.read_tools ?? []])].sort();
  const described = (name: Invalid) => ({ 'aria-invalid': invalid.includes(name),
    'aria-describedby': invalid.includes(name) ? `${id}-${name}` : undefined });
  const error = (name: Invalid) => invalid.includes(name)
    && <p role="alert" id={`${id}-${name}`}>{t(`settings.server.mcp.invalid.${name}`)}</p>;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const name = header.trim();
    const wrong: Invalid[] = [];
    if (kind === 'header' && !validMcpHeader(name)) wrong.push('header');
    if (!readOnly) wrong.push('readOnly');
    if (typed && !validMcpSecret(field.current?.value.trim() ?? '')) wrong.push('secret');
    setInvalid(wrong);
    if (wrong.length) return;
    const wanted = { ...declared, read_tools: tools, protocol: legacy ? 'legacy' as const : 'auto' as const };
    if (account) {
      void service.connectAccount({ ...wanted, delivery: { kind } }).then(saved => { if (saved) close(); });
      return;
    }
    const secret = typed ? takeSecret(field.current) : null;
    if (typed && !secret) return;
    void service.connect({ ...wanted, delivery: keyless ? { kind: 'none' } : kind === 'header' ? { kind, name } : { kind: 'bearer' } }, secret).then(saved => { if (saved) close(); });
  }

  return <form className="space-y-2" onSubmit={submit}>
    <p className="break-all" dir="ltr">{declared.destination}</p>
    {keyless ? <p>{t('settings.server.mcp.keyless')}</p> : <><Select label={t('settings.server.mcp.delivery')} value={kind} disabled={busy}
      onChange={event => setKind(event.target.value as typeof kind)}>
      <option value="bearer">{t('settings.server.mcp.bearer')}</option>
      <option value="header">{t('settings.server.mcp.header')}</option>
      {service.authorizesAccounts() && <option value="account">{t('settings.server.mcp.account')}</option>}
    </Select>
    {kind === 'header' && <label className="block">{t('settings.server.mcp.headerName')}
      <Input dir="ltr" value={header} autoCapitalize="none" autoComplete="off" spellCheck={false} disabled={busy}
        error={invalid.includes('header')} {...described('header')} onChange={event => setHeader(event.target.value)} />
    </label>}
    {kind === 'header' && error('header')}
    {account ? <p>{t('settings.server.mcp.accountHelp')}</p> : <>
      <label className="block">{t('settings.server.access.secret')} · <bdi>{declared.secret_name}</bdi>
        <PrivateSecretInput ref={field} disabled={busy} error={invalid.includes('secret')} {...described('secret')} />
      </label>
      {error('secret')}
    </>}</>}
    <p className="break-all">{t('settings.server.mcp.tools')} · <bdi className="font-mono">{tools.join(', ')}</bdi></p>
    <label className="flex items-center gap-2">
      <input type="checkbox" checked={readOnly} disabled={busy} {...described('readOnly')} onChange={event => setReadOnly(event.target.checked)} />
      {t('settings.server.mcp.readOnly')}
    </label>
    {error('readOnly')}
    <label className="flex items-center gap-2">
      <input type="checkbox" checked={legacy} disabled={busy} onChange={event => setLegacy(event.target.checked)} />
      {t('settings.server.mcp.legacy')}
    </label>
    <div className="flex flex-wrap gap-2">
      <Button type="submit" size="sm" disabled={busy}>{t(account ? 'settings.server.mcp.authorize' : keyless ? 'settings.server.access.connect' : 'settings.server.access.save')}</Button>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={close}>{t('common.cancel')}</Button>
    </div>
  </form>;
}

const versionId = ({ blueprintId, number }: VersionKey) => `${blueprintId}@${number}`;

function ServicePicker({ service, source, version, connections, busy, close }: {
  service: ServerMcp; source: McpPublicationSource; version?: VersionKey;
  connections: readonly McpConnection[]; busy: boolean; close: () => void;
}) {
  const { t } = useTranslation();
  const [systems, setSystems] = useState<McpSystem[] | null>(null);
  const [selected, setSelected] = useState<VersionKey | null>(version ?? null);
  const [services, setServices] = useState<McpService[] | null>(null);
  const [server, setServer] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (version) return;
    let active = true;
    source.systems().then(found => { if (active) setSystems(found); }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [source, version]);
  useEffect(() => {
    if (!selected) return;
    let active = true;
    source.services(selected).then(found => {
      if (!active) return;
      setServices(found);
      if (found.length === 1) setServer(found[0].server);
    }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [source, selected]);

  function choose(id: string) {
    setSelected(systems?.find(item => versionId(item.version) === id)?.version ?? null);
    setServices(null);
    setServer(null);
    setFailed(false);
  }
  const chosen = services?.find(item => item.server === server);
  const waiting = !failed && (selected ? !services : !version && !systems);
  return <div className="space-y-2 border-t border-border pt-2">
    {systems && systems.length > 0 && <Select label={t('settings.server.mcp.system')} disabled={busy}
      value={selected ? versionId(selected) : ''} onChange={event => choose(event.target.value)}>
      <option value="">{t('settings.server.mcp.choose')}</option>
      {systems.map(item => <option key={versionId(item.version)} value={versionId(item.version)}>{item.name} · v{item.version.number}</option>)}
    </Select>}
    {systems?.length === 0 && <p>{t('settings.server.mcp.noSystem')}</p>}
    {waiting && <p role="status">{t('settings.server.mcp.loading')}</p>}
    {failed && <p role="alert">{t('settings.server.mcp.sourceFailed')}</p>}
    {services?.length === 0 && <p>{t('settings.server.mcp.noService')}</p>}
    {services && services.length > 0 && <Select label={t('settings.server.mcp.service')} disabled={busy}
      value={server ?? ''} onChange={event => setServer(event.target.value || null)}>
      <option value="">{t('settings.server.mcp.choose')}</option>
      {services.map(item => <option key={item.server} value={item.server}>{item.server}</option>)}
    </Select>}
    {chosen?.issue && <p role="alert">{t(`settings.server.mcp.issue.${chosen.issue}`)}</p>}
    {chosen?.declaration ? <DeclarationForm key={`${versionId(selected!)}/${chosen.server}`} service={service} declared={chosen.declaration}
      connections={connections} busy={busy} close={close} />
      : <Button type="button" size="sm" variant="ghost" onClick={close}>{t('common.cancel')}</Button>}
  </div>;
}

/** `version` limits the additions to one version, for a publication. */
export function ServerMcpSection({ service, version }: { service: ServerMcp; version?: VersionKey }) {
  const { t } = useTranslation();
  const { connections, busy, authorizing, notice } = useSyncExternalStore(service.subscribe, service.snapshot);
  const [adding, setAdding] = useState(false);
  const blocked = service.blocked();
  const source = service.publications;
  useEffect(() => {
    if (!blocked && !service.snapshot().connections) void service.refresh();
  }, [blocked, service]);

  const title = t('settings.server.mcp.title');
  if (blocked) return <section aria-label={title} className="space-y-2 border-t border-border pt-3">
    <h4 className="font-medium">{title}</h4>
    <p>{t(`settings.server.mcp.${blocked}`)}</p>
  </section>;
  return <section aria-label={title} aria-busy={busy} className="space-y-3 border-t border-border pt-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h4 className="font-medium">{title}</h4>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void service.refresh()}>{t('settings.server.refresh')}</Button>
    </div>
    <p className="text-muted-foreground">{t('settings.server.mcp.privacy')}</p>
    {!service.usableByAgents() && <p>{t('settings.server.mcp.agentsUnavailable')}</p>}
    {notice && <p role={notice === 'saved' ? 'status' : 'alert'}>{t(`settings.server.mcp.notice.${notice}`)}</p>}
    {authorizing && <div role="status" className="flex flex-wrap items-center gap-2">
      <span>{t('settings.server.mcp.authorizing')}</span>
      <Button type="button" size="sm" variant="ghost" onClick={service.cancelAccount}>{t('common.cancel')}</Button>
    </div>}
    {!connections && busy && <p role="status">{t('settings.server.mcp.reading')}</p>}
    {connections && <>
      {connections.length === 0 && <p>{t('settings.server.mcp.empty')}</p>}
      {connections.length > 0 && <ul className="space-y-3">{connections.map(connection =>
        <ConnectionRow key={connection.connection_id} service={service} connection={connection} connections={connections} busy={busy} />)}</ul>}
      {source && (adding ? <ServicePicker service={service} source={source} version={version} connections={connections} busy={busy} close={() => setAdding(false)} />
        : <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => setAdding(true)}>{t('settings.server.mcp.add')}</Button>)}
    </>}
  </section>;
}
