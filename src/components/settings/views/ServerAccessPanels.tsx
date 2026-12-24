import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AccessPanel, GuestAccess, InvitationPort, McpConnection, ServerAccess } from '../../../services/macroPilot/serverAccess';
import { Button } from '../../ui/Button';
import { Input } from '../../ui/Input';

type Change = () => Promise<void>;

// Only a fresh read can report the outcome. Never retry a write on refresh.
function useAccessList<T>(panel: AccessPanel<{ list(): Promise<readonly T[]> }>) {
  const [rows, setRows] = useState<readonly T[]>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const running = useRef(false);
  async function refresh(change?: Change) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setRows(undefined);
    setFailed(false);
    try {
      if (!panel.current()) throw new Error();
      if (change) await change();
      if (!panel.current()) throw new Error();
      const next = await panel.port.list();
      if (!panel.current()) throw new Error();
      setRows(next);
      return true;
    } catch {
      setFailed(true);
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  return { rows, busy, failed, refresh };
}

function ListHeader({ title, busy, failed, refresh }: {
  title: string; busy: boolean; failed: boolean; refresh: () => void;
}) {
  const { t } = useTranslation();
  return <>
    <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => refresh()}>
      {title} · {t('settings.server.refresh')}
    </Button>
    {failed && <p role="alert">{t('settings.server.access.failed')}</p>}
  </>;
}

export function Confirm({ label, confirm }: { label: string; confirm: () => Promise<unknown> }) {
  const { t } = useTranslation();
  const [review, setReview] = useState(false);
  return review ? <>
    <Button type="button" size="sm" variant="error" onClick={confirm}>{t('settings.server.access.confirm')} · {label}</Button>
    <Button type="button" size="sm" variant="ghost" onClick={() => setReview(false)}>{t('common.cancel')}</Button>
  </> : <Button type="button" size="sm" variant="ghost" onClick={() => setReview(true)}>{label}</Button>;
}

type McpPanel = NonNullable<ServerAccess['mcp']>;

function ConnectionRow({ row, panel, refresh }: {
  row: McpConnection; panel: McpPanel; refresh: (change: Change) => Promise<unknown>;
}) {
  const { t } = useTranslation();
  const { port } = panel;
  const inputs = useRef(new Map<string, HTMLInputElement>());
  const names = row.authentication === 'secret' ? row.secret_names : [];
  const valid = row.authentication === 'authorization' || (names.length > 0 && names.length <= 16
    && new Set(names).size === names.length && names.every(name => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)));
  const [editing, setEditing] = useState(false);
  function connect() {
    if (!valid || !panel.canConnect()) return;
    if (row.authentication === 'authorization') return refresh(() => port.connect(row));
    if (!editing) return setEditing(true);
    const secrets = Object.fromEntries(names.map(name => [name, inputs.current.get(name)?.value ?? '']));
    if (names.some(name => !secrets[name])) return;
    for (const field of inputs.current.values()) field.value = '';
    void refresh(() => port.connect(row, secrets));
  }
  return <div className="space-y-1 break-all border-t border-border pt-2">
    <strong><bdi>{row.connection_id}</bdi> · {t(`settings.server.access.${row.state}`)}</strong>
    <p dir="ltr">{row.destination}</p>
    <p>{t('settings.server.access.permissions')} · {row.permissions.join(', ')}</p>
    {row.pending ? <p role="status">{t('settings.server.access.pending')}</p> : <>
      {editing && panel.canConnect() && names.map(name => <label key={name} className="block">
        {t('settings.server.access.secret')} · <bdi>{name}</bdi>
        <Input type="password" autoComplete="new-password" spellCheck={false}
          ref={field => { if (field) inputs.current.set(name, field); else inputs.current.delete(name); }} />
      </label>)}
      <div className="flex flex-wrap gap-2">
        {valid && panel.canConnect() && <Button type="button" size="sm" onClick={connect}>
          {t(editing ? 'settings.server.access.save' : row.state === 'active' ? 'settings.server.access.renew' : 'settings.server.access.connect')}
        </Button>}
        {editing && panel.canConnect() ? <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>{t('common.cancel')}</Button>
          : row.state !== 'revoked' && row.generation > 0 && <Confirm label={t('settings.server.access.revoke')}
            confirm={() => refresh(() => port.revoke(row))} />}
      </div>
    </>}
  </div>;
}

export function McpConnections({ panel }: { panel: McpPanel }) {
  const { t } = useTranslation();
  const list = useAccessList<McpConnection>(panel);
  return <section className="space-y-2">
    <ListHeader title={t('settings.server.access.connections')} {...list} />
    {list.rows?.length === 0 && <p>{t('settings.server.access.empty')}</p>}
    {list.rows?.map(row => <ConnectionRow key={row.connection_id} row={row} panel={panel} refresh={list.refresh} />)}
  </section>;
}

export function Invitations({ panel }: { panel: AccessPanel<InvitationPort> }) {
  const { t, i18n } = useTranslation();
  const list = useAccessList<GuestAccess>(panel);
  const { invite } = panel.port;
  const [account, setAccount] = useState('');
  return <section className="space-y-2">
    <ListHeader title={t('settings.server.access.guests')} {...list} />
    {list.rows && <>
      {invite && <div className="flex items-center gap-2">
        <Input aria-label={t('settings.server.access.account')} placeholder={t('settings.server.access.account')}
          value={account} onChange={event => setAccount(event.target.value)} />
        <Button type="button" size="sm" disabled={!account.trim()} onClick={() => {
          void list.refresh(() => invite.call(panel.port, account.trim())).then(ok => {
            if (ok) setAccount('');
          });
        }}>{t('settings.server.access.invite')}</Button>
      </div>}
      {list.rows.map(({ account_id, state, expires_at, cancel, remove }) =>
        <div key={account_id} className="flex flex-wrap items-center gap-2 break-all border-t border-border pt-2">
          <bdi>{account_id}</bdi> · {t(`settings.server.access.${state}`)}
          {state === 'invited' && expires_at && <span>{t('settings.server.until')} {new Date(expires_at).toLocaleString(i18n.language)}</span>}
          {state === 'invited' && cancel && <Confirm label={t('settings.server.access.cancel')} confirm={() => list.refresh(cancel)} />}
          {state === 'active' && remove && <Confirm label={t('settings.server.access.remove')} confirm={() => list.refresh(remove)} />}
        </div>)}
    </>}
  </section>;
}
