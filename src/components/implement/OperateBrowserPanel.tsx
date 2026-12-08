import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { openExternalUrl } from '../../services/externalUrlOpener';
import { Icon } from '../ui/Icon';
import { Input } from '../ui/Input';
import { PanelHeaderIconButton } from '../ui/PanelHeaderIconButton';

function parseBrowserAddress(value: string) {
  const input = value.trim();
  if (!input || /\s/.test(input)) return null;
  try {
    const localAddress = /^(localhost|127\.0\.0\.1)(?=[:/?#]|$)/i.test(input);
    const url = new URL(localAddress ? `http://${input}` :
      input.includes('://') ? input : `https://${input}`);
    const local = ['localhost', '127.0.0.1'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

export default function OperateBrowserPanel({ initialUrl, onNavigate }: { initialUrl?: string; onNavigate: (url: string) => void }) {
  const { t } = useTranslation();
  const [address, setAddress] = useState(initialUrl ?? '');
  const [page, setPage] = useState<string | null>(initialUrl ?? null);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState<string | null>(null);

  return <>
    <form className="flex items-center gap-1 border-b border-border px-2 py-1.5" onSubmit={event => {
      event.preventDefault();
      const url = parseBrowserAddress(address);
      if (!url) {
        setError(t('implement.operatePanel.invalidAddress'));
        return;
      }
      setError(null);
      setAddress(url);
      setPage(url);
      onNavigate(url);
      setRevision(value => value + 1);
    }}>
      <div className="relative min-w-0 flex-1">
        <Icon name="globe" size={13} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground" />
        <Input type="text" inputMode="url" aria-label={t('implement.operatePanel.address')}
          placeholder="https://…" value={address} onChange={event => { setAddress(event.target.value); setError(null); }}
          className="h-8 w-full pl-7 pr-9 text-xs" autoComplete="off" spellCheck={false} aria-invalid={Boolean(error)} />
        <PanelHeaderIconButton icon="chevron-right" label={t('implement.operatePanel.loadPage')}
          className="absolute right-0.5 top-1/2 -translate-y-1/2 border-transparent bg-transparent"
          onClick={event => event.currentTarget.form?.requestSubmit()} />
      </div>
      <PanelHeaderIconButton icon="refresh-cw" label={t('common.refresh')} disabled={!page} className="border-transparent bg-transparent" onClick={() => setRevision(value => value + 1)} />
      <PanelHeaderIconButton icon="external-link" label={t('implement.operatePanel.openExternal')} disabled={!page} className="border-transparent bg-transparent" onClick={() => {
        if (page) void openExternalUrl(page).catch(() => setError(t('implement.operatePanel.readFailed')));
      }} />
    </form>
    {error && <p role="alert" className="px-3 py-2 text-xs text-destructive">{error}</p>}
    {page ? <iframe key={revision} src={page} title={t('implement.operatePanel.browser')}
      sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer" className="min-h-0 flex-1 border-0 bg-background" />
      : <div className="grid min-h-0 flex-1 place-items-center overflow-auto p-5">
        <div className="flex max-w-48 flex-col items-center gap-3 text-center text-xs leading-relaxed text-muted-foreground">
          <span className="grid size-10 place-items-center rounded-xl border border-border bg-muted/25"><Icon name="globe" size={18} /></span>
          <p>{t('implement.operatePanel.browserEmpty')}</p>
        </div>
      </div>}
  </>;
}
