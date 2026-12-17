import { dailyPlan } from './chatPlan';
import { deliveryBrief, inspectCatalogue, meetingReport, orders, serviceReply, supportCase, unclearNames } from './scenarioResults';
import { sourceDigest } from '../services/agsdlExecution/sourceDigest';
import { AGSDL_CONTRACT } from '../services/agsdl/contract';
import { ARCHIVE_RUN_PROJECT, type ArchiveRunRecord, type LaunchConfiguration, type LaunchPreview, type LaunchRequest } from '../services/ipc/architectLaunch';
import type { createDemoArchitectLibrary } from './architectLibrary';
import type { BlueprintUse, BlueprintVersion, VersionKey } from '../services/ipc/architectLibrary';
import { readLaunchFields, parseLaunchValues } from '../services/agsdl/launchFields';
import { sameHumanScope030 } from '../services/agsdl/humanRequests030';
import type { submitExecutionHuman030, controlExecution030 } from '../services/ipc/agsdlExecution030';
import type { architectSchedule, ScheduleAction, ScheduledLaunch } from '../services/ipc/architectSchedule';
import type { RunHumanRequest030, RunVerdict030 } from '../types/agsdlRunUi030';
import type {
  DeliveryReceipt030, DeliveryRequest030, EngineSourceOwner, ExecutionIntentScope, ExecutionRunCorrelation030, HumanContent030, HumanPage030,
  HumanScope030, OperateInboxAction, PublicRunSummary030, PublicSnapshot, RuntimeProjectionPage030, RuntimeProjectionQuery030,
} from '../types/generated/ipc';

interface Scene {
  id: string;
  version: VersionKey;
  name: string | null;
  projectId?: string;
  steps: Array<{ step: string; agent?: string; phase: 'done' | 'running' | 'waiting' | 'failed'; input?: string; note?: string }>;
  verdict?: RunVerdict030;
  paused?: boolean;
  snoozed?: boolean;
  request?: HumanContent030;
  stepRequests?: Record<string, HumanContent030>;
}

const catalogue = { blueprintId: 'catalogue', number: 2 };
const portal = { blueprintId: 'portal-review', number: 1 };
const brief = { blueprintId: 'brief', number: 1 };
const supportDesk = { blueprintId: 'support-desk', number: 3 };
const brokenMug = 'Bonjour, ma tasse de la commande MC-1043 est arrivée cassée. Que puis-je faire ?';
const brokenMugCase = supportCase(brokenMug, JSON.stringify(orders));
const scenes: Scene[] = [
  { id: 'portal-approval', version: portal, projectId: 'demo-studio', name: 'Portail client 2.4',
    steps: [
      { step: 'scope', agent: 'coordinator', phase: 'done', input: 'Prépare la revue du portail client.',
        note: 'Les contrôles porteront sur le parcours au clavier et les textes de navigation.' },
      { step: 'keyboard', agent: 'accessibility', phase: 'done', note: 'Le focus revient au champ en erreur.' },
      { step: 'copy', agent: 'copy', phase: 'done', note: 'Les liens d’aide pointent vers les bonnes rubriques.' },
      { step: 'gather', phase: 'done' },
      { step: 'report', agent: 'reporter', phase: 'done', note: 'Clavier et liens d’aide vérifiés. Aucun point bloquant pour la version 2.4.' },
      { step: 'approve', phase: 'waiting' },
    ], request: { kind: 'approval', title: 'Valider le bilan', message: 'La navigation au clavier et les liens d’aide ont été vérifiés. Aucun point bloquant.\n\nApprouvez-vous le bilan de la version 2.4 du portail client ?', description: '', choices: ['approuver', 'refuser'] } },
  { id: 'portal-running', version: portal, projectId: 'demo-studio', name: 'Portail client 2.5',
    steps: [
      { step: 'scope', agent: 'coordinator', phase: 'done', input: 'Prépare la revue du portail client.',
        note: 'Les contrôles porteront sur le parcours au clavier et les textes de navigation.' },
      { step: 'keyboard', agent: 'accessibility', phase: 'waiting', input: 'Vérifie le parcours au clavier du portail 2.5.' },
      { step: 'copy', agent: 'copy', phase: 'waiting',
        input: 'Relis les textes de navigation du portail 2.5 avant la mise en recette.',
        note: 'Le menu et l’aide indiquent « Mon espace » en version 2.4.' },
    ], stepRequests: {
      keyboard: { kind: 'question', question: 'Le parcours de connexion avec un code temporaire fait-il partie de la livraison ?', expectedResponse: '' },
      copy: { kind: 'question', question: 'Quel nom affiche-t-on dans le menu pour le nouvel espace client ?', expectedResponse: '' },
    } },
  { id: 'brief-question', version: brief, projectId: 'demo-studio', name: 'Galerie client',
    steps: [{ step: 'write', agent: 'writer', phase: 'waiting', input: 'Galerie client — téléchargement groupé des photos et sélection des favoris' }],
    request: { kind: 'question', question: 'À qui s’adresse cette annonce ?', expectedResponse: '' } },
  { id: 'brief-snoozed', version: brief, projectId: 'demo-studio', name: 'Lancement mobile',
    snoozed: true, steps: [{ step: 'write', agent: 'writer', phase: 'waiting', input: 'Luma 2.6\nBêta-testeurs\nReprise de lecture hors ligne' }],
    request: { kind: 'question', question: 'Quelle date de mise à disposition faut-il annoncer ?', expectedResponse: '' } },
  { id: 'catalogue-paused', version: catalogue, projectId: 'demo-operations', name: 'Collection maison',
    paused: true, steps: [{ step: 'scan', agent: 'auditor', phase: 'running', input: 'Contrôler la collection maison avant son import.' }] },
  { id: 'catalogue-done', version: catalogue, projectId: 'demo-operations', name: 'Catalogue printemps', verdict: 'succeeded',
    steps: [
      { step: 'scan', agent: 'auditor', phase: 'done', input: 'Contrôler le fichier fournisseur avant la mise en vente.', note: 'BAG-02 n’a pas de prix. MUG-01 apparaît deux fois.' },
      { step: 'summarize', agent: 'reviewer', phase: 'done', note: 'Import à suspendre. Demander le prix de BAG-02 (ligne 3) et comparer les lignes 2 et 4 de MUG-01 avant de supprimer le doublon.' },
    ] },
  { id: 'catalogue-failed', version: catalogue, projectId: 'demo-operations', name: 'Catalogue accessoires', verdict: 'failed',
    steps: [{ step: 'scan', agent: 'auditor', phase: 'failed', input: 'Examiner le dernier export accessoires.', note: 'Contrôle interrompu avant la lecture du fichier. Aucun produit n’a été importé. Relancez le contrôle depuis Architect.' }] },
  { id: 'service', version: supportDesk, projectId: 'demo-support', name: 'Tasse cassée MC-1043',
    steps: [
      { step: 'sort', agent: 'triage', phase: 'done', input: brokenMug, note: brokenMugCase.triage },
      { step: 'returns', agent: 'returns', phase: 'done', input: 'Répondre sur le retour', note: brokenMugCase.reply },
      { step: 'validate', phase: 'waiting' },
    ], request: { kind: 'approval', title: 'Valider la réponse', message: brokenMugCase.reply + '\n\nValidez-vous cette réponse au client ?',
      description: '', choices: ['approuver', 'refuser'] } },
  { id: 'voice-names', version: { blueprintId: 'voice-notes', number: 1 }, projectId: 'demo-studio', name: 'Revue du prototype audio',
    steps: [
      { step: 'check', agent: 'transcriber', phase: 'done', note: 'Deux noms sont incertains à 04:12 et à 11:38.' },
      { step: 'clarify', agent: 'writer', phase: 'waiting' },
    ], request: { kind: 'question', question: 'Qui présentera le prototype jeudi (04:12) et qui vérifiera la reprise audio (11:38) ?\n\nJ’ai entendu « Ana » et « Maël ». Pouvez-vous confirmer les deux prénoms dans cet ordre ?', expectedResponse: '' } },
];

