import type { OperateServerRow } from '../../services/operateServerInbox';
import { serverTarget, type ServerTarget } from '../../services/operateServerSelection';
import { useAgsdlTranslation } from '../agsdl/useAgsdlTranslation';
import { Icon } from '../ui/Icon';
import { OperateCardLines, OperateMeta, OperateTaskCard, operateBadgeClass } from './OperateRow';
import { operateReasonPresentation, operateRunPresentation, operateToneClass, serverControlMessage, serverScheduleStamp, type OperatePresentation } from './operateColumnModel';

export function OperateServerCard({ row, selected, open }: {
  row: OperateServerRow; selected: boolean; open(target: ServerTarget): void;
}) {
  const { t, i18n } = useAgsdlTranslation();
  const kind = row.kind === 'request' ? t(`agsdl.inbox.reason.${row.reason}`) : t(`agsdl.inbox.server.panel.${row.kind}`);
  const title = row.kind === 'request' ? row.title || t(`agsdl.inbox.untitled.${row.reason}`) : row.label;
  const version = row.kind !== 'receipt' && row.version !== undefined ? 'v' + row.version : '';
  const context = [row.serverLabel, kind].join(' · ');
  const control = row.kind === 'deployment' ? undefined : row.control;
  const message = serverControlMessage(control);
  const ready = row.kind === 'deployment' && row.state === 'active' && row.mandate === 'allowed';
  const next = row.kind === 'deployment' && row.schedule && row.departure === 'next'
    && serverScheduleStamp(row.schedule, i18n.resolvedLanguage, 'short');
  const last = row.kind === 'deployment' && row.lastResult && t(`agsdl.inbox.status.${row.lastResult}`);
  const status = message ? t(`agsdl.inbox.server.control.${message}`)
    : row.kind === 'run' ? t(`agsdl.inbox.status.${row.status}`)
    : row.kind === 'deployment' && row.launch?.unresolved ? t(`agsdl.inbox.server.launchStatus.${row.launch.state}`)
    : ready && row.activeRun ? t('agsdl.inbox.status.active')
    : ready && last ? last
    : row.kind === 'deployment' ? t(`agsdl.inbox.server.${row.state === 'suspended' ? 'suspended' : row.mandate}`)
    : row.kind === 'request' ? row.label : t('agsdl.inbox.server.checkReceipt');
  const date = 'startedAtMs' in row && row.startedAtMs !== undefined
    ? new Date(row.startedAtMs).toLocaleString(i18n.resolvedLanguage, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  const presentation: OperatePresentation = row.kind === 'request' ? operateReasonPresentation[row.reason]
    : row.kind === 'run' ? operateRunPresentation[row.status]
    : { icon: row.kind === 'deployment' ? 'server' : 'file-text', tone: 'primary' };
  const offline = row.offline && !row.refreshing && t('agsdl.inbox.server.offline');
  const description = [context, title, version, offline, status !== last && status, date,
    last && t('agsdl.inbox.server.panel.lastResult') + ' · ' + last,
    next && t('agsdl.inbox.server.next') + ' · ' + next,
  ].filter(Boolean).join(' · ');
  return <div data-operate-server={row.kind}>
    <OperateTaskCard selected={selected} openLabel={description} onOpen={() => open(serverTarget(row))}
      badge={<span className={`${operateBadgeClass} bg-muted ${operateToneClass[presentation.tone]}`}><Icon name={presentation.icon} size={16} /></span>}>
      <OperateCardLines context={context} title={title} markers={version && <span className="shrink-0">{version}</span>}
        meta={<OperateMeta word={offline || status} parts={[offline && status, date,
          next ? <span className="inline-flex items-center gap-1"><Icon name="clock" size={11} />{next}</span> : last !== status && last,
        ]} />} />
    </OperateTaskCard>
  </div>;
}
