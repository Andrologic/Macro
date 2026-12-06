import { edgeDetails } from '../../services/agsdl/blockDetails';
import type { ViewerEdge } from '../../services/agsdl/graphLayout';
import { useAgsdlTranslation } from './useAgsdlTranslation';

const transferKeys: Record<string, string> = {
  'message': 'message', 'resources.text · results': 'response', 'resources.result': 'result', 'resources.error': 'error', 'branches': 'results', 'Message': 'message', 'completion': 'response', 'data': 'result', 'members': 'results', 'error': 'error', 'current value': 'value',
  'resources.result ← text · text/plain': 'response', 'resources.result ← data · application/json': 'result',
  'resources.result ← members · application/json': 'results', 'resources.error ← error · application/json': 'error',
};

/** Hover preview of a connection: when it is taken and what it delivers, never its ends. */
export function WorkflowEdgePreview({ connection, sourceTitle, sourcePerformer }: { connection: ViewerEdge; sourceTitle: string; sourcePerformer?: string }) {
  const { t } = useAgsdlTranslation();
  const details = edgeDetails(connection);
  const when = connection.route030?.inherited ? t('agsdl.graph030.error.inheritedRoute') : details.route === 'choice' ? t('agsdl.preview.when.choice', { who: sourcePerformer ?? sourceTitle, name: details.choice })
    : details.route === 'error' ? t('agsdl.preview.when.error', { source: sourceTitle })
      : t(`agsdl.preview.when.${details.route}`);
  const transmits = [...new Set(details.transmits.map(name => transferKeys[name] ? t(`agsdl.link.payload.${transferKeys[name]}`) : name))];
  return <div className="agsdl-preview">
    <dl className="agsdl-preview-list">
      <div><dt>{t('agsdl.preview.whenLabel')}</dt><dd>{when}</dd></div>
      {connection.route030?.eachJson !== undefined && <div><dt>{t('agsdl.graph030.repetition')}</dt><dd>{t('agsdl.graph030.fanout')}</dd></div>}
      {connection.route030?.via?.length ? <div><dt>{t('agsdl.graph030.provenance')}</dt><dd>{t(connection.route030.inherited && connection.route030.role === 'error' ? 'agsdl.graph030.errorVia' : 'agsdl.graph030.routeVia')}</dd></div> : null}
      {transmits.length > 0 && <div><dt>{t('agsdl.preview.transmits')}</dt><dd>{transmits.join(', ')}</dd></div>}
    </dl>
  </div>;
}