async function createRun(scene: Scene, version: BlueprintVersion, now: number, index: number) {
  const { blueprintId } = scene.version;
  const systemStartId = `demo-run-${scene.id}`;
  const authoredSource = version.document.source;
  const source = {
    owner: { projectId: ARCHIVE_RUN_PROJECT, planId: blueprintId, branch: 'versions' },
    revision: String(version.revision), sourceSha256: await sourceDigest(authoredSource),
  };
  const versions = { snapshot: '2', contract: AGSDL_CONTRACT, profile: 'macro-agsdl-030-v1', compiler: 'demo', runtime: 'demo', registry: 'demo' };
  const capture: PublicSnapshot = { systemStartId, source, versions, authoredSource, associations: {} };
  const scope = { systemStartId, source, snapshotId: `${systemStartId}-snapshot` };
  const flowInvocationId = `${systemStartId}-flow`;
  const startedAtMs = now - (index + 1) * 600_000;
  const revision = '1';
  const recordedAtMs = Math.min(now, startedAtMs + 60_000);
  const summary: PublicRunSummary030 = {
    ...scope, flowInvocationId, versions, revision, ownerStatus: 'live', stopping: false, paused: !!scene.paused,
    interruptedAt: null, verdict: scene.verdict ?? null,
    phaseCounts: [], physicalPending: '0',
    inbox: { startedAtMs, finishedAtMs: scene.verdict ? recordedAtMs : null, opened: scene.verdict !== 'succeeded',
      failedInstanceIds: [], stoppedByUser: false, threads: [] },
  };
  const document = JSON.parse(authoredSource);
  const record: Omit<ArchiveRunRecord, 'systemLabel'> = { owner: source.owner, agentNames: version.project?.settings.agentNames,
    systemStartId, version: scene.version, runName: scene.name, projectId: scene.projectId };
  const projection: RuntimeProjectionPage030 = { scope, flowInvocationId, revision, stopping: false,
    paused: summary.paused, verdict: summary.verdict, items: [], total: '0', nextPage: null };
  const humans: HumanPage030 = { scope: { systemStartId, source }, cursor: revision, total: '0', requests: [], nextPage: null };
  const run = { record, capture, summary, projection, humans };
  for (const step of scene.steps) {
    appendSteps(run, [step], recordedAtMs, scene.stepRequests?.[step.step] ?? scene.request, scene.snoozed ? now + 3_600_000 : null);
  }
  // Systems without a flow stay available for independent conversations.
  if (!document.flow && !scene.verdict) {
    for (const agent of Object.keys(document.agents ?? {})) {
      const instanceId = `thread-${agent}`;
      projection.items.push({ kind: 'instance', value: { id: instanceId, agent, selectorKind: 'shared',
        selectorName: null, currentActivationId: null, queueActivationIds: [], discarded: false } });
      summary.inbox.threads.push({ instanceId, activity: 0, activityAtMs: recordedAtMs, snoozedAtActivity: null,
        snoozeUntilMs: null, snoozedForRequest: false });
    }
    projection.total = String(projection.items.length);
  }
  updateRun(run, revision);
  return run;
}

type DemoRun = Awaited<ReturnType<typeof createRun>>;

