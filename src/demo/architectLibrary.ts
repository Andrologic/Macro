import { AGSDL_CONTRACT } from '../services/agsdl/contract';
import type { ArchitectProject, BlueprintDocument, BlueprintDraft, BlueprintVersion, MacroProjectSettings, ProjectBatch, ProjectTarget, ProjectView, VersionKey } from '../services/ipc/architectLibrary';
import type { DbConversation } from '../services/tauriIpc';
import { demoConversations, demoMessage } from './fixtures';

export const demoArchitectSelection = { projectId: 'demo-operations', blueprintId: 'catalogue', versionNumber: null };

export function createDemoArchitectLibrary() {
  const projects: ArchitectProject[] = [
    { id: demoArchitectSelection.projectId, name: 'Opérations' },
    { id: 'demo-studio', name: 'Studio' },
    { id: 'demo-support', name: 'Service client' },
    { id: 'demo-empty-library', name: 'Projet vierge' },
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
      flow?: { entry: string; steps: Record<string, unknown> };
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
    addConversation(conversationId, title, transcript);
    const records = snapshots.map(({ files = {}, settings, note, ...system }, index) => {
      const revision = index + 1;
      const source = JSON.stringify({ contract: AGSDL_CONTRACT, id, title, ...system });
      const project: ProjectView = {
        revision, files: Object.entries(files).map(([path, body]) => fileEntry(path, body)),
        projection: { source, origins: {} }, diagnostics: [],
        settings: { schemaVersion: 1, hiddenAgentIds: [], ...settings },
      };
      return { blueprintId: id, number: revision, revision, project, document: { source, annexes: files }, note: note ?? null, storageState: 'archive' as const,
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
  const scan = { type: 'agent', title: 'Vérifier le catalogue', agent: 'auditor', description: 'L’agent vérifie que chaque référence est unique et que chaque produit a un prix. Il signale les lignes à corriger.' };
  const reviewSteps = {
    scan: { ...scan, next: 'summarize' },
    summarize: { type: 'agent', title: 'Préparer le rapport', agent: 'reviewer', description: 'Rassemble les anomalies détectées et les corrections proposées dans un rapport.' },
  };
  addSystem({
    id: 'catalogue', projectId: demoArchitectSelection.projectId, title: 'Contrôle du catalogue',
    transcript: ['Peux-tu préparer un contrôle du catalogue avant publication ? Je veux repérer les doublons et les prix manquants.',
      'Le **brouillon** vérifie le catalogue, prépare un rapport et attend ta validation avant l’archivage. La **version 2** s’arrête au rapport et la **version 1** contient uniquement le contrôle.\n\nDans le menu **⋯** à droite, ouvre **Versions** pour les comparer, **Ressources** pour lire le CSV et les critères, ou **Lancement** pour voir les informations à préparer.'],
    snapshots: [
      { agents: catalogueAgents, flow: { entry: 'scan', steps: { scan } },
        files: { 'resources/catalogue.csv': catalogueFiles['resources/catalogue.csv'] }, settings: catalogueSettings, note: 'Premier contrôle des doublons et des prix.' },
      { ...review, flow: { entry: 'scan', steps: reviewSteps }, note: 'Ajout du rapport, des critères qualité et du formulaire de lancement.' },
      { ...review,
        agents: { ...review.agents, archivist: { harness: 'codex', permissions: 'workspace', instructions: 'Archive le rapport après validation dans le dossier de l’exécution.' } },
        flow: { entry: 'scan', steps: { ...reviewSteps, summarize: { ...reviewSteps.summarize, next: 'verify' },
          verify: { type: 'approval', title: 'Valider le rapport', description: 'Relisez le rapport et décidez s’il peut être archivé. Un refus arrête le Flow.', next: { approuver: ['archive'], refuser: [] } },
          archive: { type: 'agent', title: 'Archiver le rapport', agent: 'archivist', description: 'Enregistre le rapport validé dans le dossier de l’exécution.' } } } },
    ],
  });
  const brief = {
    agents: { writer: { harness: 'codex', permissions: 'read-only', instructions: [{ uri: 'resources/modele-brief.md' }] } },
    flow: { entry: 'write', steps: { write: { type: 'agent', title: 'Rédiger le brief', agent: 'writer' } } },
    files: { 'resources/modele-brief.md': '# Brief de livraison\n\n## Public\n\n## Changements\n\n## Points d’attention\n' },
    settings: { workingFolderMode: 'perExecution', agentNames: { writer: 'Rédaction' }, startMessageRequired: true, entryMessageHint: 'Indique le nom de la livraison, son public et les changements à annoncer.' },
  } as const;
  addSystem({
    id: 'brief', projectId: 'demo-studio', title: 'Brief de livraison',
    transcript: ['Prépare un brief de livraison à partir de mes notes.',
      'Le système demande le nom de la livraison, le public visé et les changements à annoncer. Il rédige le brief à partir du **modèle** dans les ressources. Chaque lancement dispose de son propre dossier.'],
    snapshots: [{ ...brief, note: 'Première version du modèle de brief.' }, { ...brief, files: {
      ...brief.files, 'resources/modele-brief.md': brief.files['resources/modele-brief.md'] + '\n## Vérifications avant envoi\n',
    } }],
  });

  const readOnlyAgent = (instructions: string) => ({ harness: 'codex', permissions: 'read-only', instructions });
  const portal = {
    agents: {
      coordinator: readOnlyAgent('Définis le périmètre de la revue du portail.'),
      accessibility: readOnlyAgent('Vérifie le parcours au clavier et relève les problèmes de focus.'),
      copy: readOnlyAgent('Relis les libellés, les messages d’erreur et les liens d’aide.'),
      reporter: readOnlyAgent('Prépare le bilan de la revue en indiquant les points qui bloquent la livraison.'),
    },
    flow: { entry: 'scope', steps: {
      scope: { type: 'agent', title: 'Cadrer la revue', agent: 'coordinator', next: ['keyboard', 'copy'] },
      keyboard: { type: 'agent', title: 'Tester au clavier', agent: 'accessibility', next: 'gather' },
      copy: { type: 'agent', title: 'Relire les textes', agent: 'copy', next: 'gather' },
      gather: { type: 'join', title: 'Réunir les constats', next: 'report' },
      report: { type: 'agent', title: 'Préparer le bilan', agent: 'reporter', next: 'approve' },
      approve: { type: 'approval', title: 'Valider le bilan', next: { approuver: [], refuser: [] } },
    } },
    settings: { workingFolderMode: 'perExecution', agentNames: {
      coordinator: 'Coordination', accessibility: 'Accessibilité', copy: 'Relecture', reporter: 'Synthèse',
    } },
  } as const;
  addSystem({
    id: 'portal-review', projectId: 'demo-studio', title: 'Revue du portail client',
    transcript: ['Peut-on relire les textes et vérifier la navigation au clavier en même temps ?',
      'Les deux contrôles démarrent après le cadrage. La synthèse attend leurs résultats, puis te présente le bilan à valider.'],
    snapshots: [{ ...portal, note: 'Revue parallèle et validation du bilan.' }, { ...portal, settings: {
      ...portal.settings, launchFields: { version: 'macro-launch-fields/1', fields: [
        { key: 'release', label: 'Version du portail', type: 'text', required: true },
      ] },
    } }],
  });
  const support = {
    agents: {
      orders: readOnlyAgent('Demande la référence de commande si elle manque. Réponds avec les informations fournies.'),
      returns: readOnlyAgent('Explique la procédure de retour à partir des informations fournies.'),
    },
    settings: { workingFolderMode: 'perExecution', agentNames: { orders: 'Commandes', returns: 'Retours' } },
  } as const;
  addSystem({
    id: 'support-desk', projectId: 'demo-support', title: 'Accueil des demandes',
    transcript: ['Je veux pouvoir interroger séparément le référent commandes et le référent retours.',
      'Chaque agent est disponible à la demande. Le référent commandes demande une référence si elle manque. Le référent retours explique la procédure à partir des informations fournies.'],
    snapshots: [{ ...support, note: 'Deux agents disponibles à la demande.' }, support],
  });
  const meeting = {
    agents: {
      transcriber: readOnlyAgent('Relis la transcription fournie. Choisis clair quand les noms sont confirmés ou incertain si une orthographe reste à vérifier.'),
      writer: readOnlyAgent('Demande confirmation des noms incertains, puis relève les décisions et les actions attribuées.'),
    },
    flow: { entry: 'check', steps: {
      check: { type: 'agent', title: 'Vérifier la transcription', agent: 'transcriber', next: { clair: 'write', incertain: 'clarify' } },
      clarify: { type: 'agent', title: 'Confirmer les noms entendus', agent: 'writer', next: 'write' },
      write: { type: 'agent', title: 'Rédiger le compte rendu', agent: 'writer' },
    } },
    files: { 'resources/transcription.txt': '04:12 — Je donne la parole à Ana pour la présentation du prototype audio.\n11:38 — Maël relira le compte rendu.\n' },
    settings: { workingFolderMode: 'perExecution', agentNames: { transcriber: 'Transcription', writer: 'Compte rendu' } },
  } as const;
  addSystem({
    id: 'voice-notes', projectId: 'demo-studio', title: 'Compte rendu vocal',
    transcript: ['Prépare le compte rendu de la revue produit à partir de la transcription.',
      'Le système vérifie d’abord les noms des participants. Si leur orthographe reste incertaine, il te demande de la confirmer avant de rédiger.'],
    snapshots: [{ ...meeting, note: 'Clarification avant rédaction lorsque des noms sont ambigus.' }, { ...meeting, settings: {
      ...meeting.settings, entryMessageHint: 'Indique le nom de la réunion et joins sa transcription.', startMessageRequired: true,
    } }],
  });

  function addConversation(id: string, title: string, transcript?: [string, string]) {
    conversations.push({
      ...demoConversations[0], id, title, scope_mode: 'Architect', project_id: null, task_id: null,
      message_count: transcript?.length ?? 0, last_message: transcript?.[1] ?? null,
    });
  }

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
  function applyResourceBatch(id: string, expectedRevision: number, batch: ProjectBatch) {
    const record = draft(id);
    if (expectedRevision !== record.revision) throw new Error('Le brouillon a changé.');
    const annexes = { ...record.document.annexes };
    for (const change of batch.files) {
      const parts = change.path.split('/');
      if (parts[0] !== 'resources' || parts.length < 2 || parts.some(part => !part || part === '.' || part === '..' || part.includes('\\')))
        throw new Error('Seules les ressources texte peuvent être modifiées dans cette démo.');
      if (change.kind === 'write') annexes[change.path] = change.text;
      else delete annexes[change.path];
    }
    const project = { ...record.project, revision: record.revision + 1,
      settings: { ...record.project.settings, ...batch.settings },
      files: Object.entries(annexes).map(([path, body]) => fileEntry(path, body)),
    };
    return { ...record, project, revision: project.revision, document: { ...record.document, annexes } };
  }
  function newDraft(projectId: string, name: string, document: BlueprintDocument, origin: VersionKey | null = null, settings?: MacroProjectSettings) {
    if (!projects.some(project => project.id === projectId)) throw new Error('Projet de démo introuvable.');
    const id = crypto.randomUUID();
    const project: ProjectView = {
      revision: 1, files: Object.entries(document.annexes).map(([path, body]) => fileEntry(path, body)),
      projection: { source: document.source, origins: {} }, diagnostics: [],
      settings: settings ?? { schemaVersion: 1, hiddenAgentIds: [], workingFolderMode: 'perExecution' },
    };
    const record = { id, projectId, name, conversationId: null, document, revision: 1, project, origin, archived: false, history: null };
    drafts.set(id, record);
    return record;
  }
  const listVersions = (id: string) => versions.get(id) ?? [];

  return { conversations, messages, version, listVersions, invoke(command: string, args: Record<string, unknown>) {
    const id = args.blueprintId as string;
    const key = args.key as VersionKey;
    switch (command) {
      case 'architect_migrate_legacy': return { status: 'complete', discovered: 0, inserted: 0, alreadyImported: 0, divergentPlans: 0, issues: [] };
      case 'architect_list_projects': return projects;
      case 'architect_create_project': {
        const project = { id: crypto.randomUUID(), name: args.name as string };
        projects.push(project);
        return project;
      }
      case 'architect_create_blueprint':
        return newDraft(args.projectId as string, args.name as string, args.document as BlueprintDocument);
      case 'architect_adapt_version': {
        const snapshot = version(key);
        return newDraft(args.projectId as string, args.name as string, snapshot.document, key, snapshot.project.settings);
      }
      case 'architect_rename_blueprint': {
        const record = draft(id);
        if (record.name !== args.expectedName) throw new Error('Le nom du système a changé.');
        record.name = args.name as string;
        return record;
      }
      case 'architect_list_blueprints': return [...drafts.values()].filter(item => item.projectId === args.projectId);
      case 'architect_get_draft': return draft(id);
      case 'architect_ensure_conversation': {
        const record = draft(id);
        if (!record.conversationId) {
          record.conversationId = crypto.randomUUID();
          addConversation(record.conversationId, record.name);
        }
        return record;
      }
      case 'architect_list_versions': return listVersions(id);
      case 'architect_save_version': {
        const record = draft(id);
        if (args.expectedRevision !== record.revision) throw new Error('Le brouillon a changé.');
        if (args.editedDraft) throw new Error('La conversion d’un ancien système requiert le backend natif.');
        const archives = listVersions(id);
        const snapshot: BlueprintVersion & { project: ProjectView } = {
          blueprintId: id, number: (archives[0]?.number ?? 0) + 1, revision: record.revision, storageState: 'archive',
          createdAt: new Date().toISOString(), note: (args.note as string | null) ?? null,
          document: structuredClone(record.document), project: structuredClone(record.project),
        };
        versions.set(id, [snapshot, ...archives]);
        return snapshot;
      }
      case 'architect_get_version': return version(key);
      case 'architect_read_project_file': {
        const target = args.target as ProjectTarget;
        const record = target.kind === 'version' ? version(target.key) : draft(target.blueprintId);
        if (target.kind === 'draft' && record.revision !== target.revision) throw new Error('Le brouillon a changé.');
        const path = args.path as string;
        const body = record.document.annexes[path];
        if (typeof body !== 'string') throw new Error('Ressource de démo introuvable.');
        return { revision: record.revision, content: { kind: 'text', file: fileEntry(path, body), text: body } };
      }
      case 'architect_validate_draft':
      case 'architect_save_draft': {
        const record = applyResourceBatch(id, args.expectedRevision as number, args.batch as ProjectBatch);
        if (command === 'architect_save_draft') drafts.set(id, record);
        return record.project;
      }
      default: throw new Error(`Action indisponible dans cette démo (${command}).`);
    }
  } };
}
