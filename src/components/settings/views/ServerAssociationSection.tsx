import { createContext, useContext, useEffect, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import type { ServerAssociation } from '../../../services/macroPilot/serverAssociation';
import { Invitations, McpConnections } from './ServerAccessPanels';
import { ServerMcpContext, ServerMcpSection } from './ServerMcpSection';
import { ServerProvidersContext, ServerProvidersSection } from './ServerProvidersSection';
import { Button } from '../../ui/Button';

export const ServerAssociationContext = createContext<ServerAssociation | null>(null);

export function ServerAssociationSection({ service }: { service: ServerAssociation }) {
  const { t, i18n } = useTranslation();
  const state = useSyncExternalStore(service.subscribe, service.snapshot);
  const mcp = useContext(ServerMcpContext);
  const providers = useContext(ServerProvidersContext);
  const deadline = state.phase === 'review' ? state.offer.expires_at : state.phase === 'online' ? state.expires : null;
  useEffect(() => {
    if (!deadline) return;
    const timer = setTimeout(service.expire, service.remaining(deadline));
    return () => clearTimeout(timer);
  }, [deadline, service]);

  if (state.phase === 'cancelled') return null;
  const { phase } = state;
  const invitations = service.invitations();
  const machine = 'offer' in state ? state.offer.machine : null;
  const missing = service.missingPermission && (
    <p role={phase === 'restricted' ? undefined : 'alert'}>{t('settings.server.missingPermission')} <code dir="ltr">{service.missingPermission}</code></p>
  );
  return (
    <section aria-label="Macro Server" className="space-y-2 rounded-lg border border-border bg-card p-4 text-xs">
      <h3 className="text-sm font-medium">Macro Server</h3>
      {machine && (
        <div className="space-y-1 break-all">
          <strong><bdi>{machine.label}</bdi></strong>
          <p>{machine.platform} · {machine.architecture}</p>
        </div>
      )}
      <p role="status" className="text-muted-foreground">{t(`settings.server.${phase === 'unsupported' ? 'incompatible' : phase}`)}</p>
      {phase !== 'restricted' && missing}
      {service.lastRead && (phase === 'offline' || phase === 'stale') &&
        <p>{t('settings.server.lastRead')} {new Date(service.lastRead).toLocaleString(i18n.language)}</p>}
      {phase === 'review' && (
        <>
          <p>{t('settings.server.fingerprint')}
            <code className="block break-all" dir="ltr">{service.fingerprint}</code>
          </p>
          <p>{t('settings.server.until')} {new Date(state.offer.expires_at).toLocaleString(i18n.language)}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={service.confirm}>{t('settings.server.confirm')}</Button>
            <Button size="sm" variant="ghost" onClick={service.cancel}>{t('common.cancel')}</Button>
          </div>
        </>
      )}
      {(phase === 'ready' || phase === 'unavailable' || phase === 'incompatible') && <Button size="sm" onClick={service.open}>{t('settings.server.open')}</Button>}
      {phase === 'recover' && <Button size="sm" onClick={service.confirm}>{t('settings.server.retry')}</Button>}
      {phase === 'expired' && <code dir="ltr" className="block select-all">sudo macro-server-setup start</code>}
      {phase === 'online' && state.access.mcp && mcp?.instanceId !== state.instance && <McpConnections key={state.access.mcp.key} panel={state.access.mcp} />}
      {/* Stays mounted while the rights are read again, to keep an open form. */}
      {'instance' in state && phase !== 'denied' && phase !== 'restricted' && providers?.instanceId === state.instance
        && <ServerProvidersSection key={`providers-${state.instance}`} service={providers} />}
      {'instance' in state && phase !== 'denied' && phase !== 'restricted' && mcp?.instanceId === state.instance
        && <ServerMcpSection key={`mcp-${state.instance}`} service={mcp} />}
      {machine && <details className="text-muted-foreground">
        <summary className="cursor-pointer py-1">{t('settings.server.details')}</summary>
        {phase === 'restricted' && missing}
        <div className="space-y-1 break-all font-mono" dir="ltr">
          <p>{machine.machine_id}</p>
          {'instance' in state && <p>{state.offer.space.space_id} · {state.instance}</p>}
          {phase === 'online' && <ul>{state.capabilities.map(id => <li key={id}>{id}</li>)}</ul>}
        </div>
      </details>}
      {invitations && <Invitations key={`guests-${invitations.key}`} panel={invitations} />}
      {'instance' in state && <Button size="sm" variant="secondary" disabled={phase === 'refreshing'} onClick={service.refresh}>
        {t('settings.server.refresh')}
      </Button>}
    </section>
  );
}
