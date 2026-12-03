import type { ArchitectProject, BlueprintDraft, BlueprintVersion, MacroProjectSettings, ProjectBatch, ProjectTarget, ProjectView, VersionKey } from '../services/ipc/architectLibrary';
import type { DbConversation } from '../services/tauriIpc';
import { demoConversations, demoMessage } from './fixtures';

export const demoArchitectSelection = { projectId: 'demo-operations', blueprintId: 'catalogue', versionNumber: null };

export function createDemoArchitectLibrary() {
  const projects: ArchitectProject[] = [
    { id: demoArchitectSelection.projectId, name: 'Opérations' },
    { id: 'demo-studio', name: 'Studio' },
  ];
  const conversations: DbConversation[] = [];
  const messages: ReturnType<typeof demoMessage>[] = [];
  const drafts = new Map<string, BlueprintDraft & { project: ProjectView }>();
  const versions = new Map<string, (BlueprintVersion & { project: ProjectView })[]>();

  function addSystem(input: {
    id: string;
    projectId: string;
    title: string;
    transcript: [string, string];
    snapshots: Array<{
      agents: Record<string, unknown>;
      flow: { entry: string; steps: Record<string, unknown> };
      skills?: Record<string, { uri: string }>;
      mcpServers?: Record<string, { url: string }>;
      files?: Record<string, string>;
      settings: Omit<MacroProjectSettings, 'schemaVersion' | 'hiddenAgentIds'>;
      note?: string;
    }>;
  }) {
    const { id, title, transcript, snapshots, projectId } = input;
    const conversationId = `demo-architect-${id}`;
    messages.push(demoMessage(conversationId, 'user', transcript[0]), demoMessage(conversationId, 'assistant', transcript[1]));
    conversations.push({
      ...demoConversations[0], id: conversationId, title, scope_mode: 'Architect', project_id: null, task_id: null,
      message_count: transcript.length, last_message: transcript[1],
    });
    const records = snapshots.map(({ files = {}, settings, note, ...system }, index) => {
      const revision = index + 1;
      const source = JSON.stringify({ contract: 'agsdl-0.4.0', id, title, ...system });
      const project: ProjectView = {
        revision, files: Object.entries(files).map(([path, body]) => fileEntry(path, body)),
        projection: { source, origins: {} }, diagnostics: [],
        settings: { schemaVersion: 1, hiddenAgentIds: [], ...settings },
      };
      return { blueprintId: id, number: revision, revision, project, document: { source, annexes: files }, note: note ?? null,
        createdAt: `2026-02-0${revision}T10:00:00Z` };
    });
    const current = records.pop()!;
    versions.set(id, records.reverse());
    drafts.set(id, {
      id, projectId, name: title, conversationId, revision: current.revision, origin: null, archived: false,
      history: null, document: current.document, project: current.project,
    });
  }

  const catalogueSettings = {
    workingFolderMode: 'atLaunch',
    startMessageRequired: false,
    agentNames: { auditor: 'Contrôle qualité', reviewer: 'Synthèse', archivist: 'Archivage' },
  } as const;
  const catalogueFiles = {
    'resources/catalogue.csv': 'sku,libelle,prix\nMUG-01,Tasse grès,12.00\nBAG-02,Sac toile,\nMUG-01,Tasse grès,12.00\n',
    'resources/criteres.md': '# Critères qualité\n\n- Chaque référence doit être unique.\n- Le prix doit être renseigné.\n- Signaler les lignes concernées dans le rapport.\n',
  };
  const catalogueAgents = {
    auditor: { harness: 'codex', permissions: 'read-only', instructions: 'Repère les références en double et les prix manquants dans le catalogue.' },
  };
  const review = {
    agents: {
      auditor: { ...catalogueAgents.auditor, instructions: [{ uri: 'resources/criteres.md' }], skills: ['controle'], mcpServers: ['catalogue-registry'] },
      reviewer: { harness: 'codex', permissions: 'read-only', instructions: 'Résume les anomalies et les corrections proposées.' },
    },
    skills: { controle: { uri: 'skills/controle/SKILL.md' } },
    mcpServers: { 'catalogue-registry': { url: 'https://catalogue.example.test/mcp' } },
    files: { ...catalogueFiles, 'skills/controle/SKILL.md': '---\nname: controle\ndescription: Vérifier un catalogue produit.\n---\n\nCite la référence et la valeur en cause.\n' },
    settings: { ...catalogueSettings, launchFields: { version: 'macro-launch-fields/1', fields: [
      { key: 'catalogue', label: 'Nom du catalogue', type: 'text', required: true },
      { key: 'limit', label: 'Nombre maximal de lignes', type: 'number', required: false },
      { key: 'includeSamples', label: 'Inclure des exemples', type: 'boolean', required: false },
    ] } },
  };
  const reviewSteps = {
    scan: { type: 'agent', title: 'Vérifier le catalogue', agent: 'auditor', next: 'summarize' },
    summarize: { type: 'agent', title: 'Préparer le rapport', agent: 'reviewer' },
  };
  addSystem({
    id: 'catalogue', projectId: demoArchitectSelection.projectId, title: 'Contrôle du catalogue',
    transcript: ['Peux-tu préparer un contrôle du catalogue avant publication ? Je veux repérer les doublons et les prix manquants.',
      'Le **brouillon** vérifie le catalogue, prépare un rapport et attend ta validation avant l’archivage. La **version 2** s’arrête au rapport et la **version 1** contient uniquement le contrôle.\n\nDans le menu **⋯** à droite, ouvre **Versions** pour les comparer, **Ressources** pour lire le CSV et les critères, ou **Lancement** pour voir les informations à préparer.'],
    snapshots: [
      { agents: catalogueAgents, flow: { entry: 'scan', steps: { scan: { type: 'agent', title: 'Vérifier le catalogue', agent: 'auditor' } } },
        files: { 'resources/catalogue.csv': catalogueFiles['resources/catalogue.csv'] }, settings: catalogueSettings, note: 'Premier contrôle des doublons et des prix.' },
      { ...review, flow: { entry: 'scan', steps: reviewSteps }, note: 'Ajout du rapport, des critères qualité et du formulaire de lancement.' },
      { ...review,
        agents: { ...review.agents, archivist: { harness: 'codex', permissions: 'workspace', instructions: 'Archive le rapport après validation dans le dossier de l’exécution.' } },
        flow: { entry: 'scan', steps: { ...reviewSteps, summarize: { ...reviewSteps.summarize, next: 'verify' },
          verify: { type: 'approval', title: 'Valider le rapport', next: { approuver: ['archive'], refuser: [] } },
          archive: { type: 'agent', title: 'Archiver le rapport', agent: 'archivist' } } } },
    ],
  });
  addSystem({
    id: 'brief', projectId: 'demo-studio', title: 'Brief de livraison',
    transcript: ['Prépare un brief de livraison à partir de mes notes.',
      'Le système demande d’abord le nom de la livraison, le public visé et les changements à annoncer. Il rédige ensuite le brief à partir du **modèle** disponible dans les ressources. Chaque lancement dispose de son propre dossier.'],
    snapshots: [{
      agents: { writer: { harness: 'codex', permissions: 'read-only', instructions: [{ uri: 'resources/modele-brief.md' }] } },
      flow: { entry: 'write', steps: { write: { type: 'agent', title: 'Rédiger le brief', agent: 'writer' } } },
      files: { 'resources/modele-brief.md': '# Brief de livraison\n\n## Public\n\n## Changements\n\n## Points d’attention\n' },
      settings: { workingFolderMode: 'perExecution', agentNames: { writer: 'Rédaction' }, startMessageRequired: true, entryMessageHint: 'Indique le nom de la livraison, son public et les changements à annoncer.' },
    }],
  });

  function draft(id: string) {
    const record = drafts.get(id);
    if (!record) throw new Error('Système de démo introuvable.');
    return record;
  }
  function version(key: VersionKey) {
    const record = versions.get(key.blueprintId)?.find(item => item.number === key.number);
    if (!record) throw new Error('Version de démo introuvable.');
    return record;
  }
  function fileEntry(path: string, body: string) {
    return { path, size: new TextEncoder().encode(body).length, executable: false };
  }
  function saveResources(id: string, expectedRevision: number, batch: ProjectBatch) {
    const record = draft(id);
    if (expectedRevision !== record.revision) throw new Error('Le brouillon a changé.');
    const annexes = { ...record.document.annexes };
    for (const change of batch.files) {
      if (!change.path.startsWith('resources/') || change.kind !== 'write') throw new Error('Import de ressources texte uniquement dans cette démo.');
      annexes[change.path] = change.text;
    }
    const project = { ...record.project, revision: record.revision + 1, files: Object.entries(annexes).map(([path, body]) => fileEntry(path, body)) };
    drafts.set(id, { ...record, project, revision: project.revision, document: { ...record.document, annexes } });
    return project;
  }

  return { conversations, messages, invoke(command: string, args: Record<string, unknown>) {
    const id = args.blueprintId as string;
    const key = args.key as VersionKey;
    switch (command) {
      case 'architect_migrate_legacy': return { status: 'complete', discovered: 0, inserted: 0, alreadyImported: 0, divergentPlans: 0, issues: [] };
      case 'architect_list_projects': return projects;
      case 'architect_list_blueprints': return [...drafts.values()].filter(item => item.projectId === args.projectId);
      case 'architect_get_draft':
      case 'architect_ensure_conversation': return draft(id);
      case 'architect_list_versions': return versions.get(id) ?? [];
      case 'architect_get_version': return version(key);
      case 'architect_list_uses': return [];
      case 'architect_read_project_file': {
        const target = args.target as ProjectTarget;
        const record = target.kind === 'version' ? version(target.key) : draft(target.blueprintId);
        if (target.kind === 'draft' && record.revision !== target.revision) throw new Error('Le brouillon a changé.');
        const path = args.path as string;
        const body = record.document.annexes[path];
        if (typeof body !== 'string') throw new Error('Ressource de démo introuvable.');
        return { revision: record.revision, content: { kind: 'text', file: fileEntry(path, body), text: body } };
      }
      case 'architect_save_draft': return saveResources(id, args.expectedRevision as number, args.batch as ProjectBatch);
      default: throw new Error(`Action indisponible dans cette démo (${command}).`);
    }
  } };
}