function appendServiceMessage(projection: RuntimeProjectionPage030, agentName: string, delivery: string, messageJson: string, snapshot: BlueprintVersion) {
  const { items } = projection;
  const { prompt } = JSON.parse(messageJson);
  const instanceId = 'thread-' + agentName;
  const id = `message-${items.length}`;
  const prompts = items.flatMap(item => item.kind === 'activation' && item.value.instanceId === instanceId && item.value.message
    ? [JSON.parse(item.value.message.messageJson).prompt as string] : []).reverse();
  const workText = serviceReply(agentName, prompt, prompts, snapshot.document.annexes['resources/commandes.json']);
  items.push({ kind: 'activation', value: {
    id, instanceId, agent: agentName, step: null, phase: 'done', physical: false, stopRequested: false,
    physicalWaitGroupIds: [], context: [], pathIds: [], composeActivationIds: [], nearestFanoutIndex: null, workText,
    message: { sequence: String(items.length + 1), delivery, sender: 'host', messageJson,
      statuses: ['sent', 'delivered', 'consumed'], targetActivationId: id },
  } });
  projection.total = String(items.length);
  return id;
}

function appendSteps(run: DemoRun, steps: Scene['steps'], recordedAtMs: number, content?: HumanContent030, snoozeUntilMs: number | null = null) {
  const { scope } = run.projection;
  const { systemStartId, source } = scope;
  const { revision, inbox } = run.summary;
  const { items } = run.projection;
  const { requests } = run.humans;
  for (const { step, agent, phase, input, note } of steps) {
    const id = `activation-${step}`;
    const instanceId = agent ? `thread-${agent}` : null;
    const pending = phase === 'running' || phase === 'waiting';
    if (agent && instanceId) {
      const instance = items.find(item => item.kind === 'instance' && item.value.id === instanceId);
      if (instance?.kind === 'instance') {
        instance.value.currentActivationId = pending ? id : null;
        const thread = inbox.threads.find(item => item.instanceId === instanceId)!;
        thread.activity++;
        thread.activityAtMs = recordedAtMs;
      } else {
        items.push({ kind: 'instance', value: { id: instanceId, agent, selectorKind: 'new', selectorName: null,
          currentActivationId: pending ? id : null, queueActivationIds: [], discarded: false } });
        inbox.threads.push({ instanceId, activity: 1, activityAtMs: recordedAtMs, snoozedAtActivity: snoozeUntilMs === null ? null : 1,
          snoozeUntilMs, snoozedForRequest: snoozeUntilMs !== null });
      }
      if (phase === 'failed') inbox.failedInstanceIds.push(instanceId);
    }
    items.push({ kind: 'activation', value: {
      id, step: [step], agent: agent ?? null, instanceId, phase, physical: phase === 'running',
      physicalWaitGroupIds: [], stopRequested: false, context: [], pathIds: [], composeActivationIds: [], nearestFanoutIndex: null, workText: note,
      ...(input ? { message: { sequence: String(items.length + 1), delivery: 'queue', sender: 'host',
        messageJson: JSON.stringify({ prompt: input }), statuses: ['sent', 'delivered'], targetActivationId: id } } : {}),
    } });
    if (phase === 'waiting' && content) {
      const workId = `work-${step}`;
      const request: RunHumanRequest030 = {
        scope: { systemStartId, source }, id: `request-${systemStartId.slice('demo-run-'.length)}${requests.length ? '-' + step : ''}`, revision, workIds: [workId],
        occurrences: [{ workId, activation: { kind: 'available', scope, activationId: id } }],
        content: content.kind === 'approval'
          ? { kind: 'flowChoice', title: content.title, description: content.description,
            choices: content.choices, messageJson: JSON.stringify({ text: content.message }) }
          : content.kind === 'question'
            ? { ...content, answerContract: { kind: 'available', value: { schemaJson: '{"type":"string"}', protocol: 'Texte libre' } } }
            : content,
        state: { kind: 'open' }, clock: { kind: 'unavailable', gap: 'human-clock-observation' },
      };
      requests.push({ id: request.id, revision, status: 'open', workIds: [workId], content, flowJson: JSON.stringify(request) });
    }
  }
  items.sort((a, b) => a.kind === b.kind
    ? a.value.id.localeCompare(b.value.id) : a.kind === 'instance' ? -1 : 1);
  run.projection.total = String(items.length);
  run.humans.total = String(requests.length);
}
const sameVersion = (a: VersionKey, b: VersionKey) => a.blueprintId === b.blueprintId && a.number === b.number;
const fail = (code: string, message: string): never => { throw { code, message }; };

function updateRun(run: DemoRun, revision = String(Number(run.summary.revision) + 1)) {
  const { summary, projection, humans } = run;
  summary.revision = projection.revision = humans.cursor = revision;
  projection.paused = summary.paused;
  projection.verdict = summary.verdict;
  const phases = new Map<string, number>();
  let physical = 0;
  for (const item of projection.items) {
    if (item.kind !== 'activation') continue;
    const { phase, physical: active } = item.value;
    phases.set(phase, (phases.get(phase) ?? 0) + 1);
    if (active) physical++;
  }
  summary.phaseCounts = [...phases].map(([phase, count]) => ({ phase, count: String(count) }));
  summary.physicalPending = String(physical);
}

