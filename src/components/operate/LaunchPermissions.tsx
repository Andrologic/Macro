import type { Deployment } from '../../services/operateServerInbox';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';

const capabilities = ['models', 'remote_mcp', 'private_files', 'custom_scripts', 'local_network', 'browser_automation'];

export function LaunchPermissions({ context }: { context?: Deployment['launchContext'] }) {
  const { t } = useAgsdlTranslation();
  const models = context?.models ?? [];
  const allowed = capabilities.filter(code => context?.capabilities.includes(code));
  return <>
    {!context && <p>{t('agsdl.inbox.server.consent.unavailable')}</p>}
    {models.length > 0 && <ul dir="ltr">
      {models.map(model => <li key={model}>{model}</li>)}
    </ul>}
    {allowed.length > 0 && <>
      <p className="pt-1 text-muted-foreground">{t('agsdl.inbox.server.consent.permissions')}</p>
      <ul className="list-disc pl-5">
        {allowed.map(code => <li key={code}>{t(`agsdl.inbox.server.consent.${code}`)}</li>)}
      </ul>
    </>}
  </>;
}
