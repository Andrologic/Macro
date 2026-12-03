import { sourceDigest } from '../services/agsdlExecution/sourceDigest';
import { AGSDL_CONTRACT } from '../services/agsdl/contract';
import { ARCHIVE_RUN_PROJECT, type ArchiveRunRecord } from '../services/ipc/architectLaunch';
import type { BlueprintUse, BlueprintVersion, VersionKey } from '../services/ipc/architectLibrary';
import type { ScheduledLaunch } from '../services/ipc/architectSchedule';
import type { RunHumanRequest030, RunVerdict030 } from '../types/agsdlRunUi030';
import type {
  EngineSourceOwner, ExecutionIntentScope, ExecutionRunCorrelation030, HumanContent030, HumanPage030,
  OperateInboxAction, PublicRunSummary030, PublicSnapshot, RuntimeProjectionItem030, RuntimeProjectionPage030,
} from '../types/generated/ipc';

interface Scene {
  id: string;
  version: VersionKey;
  name: string;
  steps: Array<{ step: string; agent?: string; phase: 'done' | 'running' | 'waiting' | 'failed'; note?: string }>;
  verdict?: RunVerdict030;
  paused?: boolean;
  snoozed?: boolean;
  request?: HumanContent030;
}

const catalogue = { blueprintId: 'catalogue', number: 2 };
const portal = { blueprintId: 'portal-review', number: 1 };
const brief = { blueprintId: 'brief', number: 1 };
const scenes: Scene[] = [
  { id: 'portal-approval', version: portal, name: 'Portail 2.4 · Accord attendu',
    steps: [
      { step: 'scope', agent: 'coordinator', phase: 'done' },
      { step: 'keyboard', agent: 'accessibility', phase: 'done', note: 'Le focus revient au champ en erreur.' },
      { step: 'copy', agent: 'copy', phase: 'done', note: 'Les liens d’aide pointent vers les bonnes rubriques.' },
      { step: 'gather', phase: 'done' },
      { step: 'report', agent: 'reporter', phase: 'done' },
      { step: 'approve', phase: 'waiting' },
    ], request: { kind: 'approval', title: 'Valider le bilan', message: 'Contrôles du portail 2.4', description: 'Les deux contrôles sont terminés. Le bilan peut-il être transmis à l’équipe de livraison ?', choices: ['approuver', 'refuser'] } },
  { id: 'portal-running', version: portal, name: 'Portail 2.5 · Contrôles en parallèle',
    steps: [
      { step: 'scope', agent: 'coordinator', phase: 'done' },
      { step: 'keyboard', agent: 'accessibility', phase: 'running' },
      { step: 'copy', agent: 'copy', phase: 'running' },
    ] },
  { id: 'brief-question', version: brief, name: 'Brief d’hiver · Public à confirmer',
    steps: [{ step: 'write', agent: 'writer', phase: 'waiting' }],
    request: { kind: 'question', question: 'Ce brief s’adresse-t-il aux clients ou à l’équipe interne ?', expectedResponse: 'Le public du brief et le niveau de détail attendu.' } },
  { id: 'brief-snoozed', version: brief, name: 'Brief mobile · Rappel reporté',
    snoozed: true, steps: [{ step: 'write', agent: 'writer', phase: 'waiting' }],
    request: { kind: 'question', question: 'Quelle date de mise à disposition faut-il annoncer ?', expectedResponse: 'Une date confirmée.' } },
  { id: 'catalogue-paused', version: catalogue, name: 'Catalogue maison · En pause',
    paused: true, steps: [{ step: 'scan', agent: 'auditor', phase: 'done' }] },
  { id: 'catalogue-done', version: catalogue, name: 'Catalogue printemps · Rapport prêt', verdict: 'succeeded',
    steps: [
      { step: 'scan', agent: 'auditor', phase: 'done', note: 'Deux références en double ont été repérées.' },
      { step: 'summarize', agent: 'reviewer', phase: 'done', note: 'Le rapport contient les références et les lignes à corriger.' },
    ] },
  { id: 'catalogue-failed', version: catalogue, name: 'Catalogue accessoires · Fichier illisible', verdict: 'failed',
    steps: [{ step: 'scan', agent: 'auditor', phase: 'failed', note: 'Le fichier est vide. Fournir un CSV avec ses en-têtes.' }] },
  { id: 'voice-names', version: { blueprintId: 'voice-notes', number: 1 }, name: 'Revue produit · Noms à confirmer',
    steps: [
      { step: 'check', agent: 'transcriber', phase: 'done', note: 'Deux noms sont incertains à 04:12 et à 11:38.' },
      { step: 'clarify', agent: 'writer', phase: 'waiting' },
    ], request: { kind: 'question', question: 'Peux-tu confirmer l’orthographe d’Ana et de Maël dans cette transcription ?', expectedResponse: 'L’orthographe des deux prénoms.' } },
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
  const recordedAtMs = startedAtMs + 60_000;
  const instances: RuntimeProjectionItem030[] = [];
  const activations: RuntimeProjectionItem030[] = [];
  const threads: PublicRunSummary030['inbox']['threads'] = [];
  const failedInstanceIds: string[] = [];
  const requests: HumanPage030['requests'] = [];
  const phaseCounts = new Map<string, number>();
  for (const { step, agent, phase, note } of scene.steps) {
    phaseCounts.set(phase, (phaseCounts.get(phase) ?? 0) + 1);
    const id = `activation-${step}`;
    const instanceId = agent ? `thread-${agent}` : null;
    const pending = phase === 'running' || phase === 'waiting';
    if (agent && instanceId) {
      instances.push({ kind: 'instance', value: { id: instanceId, agent, selectorKind: 'new', selectorName: null,
        currentActivationId: pending ? id : null, queueActivationIds: [], discarded: false } });
      threads.push({ instanceId, activity: 1, activityAtMs: recordedAtMs, snoozedAtActivity: scene.snoozed ? 1 : null,
        snoozeUntilMs: scene.snoozed ? now + 3_600_000 : null, snoozedForRequest: !!scene.snoozed });
      if (phase === 'failed') failedInstanceIds.push(instanceId);
    }
    activations.push({ kind: 'activation', value: {
      id, step: [step], agent: agent ?? null, instanceId, phase, physical: phase === 'running',
      physicalWaitGroupIds: [], stopRequested: false, context: [], pathIds: [], composeActivationIds: [], nearestFanoutIndex: null, workText: note,
    } });
    if (phase === 'waiting' && scene.request) {
      const workId = `work-${step}`;
      const request: RunHumanRequest030 = {
        scope: { systemStartId, source }, id: `request-${scene.id}`, revision, workIds: [workId],
        occurrences: [{ workId, activation: { kind: 'available', scope, activationId: id } }],
        content: scene.request.kind === 'approval'
          ? { kind: 'flowChoice', title: scene.request.title, description: scene.request.description,
            choices: scene.request.choices, messageJson: JSON.stringify({ text: scene.request.message }) }
          : scene.request.kind === 'question'
            ? { ...scene.request, answerContract: { kind: 'unavailable', gap: 'human-purpose' } }
            : scene.request,
        state: { kind: 'open' }, clock: { kind: 'unavailable', gap: 'human-clock-observation' },
      };
      requests.push({ id: request.id, revision, status: 'open', workIds: [workId], content: scene.request, flowJson: JSON.stringify(request) });
    }
  }
  const items = [...instances, ...activations].sort((a, b) => a.kind === b.kind
    ? a.value.id.localeCompare(b.value.id) : a.kind === 'instance' ? -1 : 1);
  const summary: PublicRunSummary030 = {
    ...scope, flowInvocationId, versions, revision, ownerStatus: 'live', stopping: false, paused: !!scene.paused,
    interruptedAt: null, verdict: scene.verdict ?? null,
    phaseCounts: [...phaseCounts].map(([phase, count]) => ({ phase, count: String(count) })),
    physicalPending: String(scene.steps.filter(step => step.phase === 'running').length),
    inbox: { startedAtMs, finishedAtMs: scene.verdict ? recordedAtMs : null, opened: scene.verdict !== 'succeeded',
      failedInstanceIds, stoppedByUser: false, threads },
  };
  const record: ArchiveRunRecord = { owner: source.owner, systemLabel: JSON.parse(authoredSource).title,
    systemStartId, version: scene.version, runName: scene.name };
  const projection: RuntimeProjectionPage030 = { scope, flowInvocationId, revision, stopping: false,
    paused: summary.paused, verdict: summary.verdict, items, total: String(items.length), nextPage: null };
  const humans: HumanPage030 = { scope: { systemStartId, source }, cursor: revision, total: String(requests.length), requests, nextPage: null };
  return { record, capture, summary, projection, humans };
}