function finishRun(run: DemoRun, verdict: 'succeeded' | 'cancelled', now: number) {
  run.summary.verdict = verdict;
  run.summary.paused = false;
  run.summary.inbox.finishedAtMs = now;
  run.summary.inbox.opened = false;
  run.summary.inbox.stoppedByUser = verdict === 'cancelled';
  for (const item of run.projection.items) {
    if (item.kind === 'activation') {
      item.value.physical = false;
      if (item.value.phase !== 'done') item.value.phase = verdict === 'cancelled' ? 'cancelled' : 'done';
    } else if (item.kind === 'instance') item.value.currentActivationId = null;
  }
  for (const request of run.humans.requests) {
    if (request.status !== 'open') continue;
    const human = JSON.parse(request.flowJson!) as RunHumanRequest030;
    request.revision = String(Number(request.revision) + 1);
    request.status = 'cancelled';
    request.flowJson = JSON.stringify({ ...human, revision: request.revision, state: { kind: 'cancelled' } });
  }
  updateRun(run);
}

function consumeAnswers(run: DemoRun) {
  for (const request of run.humans.requests) {
    if (request.status === 'resolved') {
      const human = JSON.parse(request.flowJson!) as RunHumanRequest030;
      if (human.state.kind !== 'resolved') continue;
      request.revision = String(Number(request.revision) + 1);
      request.status = 'consumed';
      request.flowJson = JSON.stringify({ ...human, revision: request.revision, state: {
        kind: 'consumed', receiptId: crypto.randomUUID(), resolutionReceiptId: human.state.receiptId,
        resolution: human.state.resolution,
      } });
    }
  }
}

function answerRequest(run: DemoRun, input: Parameters<typeof submitExecutionHuman030>[0], playback: Playback | undefined, now: number) {
  const request = run.humans.requests.find(item => item.id === input.requestId);
  if (!playback || !request || request.status !== 'open' || request.revision !== input.expectedRevision || run.summary.verdict || run.summary.paused)
    return fail('REVISION_CONFLICT', 'La demande a changé.');
  const { answer } = input;
  const { content } = request;
  if (!(content.kind === 'approval' && answer.kind === 'approval' && content.choices.includes(answer.choice)) &&
      !(content.kind === 'question' && answer.kind === 'question' && answer.answerJson.trim()))
    return fail('INPUT_CONSTRAINT', 'La réponse ne correspond pas à la demande.');
  const human = JSON.parse(request.flowJson!) as RunHumanRequest030;
  const receiptId = crypto.randomUUID();
  const resolution = { receiptId, resolvedAtMs: String(now), accepted: true, reason: 'person',
    answer: { answer, origin: 'syntheticPerson', receivedAtMs: String(now) } } as const;
  const occurrence = human.occurrences[0]?.activation;
  const item = run.projection.items.find(row => row.kind === 'activation' &&
    occurrence?.kind === 'available' && row.value.id === occurrence.activationId);
  if (item?.kind !== 'activation' || !item.value.step) return fail('SCOPE_INVALID', 'Étape introuvable.');
  const step = item.value.step[0];
  if (answer.kind === 'question') {
    playback.answers[step] = answer.answerJson;
    if (step === 'keyboard') playback.results.keyboard = 'Périmètre du test du code temporaire — ' + answer.answerJson;
    if (step === 'copy') playback.results.copy = 'Libellé à reprendre dans le menu et l’aide — ' + answer.answerJson;
  }
  item.value.phase = 'done';
  const instance = run.projection.items.find(row => row.kind === 'instance' && row.value.id === item.value.instanceId);
  if (instance?.kind === 'instance') instance.value.currentActivationId = null;
  request.revision = String(Number(request.revision) + 1);
  request.status = 'resolved';
  request.flowJson = JSON.stringify({ ...human, revision: request.revision, state: { kind: 'resolved', receiptId, resolution } });
  if (run.humans.requests.some(other => other.status === 'open')) {
    updateRun(run);
  } else {
    consumeAnswers(run);
    completeStage(run, playback, now, answer);
  }
  return receiptId;
}

function launchPreview(key: VersionKey, version: BlueprintVersion, configuration: LaunchConfiguration | null, automaticWorkingFolder?: string): LaunchPreview {
  const { settings, files } = version.project!;
  const source = JSON.parse(version.document.source) as {
    id: string; title: string; flow?: { entry: string };
    agents: Record<string, { harness: string; permissions: string; mcpServers?: string[] }>;
    mcpServers?: Record<string, { url: string }>;
  };
  return {
    version: key, note: version.note, startMessageRequired: !!settings.startMessageRequired,
    startMessageHint: settings.entryMessageHint ?? null, launchFields: readLaunchFields(settings.launchFields),
    workingFolderMode: settings.workingFolderMode, configuration: configuration ?? { workingFolder: null },
    automaticWorkingFolder,
    folderReuseToken: null, blockers: !automaticWorkingFolder && settings.workingFolderMode === 'atLaunch' && !configuration?.workingFolder
      ? [{ code: 'workingFolderRequired', subject: source.title }] : [],
    availableModels: [], consentToken: null,
    secrets: [], agentMcp: {}, remoteMcp: {}, remoteMcpSetup: {}, mcpDirectTools: {}, mcpNotes: [],
    permissions: {
      title: source.title, authoredId: source.id, contract: AGSDL_CONTRACT, packageFormat: 'agsdl-archive-2',
      projectFormat: 'agsdl-project-2', stagedSha256: '', historyWillBeRemoved: false,
      entryPoint: source.flow?.entry ?? null, files, directCalls: [], externalReferences: [], warnings: [],
      agents: Object.fromEntries(Object.entries(source.agents).map(([id, agent]) => [id, {
        usage: source.flow ? 'reachable' : 'declaredOnly', harness: agent.harness, harnessVersion: null, model: null,
        permissions: { preset: agent.permissions, directories: {}, outside: null, reviewer: null, rules: [] },
        mcpServers: agent.mcpServers ?? [], completionCheck: null,
      }])),
      mcpServers: Object.fromEntries(Object.entries(source.mcpServers ?? {}).map(([id, server]) => [id, {
        usage: 'reachable', transport: { type: 'remote', url: server.url }, packagedFiles: [], requiredSecrets: [],
      }])),
    },
  };
}

