import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { manageBrowserProfiles, type BrowserProfile, type BrowserProfiles } from '../../services/tauriIpc';
import { isBrowserProfileSelected } from '../../stores/useOperateTabsStore';
import { Dialog } from '../ui/Dialog';
import { Icon } from '../ui/Icon';
import { Input } from '../ui/Input';
import { PanelHeaderIconButton } from '../ui/PanelHeaderIconButton';

export default function OperateBrowserProfiles({ current, newTab, close, select }: {
  current: BrowserProfile | null;
  newTab: boolean;
  close: () => void;
  select: (profile: BrowserProfile | null) => void;
}) {
  const { t } = useTranslation();
  const [catalog, setCatalog] = useState<BrowserProfiles>();
  const [name, setName] = useState('');
  const [deleting, setDeleting] = useState<BrowserProfile>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const title = t('implement.operatePanel.profiles');

  useEffect(() => {
    let open = true;
    void manageBrowserProfiles({ kind: 'list' }).then(
      result => { if (open) setCatalog(result); },
      () => { if (open) setFailed(true); },
    );
    return () => { open = false; };
  }, []);

  const change = async (profile?: BrowserProfile) => {
    if (busy) return;
    setFailed(false);
    setBusy(true);
    try {
      const result = await manageBrowserProfiles(profile
        ? { kind: 'delete', id: profile.id }
        : { kind: 'create', name: name.trim() });
      setCatalog(result);
      setName('');
      setDeleting(undefined);
    } catch { setFailed(true); }
    finally { setBusy(false); }
  };
  const entry = (profile: BrowserProfile | null) => {
    const active = profile?.id === current?.id;
    const inUse = profile && (catalog?.inUse.includes(profile.id) || isBrowserProfileSelected(profile.id));
    return <div key={profile?.id ?? 'temporary'} className="flex items-center gap-1">
      <button type="button" disabled={busy} className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left hover:bg-accent"
        onClick={() => select(profile)}>
        <Icon name={profile ? 'user' : 'shield'} size={15} className="shrink-0 text-muted-foreground" />
        <span className="truncate" dir="auto">{profile?.name ?? t('implement.operatePanel.temporary')}</span>
        {active && <Icon name="check" size={14} className="shrink-0 text-primary" />}
        {inUse && <span className="ml-auto shrink-0 text-muted-foreground">{t('implement.operatePanel.profileInUse')}</span>}
      </button>
      {profile && <PanelHeaderIconButton icon="trash" disabled={Boolean(inUse) || busy}
        label={t('implement.operatePanel.deleteProfile', { name: profile.name })}
        onClick={() => { setFailed(false); setDeleting(profile); }} />}
    </div>;
  };

  return <Dialog title={title} onClose={close}
    panelClassName="w-full max-w-md space-y-3 rounded-xl border border-border bg-card p-4 text-xs shadow-2xl">
    <div className="flex items-center justify-between gap-2">
      <strong className="text-sm">{title}</strong>
      <PanelHeaderIconButton icon="x" label={t('common.close')} onClick={close} />
    </div>
    {deleting ? <>
      <p className="break-words leading-relaxed">{t('implement.operatePanel.profileErase', { name: deleting.name })}</p>
      <div className="flex items-center justify-end gap-3">
        <button type="button" disabled={busy} onClick={() => { setDeleting(undefined); setFailed(false); }}>{t('common.cancel')}</button>
        <button type="button" disabled={busy} onClick={() => void change(deleting)}
          className="rounded bg-destructive px-3 py-1.5 text-destructive-foreground">{t('common.delete')}</button>
      </div>
    </> : <>
      <p className="leading-relaxed text-muted-foreground">{t('implement.operatePanel.profileInfo')}</p>
      {newTab && <p>{t('implement.operatePanel.profileNewTab')}</p>}
      <div className="max-h-[40vh] overflow-y-auto rounded-lg border border-border p-1">
        {entry(null)}
        {catalog?.profiles.map(entry)}
        {!catalog && !failed && <p className="p-2 text-muted-foreground">{t('common.loading')}</p>}
      </div>
      {catalog && !catalog.supported && <p>{t('implement.operatePanel.profilesUnsupported')}</p>}
      {catalog?.supported && <form className="flex items-center gap-2" onSubmit={event => {
        event.preventDefault();
        if (name.trim()) void change();
      }}>
        <Input className="h-8 min-w-0 flex-1 text-xs" value={name} onChange={event => setName(event.target.value)}
          disabled={busy} maxLength={40} placeholder={t('implement.operatePanel.profileName')} aria-label={t('implement.operatePanel.profileName')} />
        <button type="submit" disabled={busy || !name.trim()} className="rounded-md bg-primary px-3 py-2 text-primary-foreground disabled:opacity-50">
          {t('implement.operatePanel.createProfile')}
        </button>
      </form>}
    </>}
    {failed && <p role="alert" className="text-destructive">{t('implement.operatePanel.profilesFailed')}</p>}
  </Dialog>;
}