export function createDemoOperateExamples(version: (key: VersionKey) => BlueprintVersion, now = Date.now()) {
  let records: Promise<Awaited<ReturnType<typeof createRun>>[]> | undefined;
  const runs = () => records ??= Promise.all(scenes.map((scene, index) => createRun(scene, version(scene.version), now, index)));
  const schedules: ScheduledLaunch[] = [
    { id: 'demo-schedule-catalogue', version: catalogue, latestNumber: 2, systemLabel: 'Contrôle du catalogue',
      nextAtMs: now + 86_400_000, suspended: false, starting: false, issueCode: null, issueAtMs: null,
      configuration: { workingFolder: '/demo/helio' }, startMessage: null, launchValues: { catalogue: 'Catalogue maison' },
      modelOverrides: {}, policy: { catchUp: false, allowOverlap: false, alwaysLatest: true } },
  ];
  const sameOwner = (a: EngineSourceOwner, b: EngineSourceOwner) =>
    a.projectId === b.projectId && a.planId === b.planId && a.branch === b.branch;
  return async (command: string, args: Record<string, unknown>) => {
    switch (command) {
      case 'architect_schedule_list': return schedules;
      case 'architect_launch_run_systems': return (await runs()).map(run => run.record);
      case 'architect_execution_hidden_agents': return [];
      case 'architect_list_uses': {
        const key = args.key as VersionKey;
        const matches = (version: VersionKey) => version.blueprintId === key.blueprintId && version.number === key.number;
        return [
          ...scenes.filter(scene => matches(scene.version)).map<BlueprintUse>(scene => ({ kind: 'execution', ownerId: `demo-run-${scene.id}` })),
          ...schedules.filter(schedule => matches(schedule.version)).map<BlueprintUse>(schedule => ({ kind: 'schedule', ownerId: schedule.id })),
        ];
      }
      case 'execution_list_runs030': {
        const { owner } = args.request as { owner: EngineSourceOwner };
        return { runs: (await runs()).filter(run => sameOwner(owner, run.record.owner)).map(run => run.summary), nextCursor: null };
      }
    }
    const query = args.scope as { systemStartId?: string; snapshotId?: string } | undefined;
    const run = (await runs()).find(item => item.record.systemStartId === (args.systemStartId ?? query?.systemStartId));
    if (!run) throw { code: 'NOT_FOUND', message: 'Exécution de démo introuvable.' };
    switch (command) {
      case 'execution_read_snapshot': return run.capture;
      case 'execution_read_runtime_projection030': return run.projection;
      case 'execution_read_humans030': return run.humans;
      case 'execution_read_run_correlation030': {
        const scope = args.scope as ExecutionIntentScope;
        const { systemStartId, source, flowInvocationId, versions } = run.summary;
        if (!sameOwner(scope.owner, source.owner) || scope.conversationId !== source.owner.planId)
          throw { code: 'SCOPE_INVALID', message: 'Cette exécution appartient à un autre système.' };
        return { key: { scope, intentId: systemStartId },
          receipt: { systemStartId, source, flowInvocationId, versions, entryDeliveryId: null } } satisfies ExecutionRunCorrelation030;
      }
      case 'execution_update_operate_inbox': {
        const action = args.action as OperateInboxAction;
        if (args.snapshotId === run.summary.snapshotId && action.kind === 'markOpened') {
          run.summary.inbox.opened = true;
          return;
        }
        throw new Error('Action indisponible sur cette exécution de démo.');
      }
      default: throw new Error(`Action indisponible dans cette démo (${command}).`);
    }
  };
}