interface DemoFlow {
  entry: string;
  steps: Record<string, { type: string; agent?: string; title?: string; description?: string; next?: string | string[] | Record<string, string | string[]> }>;
}
interface Playback {
  flow: DemoFlow;
  current: string[];
  nextAt: number;
  startMessage: string | null;
  answers: Record<string, string>;
  results: Record<string, string>;
  /** Authored decisions taken by agent steps, keyed by step. */
  routes: Record<string, string>;
  transcript?: string;
  release?: string;
}

function preparePlayback(snapshot: BlueprintVersion, startMessage: string | null, values: LaunchRequest['launchValues'] = {}): Playback {
  const { id, flow } = JSON.parse(snapshot.document.source) as { id: string; flow: DemoFlow };
  const files = snapshot.document.annexes;
  const playback: Playback = { flow, current: [], nextAt: 0, startMessage, answers: {}, results: {}, routes: {} };
  if (flow.entry === 'prioritize' && flow.steps.organize) {
    playback.results = dailyPlan(startMessage ?? '');
  } else if (id === 'catalogue') {
    const audit = inspectCatalogue(files['resources/catalogue.csv'] ?? '', values);
    if ('error' in audit) return fail('INPUT_CONSTRAINT', audit.error);
    playback.startMessage = 'Contrôler ' + (values.catalogue || 'le catalogue') + ' avant import.';
    playback.results = { scan: audit.scan, summarize: audit.report,
      archive: 'Rapport conservé dans ce fil. Le catalogue reste inchangé.\n\n' + audit.report };
  } else if (id === 'portal-review') {
    playback.release = values.release ? 'Portail client ' + values.release : 'Portail client';
    const evidence = files['resources/recette.md'] ?? '';
    const finding = (key: string) => evidence.split('\n').find(line => line.startsWith(key + ' — '))?.slice(key.length + 3);
    playback.results = {
      scope: playback.release + '. Je répartis le contrôle de la connexion entre les spécialistes du clavier et des textes.',
      keyboard: finding('Clavier') || 'Relevé clavier manquant.',
      copy: finding('Textes') || 'Relevé des textes manquant.',
    };
  } else if (id === 'support-desk') {
    const support = supportCase(startMessage ?? '', files['resources/commandes.json']);
    const referent = support.route === 'retour' ? 'returns' : 'orders';
    playback.routes.sort = support.route;
    playback.results = { sort: support.triage, [referent]: support.reply, reply: support.reply };
  } else if (id === 'voice-notes') {
    playback.transcript = startMessage?.trim() || files['resources/transcription.txt'];
    if (!playback.transcript) return fail('INPUT_CONSTRAINT', 'Ajoutez une transcription avant de lancer le compte rendu.');
    const names = unclearNames(playback.transcript);
    playback.results.check = names.length ? 'Orthographe à vérifier — ' + names.join(', ') + '.' : 'Aucun prénom incertain dans la transcription.';
  }
  return playback;
}

function portalReport({ results, release, answers }: Playback) {
  const pending = answers.copy || answers.keyboard;
  const conclusion = pending ? 'Harmoniser le menu et l’aide avant livraison.'
    : [results.keyboard, results.copy].some(line => /manquant|bloqu|échec/i.test(line))
      ? 'Reprendre les contrôles avant livraison.' : 'Aucun point bloquant.';
  return [release || 'Bilan de la revue', results.keyboard, results.copy, conclusion].join('\n\n');
}

const stepDelay = 4_000;
const asSteps = (next: string | string[] | undefined) => typeof next === 'string' ? [next] : next ?? [];
function startStage(run: DemoRun, playback: Playback, steps: string[], now: number) {
  playback.current = [...new Set(steps)].filter(step => playback.flow.steps[step] &&
    !run.projection.items.some(item => item.kind === 'activation' && item.value.step?.[0] === step));
  playback.nextAt = now + stepDelay;
  if (!playback.current.length) {
    finishRun(run, 'succeeded', now);
    return;
  }
  for (const step of playback.current) {
    const { type, agent, title, description, next } = playback.flow.steps[step];
    const names = step === 'clarify' && playback.transcript ? unclearNames(playback.transcript) : [];
    const report = playback.results.plan ?? playback.results.report ?? playback.results.summarize ?? playback.results.reply;
    const request: HumanContent030 | undefined = type === 'approval'
      ? { kind: 'approval', title: title ?? step, message: report ? report.replace(/^- /gm, '• ') + (step === 'review' ? '\n\nValidez-vous ce plan pour aujourd’hui ?' : step === 'approve'
        ? '\n\nApprouvez-vous ce bilan de la revue du portail client ?' : step === 'validate' ? '\n\nValidez-vous cette réponse au client ?' : '\n\nArchiver ce rapport ?') : '',
        description: description ?? '', choices: Object.keys(next ?? {}) }
      : names.length ? { kind: 'question', question: names.length === 1 ? 'Comment s’écrit le prénom « ' + names[0] + ' » ?'
        : 'Pouvez-vous confirmer ces prénoms dans l’ordre de la transcription ? ' + names.join(', ') + '.',
        expectedResponse: '' } : step === 'write' && !playback.transcript && playback.startMessage?.trim().split(/\n+/).length === 1
        ? { kind: 'question', question: 'À qui s’adresse cette annonce ?', expectedResponse: '' }
        : undefined;
    // A follow-up in the writer's thread is not a new message from the user.
    const input = playback.transcript && agent === 'writer' ? undefined
      : step === playback.flow.entry && playback.startMessage ? playback.startMessage
      : step === 'report' ? 'Un problème bloque-t-il la livraison du portail ?'
      : step === 'summarize' ? 'Que faut-il corriger avant l’import ?' : agent ? title : undefined;
    appendSteps(run, [{ step, agent, input, phase: request ? 'waiting' : 'running' }], now, request);
  }
  updateRun(run);
}

