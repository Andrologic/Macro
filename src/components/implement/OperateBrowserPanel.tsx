import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from 'zustand';
import { openExternalUrl } from '../../services/externalUrlOpener';
import { isLocalPreview, parseBrowserAddress } from '../../services/operateBrowserAddress';
import type { OperateBrowserSession } from '../../services/operateBrowserSession';
import { openOperateBrowserInChrome, type BrowserProfile } from '../../services/tauriIpc';
import { Icon } from '../ui/Icon';
import { Input } from '../ui/Input';
import { PanelHeaderIconButton } from '../ui/PanelHeaderIconButton';
import { SidebarMenu, type SidebarMenuPosition } from '../ui/SidebarMenu';
import OperateBrowserViewport, { ViewportControls } from './OperateBrowserViewport';
import OperateChromePanel from './OperateChromePanel';
import LocalPreviewTools from './LocalPreviewTools';
import OperateBrowserProfiles from './OperateBrowserProfiles';

const button = 'size-6 border-transparent bg-transparent disabled:border-transparent disabled:bg-transparent';
const menuItem = 'flex w-full items-center gap-2 rounded-md p-2 text-left text-xs hover:bg-accent focus-visible:bg-accent disabled:opacity-50';

function FindBar({ session, close }: { session: OperateBrowserSession; close: () => void }) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [message, setMessage] = useState('');
  const find = (backwards: boolean) => {
    if (!query) return;
    void session.find(query, backwards).then(found => setMessage(found ? '' : t('common.noResults')))
      .catch(() => setMessage(t('implement.operatePanel.findUnavailable')));
  };
  return <form className="flex flex-wrap items-center gap-1 border-b border-border px-2 py-1"
    onSubmit={event => { event.preventDefault(); find(false); }}>
    <Input autoFocus value={query} aria-label={t('implement.operatePanel.find')} maxLength={500}
      placeholder={t('implement.operatePanel.find')} className="h-7 min-w-16 flex-1 text-xs"
      onKeyDown={event => {
        if (event.key === 'Enter' && event.shiftKey) { event.preventDefault(); find(true); }
      }}
      onChange={event => { setQuery(event.target.value); setMessage(''); }} />
    <PanelHeaderIconButton className={button} icon="arrow-up" label={t('common.previous')} disabled={!query} onClick={() => find(true)} />
    <PanelHeaderIconButton className={button} icon="arrow-down" label={t('common.next')} disabled={!query} onClick={() => find(false)} />
    <PanelHeaderIconButton className={button} icon="x" label={t('common.close')} onClick={close} />
    {message && <span role="status" className="w-full text-xs text-muted-foreground">{message}</span>}
  </form>;
}

