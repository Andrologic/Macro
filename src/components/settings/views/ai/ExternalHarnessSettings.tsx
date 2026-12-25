import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleCheck, CircleDashed, CircleHelp, KeyRound, Minus, RefreshCw, TriangleAlert } from 'lucide-react';
import { aiExternalHarnessStatus, type ExternalHarness, type ExternalHarnessStatus } from '../../../../services/tauriIpc';
import { Button } from '../../../ui/Button';
import { SettingsSectionHeader } from '../../SettingsSectionHeader';

const harnesses = [
  { id: 'codex', name: 'Codex' },
  { id: 'claude-code', name: 'Claude Code' },
  { id: 'opencode', name: 'OpenCode' },
] as const satisfies readonly { id: ExternalHarness; name: string }[];

type Results = Partial<Record<ExternalHarness, ExternalHarnessStatus>>;

export function ExternalHarnessSettings() {
  const { t } = useTranslation();
  const [results, setResults] = useState<Results>({});
  const [revision, setRevision] = useState(0);
  const loading = harnesses.some(({ id }) => !results[id]);

  useEffect(() => {
    let active = true;
    for (const { id } of harnesses) {
      void aiExternalHarnessStatus(id)
        .catch((): ExternalHarnessStatus => ({ state: 'unknown' }))
        .then(status => {
          if (active) setResults(current => ({ ...current, [id]: status }));
        });
    }
    return () => { active = false; };
  }, [revision]);

  const states = {
    checking: [RefreshCw, t('providers.status.checking', 'Checking')],
    connected: [CircleCheck, t('providers.status.connected', 'Connected')],
    signedOut: [Minus, t('providers.connections.signedOut', 'Signed out')],
    apiKey: [KeyRound, t('providers.form.apiKeyLabel', 'API key')],
    configured: [CircleCheck, t('providers.status.configured', 'Configured')],
    needsAuth: [TriangleAlert, t('providers.connections.needsAuth', 'Sign in again')],
    unknown: [CircleHelp, t('providers.connections.unknown', 'Status unavailable')],
    notDetected: [CircleDashed, t('providers.connections.notDetected', 'Not detected')],
  } as const;

  return (
    <section className="space-y-2">
      <SettingsSectionHeader
        title={t('providers.connections.local', 'On this computer')}
        className="items-center"
        action={
          <Button
            size="sm"
            variant="ghost"
            disabled={loading}
            onClick={() => {
              setResults({});
              setRevision(current => current + 1);
            }}
            leftIcon={<RefreshCw aria-hidden="true" size={14} />}
          >
            {t('common.refresh', 'Refresh')}
          </Button>
        }
      />
      <ul className="settings-group" aria-live="polite" aria-busy={loading}>
        {harnesses.map(({ id, name }) => {
          const result = results[id];
          const [Icon, label] = states[result?.state ?? 'checking'];
          const accounts = result?.state === 'configured' ? result.integrations
            : result?.state === 'connected' && result.email ? [result.email] : [];
          return (
            <li key={id} className="settings-row min-h-14">
              <div className="min-w-0 flex-1 basis-36">
                <h4 className="text-sm font-medium">{name}</h4>
                {accounts.map(account => (
                  <p key={account} className="break-words text-xs text-muted-foreground">{account}</p>
                ))}
              </div>
              <span className="ml-auto inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                <Icon size={14} aria-hidden="true" className={result ? undefined : 'motion-safe:animate-spin'} />
                {label}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