/** Advance one authored stage at a time. Parallel steps share a stage, so the join waits for both. */
function completeStage(run: DemoRun, playback: Playback, now: number, answer?: Parameters<typeof submitExecutionHuman030>[0]['answer']) {
  const { results, answers } = playback;
  if (playback.current.includes('report')) results.report = portalReport(playback);
  if (playback.current.includes('write')) {
    results.write = playback.transcript ? meetingReport(playback.transcript, answers.clarify)
      : deliveryBrief(playback.startMessage ?? '', answers.write);
  }
  for (const item of run.projection.items) {
    if (item.kind === 'instance') {
      item.value.currentActivationId = null;
    } else if (item.kind === 'activation' && playback.current.includes(item.value.step?.[0] ?? '')) {
      item.value.phase = 'done';
      item.value.physical = false;
      const step = item.value.step![0];
      if (results[step]) item.value.workText = results[step];
    }
  }
  const next = playback.current.flatMap(step => {
    const route = playback.flow.steps[step].next;
    if (!route || typeof route === 'string' || Array.isArray(route)) return asSteps(route);
    const choice = answer?.kind === 'approval' ? answer.choice
      : playback.routes[step] ?? (playback.transcript && step === 'check' ? (unclearNames(playback.transcript).length ? 'incertain' : 'clair') : undefined);
    return choice && Object.hasOwn(route, choice) ? asSteps(route[choice]) : [];
  });
  startStage(run, playback, next, now);
}

