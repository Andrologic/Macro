import { graphBlockPerformer } from '../agsdl/graphPresentation';
import { isFlowDocumentContract } from '../agsdl/contract';
import { projectSystemOverview } from '../agsdl/systemOverview';
import { projectViewer } from '../agsdl/viewer';
import { architectLibrary, type BlueprintDraft, type BlueprintSummary } from '../ipc/architectLibrary';
import type { ContentArchitectDesign, ContentWorkspaceEntry } from './contentProtocol';
import { controlledText, type TextPolicy } from './conversationText';
import { workspaceKey, workspaceLimit } from './workspaceNavigation';

type Library = Pick<typeof architectLibrary, 'listProjects' | 'listBlueprints' | 'getDraft'>;
type Entry = Extract<ContentWorkspaceEntry, { mode: 'Architect' }>;

// Resolve against the durable library. An open editor in another window is
// neither required nor sufficient to identify the destination of a turn.
export async function architectDraft(target: Entry | string, library: Library = architectLibrary, signal?: AbortSignal) {
  const projects = await library.listProjects();
  if (projects.length > workspaceLimit) throw new Error('resource_limit');
  let match: BlueprintSummary | undefined;
  let remaining = workspaceLimit;
  for (const project of projects) {
    signal?.throwIfAborted();
    if (typeof target !== 'string' && await workspaceKey(project.id) !== target.project_key) continue;
    const rows = await library.listBlueprints(project.id);
    remaining -= rows.length;
    if (remaining < 0) throw new Error('resource_limit');
    for (const row of rows) {
      if (typeof target === 'string' ? row.conversationId !== target : await workspaceKey(project.id, row.id) !== target.entry_id) continue;
      if (match || row.projectId !== project.id) throw new Error('content_unavailable');
      match = row;
    }
  }
  if (!match) throw new Error('not_found');
  signal?.throwIfAborted();
  const draft = await library.getDraft(match.id);
  if (draft.projectId !== match.projectId || draft.id !== match.id || draft.conversationId !== match.conversationId ||
      draft.revision !== match.revision || draft.archived !== match.archived) throw new Error('stale_revision');
  if (typeof target === 'string' && (draft.archived || draft.storageState === 'recovery')) throw new Error('content_unavailable');
  return draft;
}

export function projectArchitectDesign(entry: Entry, draft: BlueprintDraft, policy: TextPolicy): ContentArchitectDesign {
  const result: ContentArchitectDesign = { entry_id: entry.entry_id, revision: draft.revision, state: 'unavailable', nodes: [], edges: [] };
  if (draft.storageState === 'recovery' || draft.project && !draft.project.projection) return result;
  const { source, display, migration } = draft.document;
  if (!source.trim()) return { ...result, state: 'empty' };
  const label = (value: string, limit: number) => {
    const safe = controlledText(value, policy);
    return safe.content_state === 'complete' ? Array.from(safe.text.trim().replace(/\s+/gu, ' ')).slice(0, limit).join('') || '…' : '…';
  };
  try {
    const doc = projectViewer(source, { display, migration }, [], !!draft.project);
    const flow = isFlowDocumentContract(doc.contract);
    const graph = flow ? doc.graphs.find(item => item.path === '/flow') : doc.graphs[0];
    const system = projectSystemOverview(graph, doc.legacyCards.length ? doc.legacyCards :
      doc.declarations.filter(item => flow || ['Agent', 'System'].includes(item.kind)));
    if (system.cards.length > 128 || system.edges.length > 384) return result;
    const index = new Map(system.cards.map((card, i) => [card.path, i]));
    const start = system.entry && index.get(system.entry);
    return { ...result, state: system.cards.length ? 'ready' : 'empty',
      ...(typeof start === 'number' && { entry: start }),
      nodes: system.cards.map(card => {
        const performer = graphBlockPerformer(card, card.title, doc.declarations);
        return { title: label(card.title, 120), kind: label(card.kind, 48), unresolved: card.unresolved,
          ...(performer && { performer: label(performer, 120) }) };
      }),
      edges: system.edges.map(edge => ({ source: index.get(edge.source)!, target: index.get(edge.target)!,
        label: label(edge.label, 64), dependency: !!edge.dependency, exchange: !!edge.exchangeOnly })),
    };
  } catch {
    // Invalid drafts can still be repaired by the agent. Never export parser diagnostics.
    return result;
  }
}

// Bind the existing numeric send precondition to both revisions and the
// permanent blueprint identity, without exposing library IDs on the wire.
export async function architectSendRevision(draft: BlueprintDraft, revision: number) {
  const digest = await workspaceKey('architect-design-1', draft.projectId, draft.id, draft.conversationId, draft.revision, revision);
  return Number.parseInt(digest.slice(0, 13), 16) + 1;
}