export default function OperateBrowserPanel({ task, taskTitle, session, active, onNewTab }: {
  /** Task whose message draft can receive page excerpts. */
  task?: string;
  taskTitle: string;
  session: OperateBrowserSession;
  active: boolean;
  onNewTab: (url?: string, profile?: BrowserProfile) => void;
}) {
  const { t } = useTranslation();
  const { location, target, phase, issue, popup, canGoBack, canGoForward, format, zoom, profile, detached } = useStore(session.state);
  const input = useRef<HTMLInputElement>(null);
  const options = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<SidebarMenuPosition | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [finding, setFinding] = useState(false);
  const [viewport, setViewport] = useState(false);
  const [chromeLink, setChromeLink] = useState(false);
  const [profiles, setProfiles] = useState(false);
  const [error, setError] = useState<'' | 'invalidAddress' | 'copyFailed' | 'chromeMissing' | 'browserLoadFailed'>('');
  const [copied, setCopied] = useState(false);
  const [suspending, setSuspending] = useState(false);
  const address = editing ?? (target || location);
  const url = parseBrowserAddress(address, true);
  const loading = phase === 'loading';
  const empty = phase === 'empty';
  const suspended = phase === 'suspended';
  const issueText = {
    window: t('implement.operatePanel.windowFailed'),
    failed: t('implement.operatePanel.browserLoadFailed'), timeout: t('implement.operatePanel.timeout'),
    blocked: t('implement.operatePanel.blocked'), download: t('implement.operatePanel.download'),
  };
  useEffect(() => {
    if (!active || !detached) return;
    const status = () => { if (!document.hidden) void session.navigate('status'); };
    status();
    const timer = window.setInterval(status, 1500);
    return () => window.clearInterval(timer);
  }, [active, detached, session]);
  const submit = () => {
    if (!url) { setError('invalidAddress'); return; }
    setError('');
    setEditing(null);
    setSuspending(false);
    session.load(url);
  };
  const refresh = () => { setError(''); setEditing(null); session.refresh(); };
  const external = (chrome: boolean, value = url) => {
    setMenu(null);
    if (!value) return;
    setError('');
    if (!session.native) { window.open(value, '_blank', 'noopener,noreferrer'); return; }
    void (chrome ? openOperateBrowserInChrome(value) : openExternalUrl(value))
      .catch(() => setError(chrome ? 'chromeMissing' : 'browserLoadFailed'));
  };
  const copy = async () => {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch { setError('copyFailed'); }
  };
  const history = (back: boolean) => {
    setEditing(null);
    setError('');
    void session.navigate(back ? 'back' : 'forward');
  };
  const shortcuts = (event: KeyboardEvent) => {
    const key = event.key.toLowerCase();
    const mod = event.ctrlKey || event.metaKey;
    if (mod && key === 'l') { input.current?.focus(); input.current?.select(); }
    else if (mod && key === 'r' && !empty) refresh();
    else if (mod && key === 'f' && session.native && !empty && !suspended) setFinding(true);
    else if (event.altKey && key === 'arrowleft' && canGoBack) history(true);
    else if (event.altKey && key === 'arrowright' && canGoForward) history(false);
    else if (key === 'escape' && finding) setFinding(false);
    else if (key === 'escape' && viewport) setViewport(false);
    else if (key === 'escape' && editing !== null) { setEditing(null); setError(''); }
    else if (key === 'escape' && loading) void session.navigate('stop');
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  return <div onKeyDown={shortcuts} className="[container-type:inline-size] flex min-h-0 min-w-0 flex-1 flex-col">
    <form className="flex shrink-0 flex-wrap items-center gap-0.5 border-b border-border px-1.5 py-1"
      onSubmit={event => { event.preventDefault(); submit(); }}>
      <PanelHeaderIconButton icon="chevron-left" className={button} label={t('implement.operatePanel.back')} disabled={!canGoBack} onClick={() => history(true)} />
      <PanelHeaderIconButton icon="chevron-right" className={button} label={t('implement.operatePanel.forward')} disabled={!canGoForward} onClick={() => history(false)} />
      <PanelHeaderIconButton icon={loading ? 'x' : 'refresh-cw'} className={button} disabled={empty}
        label={loading ? t('implement.operatePanel.stop') : t('common.refresh')}
        onClick={() => loading ? void session.navigate('stop') : refresh()} />
      <div className="relative order-first min-w-0 basis-full [@container(min-width:280px)]:order-none [@container(min-width:280px)]:flex-1">
        <Input ref={input} type="text" inputMode="url" aria-label={t('implement.operatePanel.address')}
          placeholder="https://…" value={address} onChange={event => { setEditing(event.target.value); setError(''); }}
          className="h-7 w-full pl-2 pr-7 text-xs" autoComplete="off" spellCheck={false} aria-invalid={Boolean(error && !url)} />
        <PanelHeaderIconButton icon="chevron-right" label={t('implement.operatePanel.loadPage')}
          className={button + ' absolute right-0.5 top-1/2 -translate-y-1/2'} onClick={submit} />
      </div>
      <PanelHeaderIconButton icon={copied ? 'check' : 'copy'} label={t('implement.operatePanel.copyAddress')} disabled={!url}
        className={button + ' ml-auto'} onClick={() => void copy()} />
      <PanelHeaderIconButton icon="external-link" label={t('implement.operatePanel.openExternal')} disabled={!url}
        className={button} onClick={() => external(false)} />
      {!detached && <PanelHeaderIconButton icon="layout-template" className={button} pressed={viewport || format !== 'fit' || zoom !== 1}
        label={t('implement.operatePanel.viewport')} aria-expanded={viewport} onClick={() => setViewport(!viewport)} />}
      {session.native && <PanelHeaderIconButton ref={options} icon="more-horizontal" label={t('implement.operatePanel.options')}
        aria-haspopup="menu" aria-expanded={Boolean(menu)} className={button} onClick={event => {
          const rect = event.currentTarget.getBoundingClientRect();
          setMenu(menu ? null : { left: rect.right, top: rect.bottom + 5, alignRight: true });
        }} />}
    </form>
    {active && menu && <SidebarMenu position={menu} triggerRef={options} onClose={() => setMenu(null)}
      className="w-56" aria-label={t('implement.operatePanel.options')}>
      <button type="button" className={menuItem} role="menuitem" disabled={!url} onClick={() => external(true)}>
        <Icon name="external-link" size={14} />{t('implement.operatePanel.chrome')}
      </button>
      {task && <button type="button" className={menuItem} role="menuitem" onClick={() => { setMenu(null); setChromeLink(true); }}>
        <Icon name="globe" size={14} />{t('implement.operatePanel.chromeLink')}
      </button>}
      <button type="button" className={menuItem} role="menuitem" onClick={() => { setMenu(null); setProfiles(true); }}>
        <Icon name="user" size={14} />{t('implement.operatePanel.profiles')}
      </button>
      <button type="button" className={menuItem} role="menuitem" disabled={!detached && phase !== 'ready'}
        onClick={() => { setMenu(null); session.setDetached(!detached); }}>
        <Icon name={detached ? 'minimize' : 'arrow-up-right'} size={14} />
        {t(detached ? 'implement.operatePanel.attach' : 'implement.operatePanel.detach')}
      </button>
      <button type="button" className={menuItem} role="menuitem" disabled={empty || suspended} onClick={() => { setMenu(null); setFinding(true); }}>
        <Icon name="search" size={14} />{t('implement.operatePanel.find')}
      </button>
      <button type="button" className={menuItem} role="menuitem" disabled={empty || suspended} onClick={() => { setMenu(null); setSuspending(true); }}>
        <Icon name="pause" size={14} />{t('implement.operatePanel.suspend')}
      </button>
    </SidebarMenu>}
    {session.native && (profile || empty) && <button type="button" className="flex items-center gap-1.5 border-b border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent"
      onClick={() => setProfiles(true)}>
      <Icon name={profile ? 'user' : 'shield'} size={13} className="shrink-0" />
      <span className="truncate">{profile ? t('implement.operatePanel.activeProfile', { name: profile.name }) : t('implement.operatePanel.temporary')}</span>
      <span className="ml-auto shrink-0 text-primary">{t('implement.operatePanel.profiles')}</span>
    </button>}
    {active && profiles && <OperateBrowserProfiles current={profile} newTab={!empty} close={() => setProfiles(false)}
      select={next => {
        setProfiles(false);
        if (!session.selectProfile(next)) onNewTab(undefined, next ?? undefined);
      }} />}
    {!detached && viewport && <ViewportControls session={session} close={() => setViewport(false)} />}
    {session.native && !detached && !profile && active && phase === 'ready' && location && isLocalPreview(new URL(location)) &&
      <LocalPreviewTools key={location} session={session} location={location} task={task} />}
    {session.native && task !== undefined && chromeLink && active && <OperateChromePanel task={task} taskTitle={taskTitle} label={session.label} close={() => setChromeLink(false)} />}
    {finding && !suspended && !empty && <FindBar session={session} close={() => setFinding(false)} />}
    {suspending && <div className="flex flex-wrap items-center justify-end gap-2 border-b border-border p-2 text-xs">
      <span className="mr-auto">{t('implement.operatePanel.suspendWarning')}</span>
      <button onClick={() => setSuspending(false)}>{t('common.cancel')}</button>
      <button className="text-destructive" onClick={() => { setSuspending(false); session.suspend(); }}>{t('implement.operatePanel.suspend')}</button>
    </div>}
    {(error || issue) && <div role="alert" className="flex flex-wrap items-center gap-2 border-b border-border p-2 text-xs">
      <span className="mr-auto text-destructive">{error ? t(`implement.operatePanel.${error}`) : issue && issueText[issue]}</span>
      {error === 'chromeMissing' && url && <button type="button" className="text-primary hover:underline"
        onClick={() => external(false)}>{t('implement.operatePanel.openDefaultBrowser')}</button>}
      {phase === 'failed' && <button className="text-primary" onClick={refresh}>{t('common.retry')}</button>}
      <PanelHeaderIconButton icon="x" className={button} label={t('common.close')}
        onClick={() => { setError(''); session.state.setState({ issue: null }); }} />
    </div>}
    {popup && <div className="flex flex-wrap items-center gap-2 border-b border-border p-2 text-xs">
      <span className="min-w-0 truncate" title={popup}>{t('implement.operatePanel.popup', { host: new URL(popup).host })}</span>
      <button className="text-primary" onClick={() => { session.state.setState({ popup: null }); onNewTab(popup, profile ?? undefined); }}>{t('implement.operatePanel.addTab')}</button>
      <PanelHeaderIconButton icon="x" className={button} label={t('common.close')} onClick={() => session.state.setState({ popup: null })} />
    </div>}
    {detached ? <div className="grid min-h-0 flex-1 place-items-center overflow-auto p-4">
      <div className="flex max-w-60 flex-col items-center gap-3 text-center text-xs leading-relaxed">
        <Icon name="arrow-up-right" size={20} className="text-muted-foreground" />
        <p className="text-muted-foreground">{t('implement.operatePanel.detachedHint')}</p>
        <button type="button" className="rounded-md border border-border px-3 py-1 hover:bg-accent"
          onClick={() => void session.focusWindow()}>{t('implement.operatePanel.focusWindow')}</button>
        <button type="button" className="text-primary hover:underline"
          onClick={() => session.setDetached(false)}>{t('implement.operatePanel.attach')}</button>
      </div>
    </div> : empty || suspended ? <div className="grid min-h-0 flex-1 place-items-center overflow-auto p-4">
      <div className="flex max-w-56 flex-col items-center gap-3 text-center text-xs leading-relaxed text-muted-foreground">
        <Icon name={suspended ? 'pause' : 'globe'} size={20} />
        <p>{t(suspended ? 'implement.operatePanel.suspended' : 'implement.operatePanel.browserEmpty')}</p>
        {suspended && <button className="text-primary" onClick={refresh}>{t('implement.operatePanel.resume')}</button>}
        {session.native && !chromeLink && <>
          <p>{t('implement.operatePanel.chromeHint')}</p>
          <button type="button" disabled={!url} className="rounded-md border border-border px-3 py-1 text-foreground hover:bg-accent disabled:opacity-50"
            onClick={() => external(true)}>{t('implement.operatePanel.chrome')}</button>
          {task && <button type="button" className="text-primary hover:underline" onClick={() => setChromeLink(true)}>{t('implement.operatePanel.chromeLink')}</button>}
        </>}
      </div>
    </div> : <>
        {!session.native && <p className="border-b border-border px-3 py-1.5 text-xs text-muted-foreground">{t('implement.operatePanel.browserPreviewHint')}</p>}
        <OperateBrowserViewport session={session} active={active} />
      </>}
  </div>;
}
