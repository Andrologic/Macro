import { validateDocumentBytes } from '../services/agsdl/document';
import { AGSDL_CONTRACT } from '../services/agsdl/contract';
import type { ArchitectProject, BlueprintDocument, BlueprintDraft, BlueprintVersion, MacroProjectSettings, ProjectBatch, ProjectTarget, ProjectView, VersionKey } from '../services/ipc/architectLibrary';
import type { DbConversation } from '../services/tauriIpc';
import { orders, transcriptSample } from './scenarioResults';
import { demoConversations, demoMessage, type DemoProjectSeed } from './fixtures';

export const demoArchitectSelection = { projectId: 'demo-operations', blueprintId: 'catalogue', versionNumber: null };

/** Architect and Operate share these projects: a system runs in the project that holds it. */
export const demoArchitectProjects: DemoProjectSeed[] = [
  { id: demoArchitectSelection.projectId, name: 'Opérations', mount: 'operations', description: 'Contrôle des catalogues avant leur import.' },
  { id: 'demo-studio', name: 'Studio', mount: 'studio', description: 'Briefs, revues du portail client et comptes rendus.' },
  { id: 'demo-support', name: 'Service client', mount: 'support', description: 'Demandes des clients et suivi des commandes.' },
  { id: 'demo-empty-library', name: 'Projet vierge', mount: 'new-project', description: 'Un projet sans système.' },
];