export function createDemoOperateExamples(
  { version, listVersions, blueprintName }: Pick<ReturnType<typeof createDemoArchitectLibrary>, 'version' | 'listVersions' | 'blueprintName'>,
  clock = Date.now,
) {
  const latestVersion = (id: string) => listVersions(id)[0]?.number;
  const now = clock();
  const playbacks = new Map<string, Playback>();
  const deliveries = new Map<string, { request: DeliveryRequest030; receipt: DeliveryReceipt030 }>();
  let records: Promise<DemoRun[]> | undefined;
  const runs = () => records ??= Promise.all(scenes.map(async (scene, index) => {
    const snapshot = version(scene.version);
    const run = await createRun(scene, snapshot, now, index);
    const active = scene.steps.filter(step => step.phase === 'waiting' || step.phase === 'running');
    if (active.length) {
      const playback = preparePlayback(snapshot, scene.steps[0]?.input ?? null, { catalogue: scene.name ?? 'Catalogue' });
      playback.current = active.map(item => item.step);
      playback.nextAt = now + stepDelay;
      if (scene.version.blueprintId === portal.blueprintId && scene.name) playback.release = scene.name;
      playbacks.set(run.record.systemStartId, playback);
    }
    return run;
  }));
  const schedules: ScheduledLaunch[] = [
    { id: 'demo-schedule-catalogue', version: catalogue, latestNumber: 2, systemLabel: 'Contrôle du catalogue',
      nextAtMs: now + 86_400_000, suspended: false, starting: false, issueCode: null, issueAtMs: null,
      configuration: { projectId: 'demo-operations', workingFolder: '/demo/operations' }, startMessage: null, launchValues: { catalogue: 'Catalogue maison' },
      modelOverrides: {}, policy: { catchUp: false, allowOverlap: false, alwaysLatest: true } },
  ];
  const defaultFolder = '/demo/Documents/Macro';
  let customFolder: string | null = null;
  const folderSetting = () => ({ path: customFolder ?? defaultFolder, custom: customFolder !== null });
  const prepare = (key: VersionKey, configuration: LaunchConfiguration | null, automatic = false) =>
    launchPreview(key, version(key), configuration, automatic ? folderSetting().path : undefined);
  function checkedLaunch(launch: LaunchRequest, automatic = false) {
    const preview = prepare(launch.version, launch.configuration, automatic);
    if (preview.blockers.length) return fail('WORKING_FOLDER_UNAVAILABLE', 'Choisis un dossier de travail.');
    const fields = preview.launchFields;
    if (fields && !parseLaunchValues(fields, new Map(Object.entries(launch.launchValues ?? {}).map(([key, value]) => [key, String(value)]))))
      return fail('INPUT_CONSTRAINT', 'Les champs de lancement sont incomplets.');
    if (!fields && preview.startMessageRequired && !launch.startMessage?.trim())
      return fail('INPUT_CONSTRAINT', 'La consigne de départ est obligatoire.');
    return preview;
  }
  const sameOwner = (a: EngineSourceOwner, b: EngineSourceOwner) =>
    a.projectId === b.projectId && a.planId === b.planId && a.branch === b.branch;
  return async (command: string, args: Record<string, unknown>) => {
    switch (command) {
      case 'architect_launch_prepare':
        return prepare(args.version as VersionKey, args.configuration as LaunchConfiguration | null, args.automaticFolder === true);
      case 'architect_launch_get_automatic_folder':
        return folderSetting();
      case 'architect_launch_set_automatic_folder':
        customFolder = args.folder as string | null;
        return folderSetting();
      case 'architect_launch_start': {
        const launch = args.request as LaunchRequest;
        const preview = checkedLaunch(launch, true);
        const snapshot = version(launch.version);
        const { flow } = JSON.parse(snapshot.document.source) as { flow?: DemoFlow };
        const run = await createRun({ id: crypto.randomUUID(), version: launch.version, projectId: launch.configuration.projectId,
          name: launch.name?.trim() || `${blueprintName(launch.version.blueprintId)} · ${new Date(clock()).toISOString().slice(0, 16)}`, steps: [] },
          snapshot, clock(), -1);
        const { systemStartId, snapshotId } = run.summary;
        if (flow && preview.permissions.entryPoint) {
          const playback = preparePlayback(snapshot, launch.startMessage, launch.launchValues);
          playbacks.set(systemStartId, playback);
          startStage(run, playback, [flow.entry], clock());
        } else if (!run.summary.inbox.threads.length) finishRun(run, 'succeeded', clock());
        (await runs()).unshift(run);
        return { identity: { systemStartId, snapshotId }, source: run.capture.source };
      }
      case 'architect_schedule_list':
        return schedules.map(schedule => ({ ...schedule, systemLabel: blueprintName(schedule.version.blueprintId), latestNumber: latestVersion(schedule.version.blueprintId) ?? schedule.version.number }));
      case 'architect_schedule_save': {
        const { id, launch, timing, policy } = args.request as Parameters<typeof architectSchedule.save>[0];
        checkedLaunch(launch);
        const index = schedules.findIndex(schedule => schedule.id === id);
        if (id !== null && index < 0) return fail('SCHEDULE_CHANGED', 'La planification a changé.');
        const previous = schedules[index];
        const scheduledId = id ?? crypto.randomUUID();
        const schedule: ScheduledLaunch = {
          id: scheduledId, version: launch.version, systemLabel: blueprintName(launch.version.blueprintId),
          latestNumber: latestVersion(launch.version.blueprintId) ?? launch.version.number,
          nextAtMs: timing?.firstAtMs ?? previous?.nextAtMs ?? null,
          suspended: previous?.suspended ?? false, starting: false, issueCode: null, issueAtMs: null,
          configuration: launch.configuration, startMessage: launch.startMessage, launchValues: launch.launchValues,
          modelOverrides: launch.modelOverrides, policy,
        };
        schedules.splice(index < 0 ? schedules.length : index, index < 0 ? 0 : 1, schedule);
        return scheduledId;
      }
      case 'architect_schedule_action': {
        const index = schedules.findIndex(schedule => schedule.id === args.id);
        if (index < 0) return fail('SCHEDULE_CHANGED', 'La planification a changé.');
        const schedule = schedules[index];
        const action = args.action as ScheduleAction;
        switch (action.kind) {
          case 'delete': schedules.splice(index, 1); break;
          case 'resume': schedule.suspended = false; break;
          case 'suspend': schedule.suspended = true; break;
          case 'dismiss':
            if (action.atMs !== schedule.issueAtMs) return fail('SCHEDULE_CHANGED', 'La planification a changé.');
            schedule.issueAtMs = null; schedule.issueCode = null;
        }
        return;
      }
      case 'architect_launch_run_systems': {
        const records = await runs();
        for (const run of records) {
          const playback = playbacks.get(run.record.systemStartId);
          if (!playback || run.summary.verdict || run.summary.paused || clock() < playback.nextAt ||
              Object.keys(run.projection.operatorWorks ?? {}).length ||
              run.humans.requests.some(request => request.status === 'open')) continue;
          completeStage(run, playback, clock());
        }
        // The native archive joins the current blueprint name, even for adapted or renamed systems.
        return records.map<ArchiveRunRecord>(({ record }) => ({ ...record, systemLabel: blueprintName(record.version.blueprintId) }));
      }
      case 'architect_execution_hidden_agents': {
        const run = (await runs()).find(item => item.record.systemStartId === args.executionId);
        return run ? version(run.record.version).project?.settings.hiddenAgentIds ?? [] : [];
      }
      case 'architect_list_uses': {
        const key = args.key as VersionKey;
        return [
          ...(await runs()).filter(run => sameVersion(run.record.version, key)).map<BlueprintUse>(run => ({ kind: 'execution', ownerId: run.record.systemStartId })),
          ...schedules.filter(schedule => sameVersion(schedule.version, key)).map<BlueprintUse>(schedule => ({ kind: 'schedule', ownerId: schedule.id })),
        ];
      }
      case 'execution_list_runs030': {
        const { owner, after, limit } = args.request as { owner: EngineSourceOwner; after?: string | null; limit?: number };
        const matching = (await runs()).filter(run => sameOwner(owner, run.record.owner));
        const start = after ? matching.findIndex(run => run.record.systemStartId === after) + 1 : 0;
        if (after && start === 0) return fail('CONFLICT', 'La liste des exécutions a changé.');
        const page = matching.slice(start, start + (limit ?? 100));
        return {
          runs: page.map(run => run.summary),
          nextCursor: start + page.length < matching.length ? page.at(-1)?.record.systemStartId ?? null : null,
        };
      }
    }
    const query = args.scope as RuntimeProjectionQuery030 | undefined;
    const input = args.input as Parameters<typeof submitExecutionHuman030>[0] | undefined;
    const request = args.request as Parameters<typeof controlExecution030>[0] & { systemStartId?: string } | undefined;
    const list = await runs();
    const run = list.find(item => item.record.systemStartId ===
      (args.systemStartId ?? query?.systemStartId ?? input?.scope.systemStartId ?? request?.scope?.systemStartId ?? request?.systemStartId));
    if (!run) return fail('NOT_FOUND', 'Exécution de démo introuvable.');
    const checkScope = (scope: HumanScope030 & { snapshotId?: string | null }) => {
      if (!sameHumanScope030(scope, run.summary) || (scope.snapshotId != null && scope.snapshotId !== run.summary.snapshotId))
        fail('SCOPE_INVALID', 'Cette exécution appartient à un autre système.');
    };
    switch (command) {
      case 'execution_deliver030': {
        const delivery = args.request as DeliveryRequest030;
        checkScope(delivery.scope);
        const { deliveryId, agentName, messageJson } = delivery;
        const key = JSON.stringify([run.summary.systemStartId, deliveryId]);
        const previous = deliveries.get(key);
        if (previous) {
          if (previous.request.agentName !== agentName || previous.request.messageJson !== messageJson ||
              previous.request.delivery !== delivery.delivery || previous.request.instance !== delivery.instance)
            return fail('CONFLICT', 'Cet envoi a déjà été enregistré.');
          return previous.receipt;
        }
        const { items } = run.projection;
        const instance = items.find(item => item.kind === 'instance' && item.value.agent === agentName &&
          item.value.selectorKind === 'shared' && !item.value.discarded);
        if (run.summary.verdict || run.summary.paused || run.summary.stopping || instance?.kind !== 'instance' ||
            delivery.instance !== null || !['steer', 'queue'].includes(delivery.delivery))
          return fail('INPUT_CONSTRAINT', 'Cet agent est indisponible.');
        const { prompt } = JSON.parse(messageJson);
        if (typeof prompt !== 'string' || !prompt.trim()) return fail('INPUT_CONSTRAINT', 'Message vide.');
        const instanceId = instance.value.id;
        const thread = run.summary.inbox.threads.find(item => item.instanceId === instanceId)!;
        thread.activity++;
        thread.activityAtMs = clock();
        const id = appendServiceMessage(run.projection, agentName, delivery.delivery, messageJson, version(run.record.version));
        updateRun(run);
        const receipt = { scope: run.projection.scope, deliveryId, eventId: id, revision: run.summary.revision };
        deliveries.set(key, { request: structuredClone(delivery), receipt });
        return receipt;
      }
      case 'execution_read_snapshot': return run.capture;
      case 'execution_read_runtime_projection030':
        checkScope(query!);
        return run.projection;
      case 'execution_read_humans030':
        checkScope(query!);
        return run.humans;
      case 'execution_read_run_correlation030': {
        const scope = args.scope as ExecutionIntentScope;
        const { systemStartId, source, flowInvocationId, versions } = run.summary;
        if (!sameOwner(scope.owner, source.owner) || scope.conversationId !== source.owner.planId)
          return fail('SCOPE_INVALID', 'Cette exécution appartient à un autre système.');
        return { key: { scope, intentId: systemStartId },
          receipt: { systemStartId, source, flowInvocationId, versions, entryDeliveryId: null } } satisfies ExecutionRunCorrelation030;
      }
      case 'execution_submit_human030':
        checkScope(input!.scope);
        const playback = playbacks.get(run.record.systemStartId);
        return answerRequest(run, input!, playback, clock());
      case 'execution_update_operate_inbox': {
        if (args.snapshotId !== run.summary.snapshotId) return fail('CONFLICT', 'L’exécution a changé.');
        const action = args.action as OperateInboxAction;
        if (action.kind === 'markOpened') {
          run.summary.inbox.opened = true;
        } else {
          const thread = run.summary.inbox.threads.find(item => item.instanceId === action.instanceId);
          if (!thread || run.summary.verdict) return fail('CONFLICT', 'Le fil a changé.');
          if (action.kind === 'snooze') {
            if (thread.activity !== action.activity || action.untilMs <= Date.now()) return fail('CONFLICT', 'Le fil a changé.');
            thread.snoozeUntilMs = action.untilMs;
            thread.snoozedAtActivity = action.activity;
            thread.snoozedForRequest = action.forRequest;
          } else {
            if (thread.snoozeUntilMs !== action.untilMs || thread.snoozedAtActivity !== action.snoozedAtActivity)
              return fail('CONFLICT', 'Le rappel a changé.');
            thread.snoozeUntilMs = thread.snoozedAtActivity = null;
            thread.snoozedForRequest = false;
          }
        }
        return;
      }
      case 'execution_control030': {
        checkScope(request!.scope);
        const { action, requestId } = request!;
        if (run.summary.verdict) return fail('OPERATOR_TRANSITION', 'Cette exécution est terminée.');
        if (!('activationId' in action)) {
          run.summary.paused = action.kind === 'pauseRun';
        } else {
          const current = run.projection.items.find(item => item.kind === 'activation' && item.value.id === action.activationId);
          if (!current || current.kind !== 'activation' || run.summary.paused)
            return fail('OPERATOR_TRANSITION', 'L’étape ne peut pas être modifiée.');
          const holding = action.kind === 'interruptWork';
          const works = run.projection.operatorWorks ??= {};
          if (holding ? !current.value.physical : works[action.activationId]?.kind !== 'held')
            return fail('OPERATOR_TRANSITION', 'L’étape a changé.');
          if (holding) works[action.activationId] = { kind: 'held' };
          else delete works[action.activationId];
          current.value.physical = !holding;
        }
        const playback = playbacks.get(run.record.systemStartId);
        if (playback) playback.nextAt = clock() + stepDelay;
        updateRun(run);
        return { eventId: requestId, revision: run.summary.revision, effectIds: [] };
      }
      case 'execution_stop':
        if (!run.summary.verdict) finishRun(run, 'cancelled', clock());
        return { kind: 'confirmed', requestId: request!.requestId };
      case 'execution_delete030':
        checkScope(query!);
        if (!run.summary.verdict) return fail('CONFLICT', 'Cette exécution est encore active.');
        playbacks.delete(run.record.systemStartId);
        list.splice(list.indexOf(run), 1);
        return;
      default: throw new Error(`Action indisponible dans cette démo (${command}).`);
    }
  };
}
