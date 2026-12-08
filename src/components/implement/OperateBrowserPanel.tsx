import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { openExternalUrl } from '../../services/externalUrlOpener';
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
    <form className="flex items-center gap-1 border-b border-border p-2" onSubmit={event => {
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
      <Input type="text" inputMode="url" aria-label={t('implement.operatePanel.address')}
        placeholder="https://…" value={address} onChange={event => { setAddress(event.target.value); setError(null); }}
        className="h-7 min-w-0 flex-1 text-xs" autoComplete="off" spellCheck={false} aria-invalid={Boolean(error)} />
      <PanelHeaderIconButton icon="arrow-up-right" label={t('implement.operatePanel.loadPage')} onClick={event => event.currentTarget.form?.requestSubmit()} />
      <PanelHeaderIconButton icon="refresh-cw" label={t('common.refresh')} disabled={!page} onClick={() => setRevision(value => value + 1)} />
      <PanelHeaderIconButton icon="external-link" label={t('implement.operatePanel.openExternal')} disabled={!page} onClick={() => {
        if (page) void openExternalUrl(page).catch(() => setError(t('implement.operatePanel.readFailed')));
      }} />
    </form>
    {error && <p role="alert" className="px-3 py-2 text-xs text-destructive">{error}</p>}
    {page ? <iframe key={revision} src={page} title={t('implement.operatePanel.browser')}
      sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer" className="min-h-0 flex-1 border-0 bg-background" />
      : <p className="px-4 py-5 text-xs text-muted-foreground">{t('implement.operatePanel.browserEmpty')}</p>}
  </>;
}