export function createDemoArchitectLibrary(onProjectCreated: (project: ArchitectProject) => void = () => { }) {
  const projects: ArchitectProject[] = demoArchitectProjects.map(({ id, name }) => ({ id, name }));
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
    'resources/criteres.md': '# Critères qualité\n\n- Chaque référence doit être unique.\n- Le prix doit être renseigné.\n- Lire resources/catalogue.csv et signaler les lignes concernées dans le rapport. La première ligne contient les en-têtes.\n',
  };
  const catalogueAgents = {
    auditor: { harness: 'codex', permissions: 'read-only', instructions: 'Repère les références en double et les prix manquants dans le catalogue.' },
  };
  const review = {
    agents: {
      auditor: { ...catalogueAgents.auditor, instructions: [{ uri: 'resources/criteres.md' }], skills: ['controle'] },
      reviewer: { harness: 'codex', permissions: 'read-only', instructions: 'Résume les anomalies et les corrections proposées.' },
    },
    skills: { controle: { uri: 'skills/controle/SKILL.md' } },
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
    transcript: ['Peut-on importer le catalogue fournisseur sans créer de doublons ni publier un article sans prix ?',
      'Le contrôle porte sur les trois produits de catalogue.csv. Vous recevrez les lignes à corriger. Votre accord permettra d’archiver le rapport, sans publier les produits.'],
    snapshots: [
      { agents: catalogueAgents, flow: { entry: 'scan', steps: { scan } },
        files: { 'resources/catalogue.csv': catalogueFiles['resources/catalogue.csv'] }, settings: catalogueSettings, note: 'Premier contrôle des doublons et des prix.' },
      { ...review, flow: { entry: 'scan', steps: reviewSteps }, note: 'Ajout du rapport, des critères qualité et du formulaire de lancement.' },
      { ...review,
        agents: { ...review.agents, archivist: { harness: 'codex', permissions: 'workspace', instructions: 'Archive le rapport après validation dans le dossier de l’exécution.' } },
        flow: { entry: 'scan', steps: { ...reviewSteps, summarize: { ...reviewSteps.summarize, next: 'verify' },
          verify: { type: 'approval', title: 'Valider le rapport', description: 'Votre accord archive le rapport sans modifier les produits. Un refus termine la revue sans archivage.', next: { approuver: ['archive'], refuser: [] } },
          archive: { type: 'agent', title: 'Archiver le rapport', agent: 'archivist', description: 'Enregistre le rapport validé dans le dossier de l’exécution.' } } } },
    ],
  });
  const brief = {
    agents: { writer: { harness: 'codex', permissions: 'read-only', instructions: [{ uri: 'resources/modele-brief.md' }] } },
    flow: { entry: 'write', steps: { write: { type: 'agent', title: 'Rédiger le brief', agent: 'writer' } } },
    files: { 'resources/modele-brief.md': '# Brief de livraison\n\n## Public\n\n## Changements\n\n## Points d’attention\n' },
    settings: { workingFolderMode: 'perExecution', agentNames: { writer: 'Rédaction' }, startMessageRequired: true, entryMessageHint: 'Une ligne par élément : nom de la livraison, public, puis changements à annoncer.' },
  } as const;
  addSystem({
    id: 'brief', projectId: 'demo-studio', title: 'Brief de livraison',
    transcript: ['Je dois annoncer la reprise audio hors ligne aux bêta-testeurs de Luma. Comment préparer le brief ?',
      'À chaque lancement, saisissez un élément par ligne. Par exemple\n\nLuma 2.6\nBêta-testeurs\nReprendre une note sans réseau\nRetrouver sa position après une interruption\n\nLa rédaction reprendra ces éléments dans le modèle de livraison.'],
    snapshots: [{ ...brief, note: 'Première version du modèle de brief.' }, { ...brief, files: {
      ...brief.files, 'resources/modele-brief.md': brief.files['resources/modele-brief.md'] + '\n## Vérifications avant envoi\n',
    } }],
  });

  const readOnlyAgent = (instructions: string) => ({ harness: 'codex', permissions: 'read-only', instructions });
  const portal = {
    agents: {
      coordinator: readOnlyAgent('Lis resources/recette.md et répartis les constats de connexion entre la navigation au clavier et la relecture.'),
      accessibility: readOnlyAgent('Examine le relevé de recette pour la navigation au clavier et le retour du focus après une erreur.'),
      copy: readOnlyAgent('Compare les libellés du menu aux liens d’aide dans le relevé de recette.'),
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
    files: { 'resources/recette.md': 'Clavier — Après une erreur, le focus revient au champ de connexion. Le menu est accessible par tabulation.\nTextes — Le menu et le lien d’aide indiquent tous deux « Mon espace ».\n' },
    settings: { workingFolderMode: 'perExecution', agentNames: {
      coordinator: 'Coordination', accessibility: 'Accessibilité', copy: 'Relecture', reporter: 'Synthèse',
    } },
  } as const;
  addSystem({
    id: 'portal-review', projectId: 'demo-studio', title: 'Revue du portail client',
    transcript: ['Peut-on relire les textes et vérifier la navigation au clavier en même temps ?',
      'Deux agents examinent en parallèle le relevé de recette de la connexion. La synthèse attend leurs deux avis avant de vous demander si le bilan est prêt.'],
    snapshots: [{ ...portal, note: 'Revue parallèle et validation du bilan.' }, { ...portal, settings: {
      ...portal.settings, launchFields: { version: 'macro-launch-fields/1', fields: [
        { key: 'release', label: 'Version du portail', type: 'text', required: true },
      ] },
    } }],
  });
  const support = {
    agents: {
      orders: readOnlyAgent('Consulte resources/commandes.json. Si la référence manque, demande-la. Indique le statut et les actions encore possibles.'),
      returns: readOnlyAgent('Consulte resources/commandes.json. Distingue une annulation avant expédition, un retour et un remplacement pour casse. Ne déclenche aucun envoi.'),
    },
    files: { 'resources/commandes.json': JSON.stringify(orders, null, 2) },
    settings: { workingFolderMode: 'perExecution', agentNames: { orders: 'Commandes', returns: 'Retours' } },
  } as const;
  // Each customer message follows one circuit: routing, a reply drafted by the right referent, then human validation.
  const supportCircuit = {
    agents: {
      triage: readOnlyAgent('Lis le message du client. Choisis commande pour un suivi ou une livraison, retour pour un retour, une casse ou une annulation.'),
      orders: readOnlyAgent('Consulte resources/commandes.json. Rédige la réponse au client : statut de la commande et actions encore possibles. Si la référence manque, demande-la.'),
      returns: readOnlyAgent('Consulte resources/commandes.json. Distingue une annulation avant expédition, un retour et un remplacement pour casse. Rédige la réponse au client.'),
    },
    files: support.files,
    settings: { workingFolderMode: 'perExecution', agentNames: { triage: 'Accueil', orders: 'Commandes', returns: 'Retours' },
      startMessageRequired: true, entryMessageHint: 'Collez le message du client, par exemple « Ma tasse MC-1043 est arrivée cassée ».' },
  } as const;
  const supportSteps = {
    sort: { type: 'agent', title: 'Orienter la demande', agent: 'triage', description: 'Lit le message du client et l’oriente vers le référent concerné.',
      next: { commande: 'orders', retour: 'returns' } },
    orders: { type: 'agent', title: 'Répondre sur la commande', agent: 'orders', description: 'Prépare une réponse à partir du registre des commandes.' },
    returns: { type: 'agent', title: 'Répondre sur le retour', agent: 'returns', description: 'Propose une annulation, un retour ou un remplacement selon la commande.' },
  } as const;
  const supportValidated = { ...supportCircuit, flow: { entry: 'sort', steps: {
    ...supportSteps, orders: { ...supportSteps.orders, next: 'validate' }, returns: { ...supportSteps.returns, next: 'validate' },
    validate: { type: 'approval', title: 'Valider la réponse', description: 'Votre accord valide la réponse au client. Un refus l’écarte.',
      next: { approuver: [], refuser: [] } },
  } } };
  addSystem({
    id: 'support-desk', projectId: 'demo-support', title: 'Accueil des demandes',
    transcript: ['Je veux que chaque demande d’un client arrive au bon référent, et relire la réponse avant qu’elle parte.',
      'L’accueil lit le message du client et l’oriente vers Commandes ou Retours. Le référent prépare une réponse à partir du registre des commandes. Vous la relisez et la validez : aucune réponse ne part sans votre accord.'],
    snapshots: [
      { ...support, note: 'Deux référents interrogés séparément.' },
      { ...supportCircuit, flow: { entry: 'sort', steps: supportSteps }, note: 'Orientation automatique vers le bon référent.' },
      { ...supportValidated, note: 'Relecture de la réponse avant envoi au client.' },
      supportValidated,
    ],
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
    files: { 'resources/transcription.txt': transcriptSample },
    settings: { workingFolderMode: 'perExecution', agentNames: { transcriber: 'Transcription', writer: 'Compte rendu' } },
  } as const;
  addSystem({
    id: 'voice-notes', projectId: 'demo-studio', title: 'Compte rendu vocal',
    transcript: ['Prépare le compte rendu de la revue produit à partir de la transcription.',
      'Le compte rendu sépare la décision des actions à mener. Les prénoms entre crochets suivis d’un point d’interrogation vous seront soumis avant rédaction.'],
    snapshots: [{ ...meeting, note: 'Clarification avant rédaction lorsque des noms sont ambigus.' }, { ...meeting, settings: {
      ...meeting.settings, entryMessageHint: 'Collez la transcription. Notez les prénoms incertains sous la forme [Ana ?].', startMessageRequired: true,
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
    let source = record.document.source;
    for (const change of batch.files) {
      if (change.path === 'agsdl.json' && change.kind === 'write') {
        const previous = JSON.parse(source);
        if (previous.flow || Object.keys(previous.agents).length || record.origin)
          throw new Error('Dans la démo, la création par chat nécessite un système vide.');
        const { projectFormat, ...system } = JSON.parse(change.text);
        if (projectFormat !== 'agsdl-project-2' || system.contract !== AGSDL_CONTRACT || system.id !== previous.id)
          throw new Error('Le manifeste doit conserver le contrat et l’identité du système.');
        source = JSON.stringify(system);
        if (!validateDocumentBytes(new TextEncoder().encode(source)).valid)
          throw new Error('Le système proposé est invalide.');
        continue;
      }
      const parts = change.path.split('/');
      if (parts[0] !== 'resources' || parts.length < 2 || parts.some(part => !part || part === '.' || part === '..' || part.includes('\\')))
        throw new Error('Seules les ressources texte peuvent être modifiées dans cette démo.');
      if (change.kind === 'write') annexes[change.path] = change.text;
      else delete annexes[change.path];
    }
    const project = { ...record.project, revision: record.revision + 1,
      projection: { source, origins: record.project.projection?.origins ?? {} },
      settings: { ...record.project.settings, ...batch.settings },
      files: Object.entries(annexes).map(([path, body]) => fileEntry(path, body)),
    };
    return { ...record, project, revision: project.revision, document: { ...record.document, source, annexes } };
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

  return { conversations, messages, version, listVersions,
    forConversation: (id: string) => [...drafts.values()].find(record => record.conversationId === id),
    blueprintName: (id: string) => draft(id).name, invoke(command: string, args: Record<string, unknown>) {
    const id = args.blueprintId as string;
    const key = args.key as VersionKey;
    switch (command) {
      case 'architect_migrate_legacy': return { status: 'complete', discovered: 0, inserted: 0, alreadyImported: 0, divergentPlans: 0, issues: [] };
      case 'architect_list_projects': return projects;
      case 'architect_create_project': {
        const project = { id: crypto.randomUUID(), name: args.name as string };
        projects.push(project);
        onProjectCreated(project);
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
