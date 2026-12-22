import { isFlowDocumentContract } from "./agsdl/contract";
import type { TaskStatus } from '../types';
import type { RunCapture030 } from '../types/agsdlRunUi030';
import type { WorkflowAgentTaskReference,WorkflowAgentTaskState } from '../types/workflowAgentTask';
import { object,readDocument } from './agsdl/document';
import { createNativeHumanRequestClient030 } from './agsdl/humanReadAccess030';
import type { HumanRequestClient030 } from './agsdl/humanRequests030';
import { createRunInspectionAccess030 } from './agsdl/runAccess030';
import { runCaptureKey030 } from './agsdl/runGraphProjection030';
import type { RunInspection030,RunInspectionAccess030 } from './agsdl/runtimeProjection030';
import { retainedRunValue030 } from './agsdl/runtimeProjection030';
import type { AgentInstanceId,PublicProjection,PublicSnapshot,SourceRevision,SystemStartId } from './agsdlExecution/contracts';
import { compareSequence } from './agsdlExecution/invariants';
import { sourceDigest } from './agsdlExecution/sourceDigest';
import type { ArchitectPlanRecord } from './architectPlanService';
import { toServiceError } from './contracts/errors';
import type { CatalogedImplementTask } from './implementTaskCatalog';
import { workflowHumanInstances030, type OperateLocation } from './operateInboxModel';
import * as ipc from './ipc/agsdlExecution030';
import { ARCHIVE_RUN_PROJECT, architectLaunch, type ArchiveRunRecord } from './ipc/architectLaunch';

export function sameWorkflowSource030(a: { owner: WorkflowRunScope030['owner']; revision: string; sourceSha256: string }, b: { owner: WorkflowRunScope030['owner']; revision: string; sourceSha256: string }): boolean {
  return a.owner.projectId === b.owner.projectId && a.owner.planId === b.owner.planId && a.owner.branch === b.owner.branch && a.revision === b.revision && a.sourceSha256 === b.sourceSha256;
}

/** Single integration point for lot 6a. Factory creation grants no run authority.
 * Stable bundles are shared by the shell, task readers and attention observer. */
export interface WorkflowRunScope030 {
  owner: { projectId: string; planId: string; branch: string };
  conversationId?: string;
}
export interface WorkflowRunAccess030 {
  access: RunInspectionAccess030;
  systemLabel?: string;
  archiveRuns?: ReadonlyMap<string, ArchiveRunRecord>;
  location?: OperateLocation;
  humanClient?: HumanRequestClient030;
  catalogError?: { code: string; message: string };
  humanClientForRun?: (run: RunInspection030) => HumanRequestClient030 | undefined;
}
export interface WorkflowRunRegistration030 extends WorkflowRunAccess030 { scope: WorkflowRunScope030 }
let runFactory030: ((scope: WorkflowRunScope030) => WorkflowRunAccess030) | undefined;
let runAccesses030: readonly WorkflowRunRegistration030[] = [];
let registryGeneration = 0;
let archiveRefreshInFlight: Promise<void> | undefined;
let archiveRefreshFollowup: Promise<void> | undefined;
const runAccessListeners030 = new Set<() => void>();
export const subscribeWorkflowRunAccess030 = (listener: () => void) => {
  runAccessListeners030.add(listener);
  return () => { runAccessListeners030.delete(listener); };
};
export const workflowRunAccessSnapshot030 = () => runAccesses030;
export function configureWorkflowRunAccess030(factory: typeof runFactory030): void {
  if (runFactory030 === factory) return;
  registryGeneration += 1;
  projectScopes030 = undefined;
  runFactory030 = factory;
  if (!factory) runAccesses030 = [];
  runAccessListeners030.forEach(listener => listener());
}
const nativeWorkflowRunFactory030 = (scope: WorkflowRunScope030): WorkflowRunAccess030 => {
  if (!scope.conversationId) throw new Error('Native run inspection requires an intent conversation scope');
  const access = createRunInspectionAccess030({ owner: scope.owner, conversationId: scope.conversationId });
  const clients = new Map<string, HumanRequestClient030>();
  return { access, humanClientForRun: run => {
    const key = runCaptureKey030(run.state.scope);
    if (!clients.has(key)) {
      try { clients.set(key, createNativeHumanRequestClient030(run.state.scope, window.sessionStorage)); }
      catch { return undefined; }
    }
    return clients.get(key);
  } };
};
/** Called before task discovery during production bootstrap. */
export function configureProductionWorkflowRunAccess030(): void {
  configureWorkflowRunAccess030(nativeWorkflowRunFactory030);
}
export function getWorkflowRunAccess030(scope: WorkflowRunScope030): WorkflowRunAccess030 | undefined {
  const key = JSON.stringify([scope.owner.projectId, scope.owner.planId, scope.owner.branch, scope.conversationId ?? null]);
  const existing = runAccesses030.find(item => JSON.stringify([item.scope.owner.projectId, item.scope.owner.planId, item.scope.owner.branch, item.scope.conversationId ?? null]) === key);
  if (existing) return existing;
  if (!runFactory030) return;
  const bundle: WorkflowRunRegistration030 = { scope, ...runFactory030(scope) };
  runAccesses030 = [...runAccesses030, bundle];
  runAccessListeners030.forEach(listener => listener());
  return bundle;
}
export function refreshArchiveRunAccess(options?: { poll?: boolean }): Promise<void> {
  const pending = archiveRefreshInFlight;
  if (!pending) {
    archiveRefreshInFlight = readArchiveRunAccess(registryGeneration).finally(() => { archiveRefreshInFlight = undefined; });
    return archiveRefreshInFlight;
  }
  if (options?.poll) return pending;
  archiveRefreshFollowup ??= pending.catch(() => undefined).then(() => {
    archiveRefreshFollowup = undefined;
    return refreshArchiveRunAccess();
  });
  return archiveRefreshFollowup;
}

let projectScopes030: Promise<void> | undefined;
/** Runs launched from a project, before the blueprint library. Nothing starts
 * there any more, so their scopes are discovered once and then only refreshed. */
export async function refreshProjectRunAccess030(): Promise<void> {
  const generation = registryGeneration;
  projectScopes030 ??= ipc.listExecutionProjectScopes030().then(scopes => {
    if (generation === registryGeneration) scopes.forEach(getWorkflowRunAccess030);
  }).catch(error => { projectScopes030 = undefined; throw error; });
  await projectScopes030;
  await Promise.allSettled(runAccesses030
    .filter(({ scope, location }) => scope.owner.projectId !== ARCHIVE_RUN_PROJECT && location?.kind !== 'remote')
    .map(({ access }) => access.refreshCatalog?.() ?? access.refreshHistory()));
}

async function readArchiveRunAccess(generation: number): Promise<void> {
  const records = await architectLaunch.runRecords();
  if (generation !== registryGeneration) return;
  const groups = new Map<string, ArchiveRunRecord[]>();
  for (const run of records) {
    const runs = groups.get(run.owner.planId);
    if (runs) runs.push(run);
    else groups.set(run.owner.planId, [run]);
  }
  if (!groups.size && !runAccesses030.some(entry => entry.scope.owner.projectId === ARCHIVE_RUN_PROJECT)) return;
  const bundles = [...groups.values()].flatMap(runs => {
    const first = runs[0];
    const existing = getWorkflowRunAccess030({ owner: first.owner, conversationId: first.owner.planId });
    if (!existing) return [];
    existing.systemLabel = first.systemLabel;
    existing.archiveRuns = new Map(runs.map(run => [run.systemStartId, run]));
    return [existing];
  });
  runAccesses030 = runAccesses030.filter(entry =>
    entry.scope.owner.projectId !== ARCHIVE_RUN_PROJECT || groups.has(entry.scope.owner.planId));
  runAccessListeners030.forEach(listener => listener());
  await Promise.allSettled(bundles.map(({ access }) => access.refreshCatalog?.() ?? access.refreshHistory()));
}
export {
  openWorkflowRun030, subscribeWorkflowRunTarget030, workflowRunTargetSnapshot030,
  type WorkflowRunTarget030,
} from './operateWorkspace';
export type WorkflowCapture = PublicSnapshot | RunCapture030;
export const isCapture030 = (snapshot: WorkflowCapture): snapshot is RunCapture030 => isFlowDocumentContract(snapshot.versions.contract);
export async function workflowAccessForCapture030(snapshot: RunCapture030, conversationId?: string): Promise<WorkflowRunAccess030> {
  if (snapshot.versions.snapshot !== '2' || snapshot.versions.profile !== 'macro-agsdl-030-v1') throw new Error('Unsupported workflow capture');
  // Metadata and registry scopes are candidates only. Lot 6a alone verifies the
  // conversation through the versioned intent and native start030 receipt.
  const candidates = runAccesses030.filter(item => sameWorkflowOwner030(item.scope.owner, snapshot.source.owner) &&
    (!conversationId || item.scope.conversationId === conversationId));
  const candidate = conversationId ? getWorkflowRunAccess030({ owner: snapshot.source.owner, conversationId }) :
    candidates.find(item => {
      const read = item.access.getSnapshot().runs[snapshot.systemStartId];
      const retained = read && retainedRunValue030(read);
      return retained && sameWorkflowSource030(retained.capture.source, snapshot.source);
    }) ?? (candidates.length === 1 ? candidates[0] : undefined);
  if (!candidate) throw new Error('Run inspection access unavailable');
  await candidate.access.refreshRun(snapshot.systemStartId);
  const read = candidate.access.getSnapshot().runs[snapshot.systemStartId];
  if (!read || read.kind !== 'ready') throw new Error('Incomplete workflow projection');
  const inspection = read.value;
  if (inspection.capture.systemStartId !== snapshot.systemStartId || !sameWorkflowSource030(inspection.capture.source, snapshot.source) ||
      inspection.capture.authoredSource !== snapshot.authoredSource || inspection.state.scope.systemStartId !== snapshot.systemStartId ||
      !sameWorkflowSource030(inspection.state.scope.source, snapshot.source)) throw new Error('Workflow capture differs');
  return candidate;
}
const sameWorkflowOwner030 = (a: WorkflowRunScope030['owner'], b: WorkflowRunScope030['owner']) =>
  a.projectId === b.projectId && a.planId === b.planId && a.branch === b.branch;
export async function readWorkflowRun030(snapshot: RunCapture030, conversationId?: string): Promise<RunInspection030> {
  const bundle = await workflowAccessForCapture030(snapshot, conversationId);
  return retainedRunValue030(bundle.access.getSnapshot().runs[snapshot.systemStartId])!;
}

/** Known phases use native task states. Unrecognized phases remain readable. */
const workflowPhaseStates030 = {
  ready: 'active', queued: 'queued', deferred: 'queued', running: 'active', body: 'active', group: 'active',
  done: 'completed', preparing: 'active', barrier: 'active', stopping: 'stopRequested',
  steering: 'active', withdrawingSteer: 'stopRequested',
} as const satisfies Record<string, WorkflowAgentTaskState>;

export const workflowAgentTaskId = (system: string, agent: string): string =>
  `task:agsdl:v1:${encodeURIComponent(system)}:${encodeURIComponent(agent)}`;
export const isWorkflowAgentTask = (task: { task_source?: string; workflow_execution?: WorkflowAgentTaskReference } | null | undefined): boolean =>
  task?.task_source === 'agsdl' && task.workflow_execution !== undefined;
export const isWorkflowPlan = (plan: ArchitectPlanRecord): boolean =>
  plan.agsdl?.design?.kind === 'system' && !!plan.agsdl.design.origin?.branchName;

export interface WorkflowAgentTaskPorts {
  runs: typeof ipc.listExecutionRuns030;
  snapshot: typeof ipc.readExecutionSnapshot030;
  inspect?: typeof readWorkflowRun030;
}
const nativePorts: WorkflowAgentTaskPorts = { runs: ipc.listExecutionRuns030, snapshot: ipc.readExecutionSnapshot030 };
const statuses: Record<WorkflowAgentTaskState, TaskStatus> = { idle: 'Blocked', queued: 'Pending', active: 'InProgress',
  approval: 'AwaitingResponse', uncertain: 'Blocked', stopRequested: 'Blocked', stopped: 'Blocked', completed: 'Completed', failed: 'Failed' };

export function projectWorkflowAgentTasks030(plan: ArchitectPlanRecord, inspection: RunInspection030): CatalogedImplementTask[] {
  const { capture, state } = inspection;
  const owner = capture.source.owner;
  if (owner.planId !== plan.id || owner.branch !== plan.targetBranch ||
      !(plan.projectIds ?? (plan.projectId ? [plan.projectId] : [])).includes(owner.projectId) ||
      state.scope.systemStartId !== capture.systemStartId || !sameWorkflowSource030(state.scope.source, capture.source)) throw new Error('Workflow project scope differs');
  if (state.occurrences.kind !== 'ready' || state.occurrences.revision !== state.revision) throw new Error('Incomplete workflow projection');
  const occurrences = state.occurrences.value;
  const humans = state.humans.kind === 'ready' ? state.humans.value : []; // Unavailable does not attest an empty queue.
  const activationIds = new Set<string>();
  for (const item of occurrences) {
    if (runCaptureKey030(item.scope) !== runCaptureKey030(state.scope) || activationIds.has(item.activation.id)) throw new Error('Workflow occurrence scope differs');
    activationIds.add(item.activation.id);
  }
  const waiting = new Set(humans.filter(request => request.state.kind === 'open')
    .flatMap(request => [...workflowHumanInstances030(inspection, request)]));
  const ids = new Set<string>();
  return state.instances.map((instance, index) => {
    if (!instance.id || ids.has(instance.id)) throw new Error('Duplicate native Agent');
    ids.add(instance.id);
    const items = occurrences.filter(item => item.activation.instanceId === instance.id);
    const attention = waiting.has(instance.id);
    const physical = items.some(item => item.activation.physical);
    const active = instance.currentActivationId !== null || physical;
    const phaseStates: Readonly<Record<string, WorkflowAgentTaskState>> = workflowPhaseStates030;
    const phases = items.map(({ activation }) =>
      Object.hasOwn(phaseStates, activation.phase) ? phaseStates[activation.phase] : 'uncertain');
    const taskState: WorkflowAgentTaskState = attention ? 'approval' : active ? state.stopping ? 'stopRequested' : 'active'
      : phases.includes('uncertain') ? 'uncertain' : phases.includes('stopRequested') ? 'stopRequested'
      : phases.includes('active') ? 'active' : instance.queueActivationIds.length > 0 || phases.includes('queued') ? 'queued'
      : phases.length ? 'completed' : 'idle';
    const reference: WorkflowAgentTaskReference = {
      systemStartId: capture.systemStartId as SystemStartId, source: capture.source as SourceRevision,
      agentInstanceId: instance.id as AgentInstanceId, agentName: instance.agent, cursor: state.revision as WorkflowAgentTaskReference['cursor'],
      state: taskState, activationIds: items.map(item => item.activation.id as WorkflowAgentTaskReference['activationIds'][number]),
      interactionRequired: attention || taskState === 'uncertain',
    };
    return { id: workflowAgentTaskId(capture.systemStartId, instance.id), plan_id: plan.id, project_id: owner.projectId,
      project_ids: [owner.projectId], context_project_ids: [], title: instance.agent, description: '', status: statuses[taskState],
      dependencies: [], estimated_changes: [], workflow_execution: reference, task_source: 'agsdl',
      plan_title: plan.label || plan.title, plan_status: plan.status, plan_storage_branch: owner.branch, plan_target_branch: owner.branch,
      plan_target_branches_by_project_id: { [owner.projectId]: owner.branch }, draft: false, standalone_kind: 'legacy', task_kind: null,
      base_branch: owner.branch, feature_slug: null, conversation_id: null, archived_at: plan.archivedAt ?? null, archive_reason: null,
      merged_at: null, assigned_branch: owner.branch, branch_name: owner.branch, branch_id: null, branch_task_index: index,
      blocked_by_task_ids: [], blocked_by: [], is_blocked: statuses[taskState] === 'Blocked', is_ready: false,
      needs_revalidation: false, sequence_index: index, execution_targets: [] };
  });
}

async function tasksForCapture(plan: ArchitectPlanRecord, snapshot: WorkflowCapture, ports: WorkflowAgentTaskPorts) {
  if (await sourceDigest(snapshot.authoredSource) !== snapshot.source.sourceSha256) throw new Error('Workflow capture differs');
  if (isCapture030(snapshot)) return projectWorkflowAgentTasks030(plan, await (ports.inspect ?? readWorkflowRun030)(snapshot, plan.conversationId));
  throw new Error('Unsupported AgSDL execution edition.');
}

export function staleWorkflowTask(task: CatalogedImplementTask): CatalogedImplementTask {
  if (!isWorkflowAgentTask(task) || task.workflow_execution?.stale) return task;
  return { ...task, status: 'Blocked', is_blocked: true,
    workflow_execution: { ...task.workflow_execution!, stale: true, interactionRequired: true } };
}

/** Refuse delayed native reads instead of overwriting a newer projection. */
export function retainWorkflowTaskOrder(previous: readonly CatalogedImplementTask[], next: CatalogedImplementTask[]): CatalogedImplementTask[] {
  const byId = new Map(previous.map(task => [task.id, task]));
  return next.map(task => {
    const old = byId.get(task.id)?.workflow_execution;
    const ref = task.workflow_execution;
    if (old && ref && (!sameWorkflowSource030(old.source, ref.source) || old.agentInstanceId !== ref.agentInstanceId ||
      compareSequence(ref.cursor, old.cursor) < 0)) throw new Error('Workflow Task projection regressed');
    return task;
  });
}

function hasWorkflowSource030(plan: ArchitectPlanRecord): boolean {
  if (!plan.agsdl?.source) return false;
  try { return isFlowDocumentContract(readDocument(plan.agsdl.source).contract); }
  catch { return false; }
}
function setWorkflowCatalogError030(bundle: WorkflowRunAccess030, error: unknown): void {
  const failure = error === undefined ? undefined : toServiceError(error);
  const next = failure && { code: failure.code, message: failure.message };
  if (bundle.catalogError?.code === next?.code && bundle.catalogError?.message === next?.message) return;
  bundle.catalogError = next;
  runAccesses030 = [...runAccesses030];
  runAccessListeners030.forEach(listener => listener());
}

/** Full native pagination is required before deriving completion or absence.
 * No status is persisted outside SQLite and no execution is dispatched here. */
export async function loadWorkflowAgentTasks(plans: ArchitectPlanRecord[], projectIds: string[] | null,
  ports: WorkflowAgentTaskPorts = nativePorts): Promise<CatalogedImplementTask[]> {
  const tasks = new Map<string, CatalogedImplementTask>();
  const seenPlans = new Set<string>();
  // The durable owner is independent of mutable design kind and provenance.
  for (const plan of plans) {
    const planKey = JSON.stringify([plan.targetBranch, plan.id]);
    if (seenPlans.has(planKey)) continue;
    seenPlans.add(planKey);
    for (const projectId of plan.projectIds ?? (plan.projectId ? [plan.projectId] : [])) {
      if (projectIds && !projectIds.includes(projectId)) continue;
      const owner = { projectId, planId: plan.id, branch: plan.targetBranch };
      if (plan.conversationId && hasWorkflowSource030(plan)) {
        let bundle: WorkflowRunAccess030 | undefined;
        const project = (inspection: RunInspection030, stale = false) => {
          for (const task of projectWorkflowAgentTasks030(plan, inspection)) {
            tasks.set(task.id, stale ? staleWorkflowTask(task) : task);
          }
        };
        try {
          bundle = getWorkflowRunAccess030({ owner, conversationId: plan.conversationId });
          if (!bundle) throw new Error('Run inspection access unavailable');
          bundle.systemLabel = plan.label || plan.title;
          const previousRuns = bundle.access.getSnapshot().runs;
          try {
            if (bundle.access.refreshCatalog) await bundle.access.refreshCatalog();
            else await bundle.access.refreshHistory();
          } catch (error) {
            // Admission is independent of inspection. A completed history can
            // publish fresh instances even when reading the intentions fails.
            const snapshot = bundle.access.getSnapshot();
            const current = snapshot.history.kind === 'ready' && Boolean(bundle.access.refreshCatalog);
            for (const [id, read] of Object.entries(current ? snapshot.runs : previousRuns)) {
              if (snapshot.history.kind === 'ready' && !Object.hasOwn(snapshot.runs, id)) continue;
              const inspection = retainedRunValue030(read);
              if (inspection) project(inspection, !current || read.kind !== 'ready');
            }
            throw error;
          }
          const { history, runs, runFailures } = bundle.access.getSnapshot();
          if (history.kind !== 'ready') throw new Error('Incomplete workflow history');
          let runError: unknown;
          if (bundle.access.refreshCatalog) {
            const ids = new Set([...history.value.map(run => run.scope.systemStartId), ...Object.keys(runFailures)]);
            for (const id of ids) {
              if (!Object.hasOwn(runs, id)) continue;
              const read = runs[id];
              const inspection = retainedRunValue030(read);
              if (!inspection) continue;
              try { project(inspection, read.kind !== 'ready'); }
              catch (error) { runError = error; }
            }
          } else {
            for (const run of history.value) {
              try { project(await readWorkflowRun030(run.capture, plan.conversationId)); }
              catch (error) { runError = error; }
            }
          }
          setWorkflowCatalogError030(bundle, runError);
        } catch (error) {
          // A failed 030 reader must not discard independently loaded legacy tasks.
          if (bundle) setWorkflowCatalogError030(bundle, error);
        }
      } else {
        let after: string | null = null;
        const cursors = new Set<string>(), runs = new Set<string>();
        do {
          const page = await ports.runs({ owner, after, limit: 100 });
          for (const run of page.runs) {
            if (runs.has(run.systemStartId)) throw new Error('Repeated workflow run');
            runs.add(run.systemStartId);
            const snapshot = await ports.snapshot(run.systemStartId as SystemStartId);
            if (snapshot.systemStartId !== run.systemStartId || !sameWorkflowSource030(snapshot.source, run.source as SourceRevision) ||
              snapshot.source.owner.projectId !== owner.projectId || snapshot.source.owner.planId !== owner.planId ||
              snapshot.source.owner.branch !== owner.branch) throw new Error('Workflow capture differs');
            for (const task of await tasksForCapture(plan, snapshot, ports)) tasks.set(task.id, task);
          }
          after = page.nextCursor;
          if (after && cursors.has(after)) throw new Error('Repeated workflow cursor');
          if (after) cursors.add(after);
        } while (after);
      }
    }
  }
  return [...tasks.values()];
}

export function workflowTaskAgentPaths(snapshot: PublicSnapshot, projection: PublicProjection): Record<string, AgentInstanceId> {
  const paths: Record<string, AgentInstanceId> = {};
  const doc = readDocument(snapshot.authoredSource);
  const instances = new Map(projection.agents.map(agent => [agent.agentName, agent.agentInstanceId]));
  const escape = (value: string) => value.replaceAll('~', '~0').replaceAll('/', '~1');
  for (const [name, instance] of instances) paths[`/agents/${escape(name)}`] = instance;
  for (const [name, value] of Object.entries(object(object(doc.flow).steps))) {
    const step = object(value);
    const instance = typeof step.agent === 'string' && instances.get(step.agent);
    if (step.type === 'agent' && instance) paths[`/flow/steps/${escape(name)}`] = instance;
  }
  return paths;
}
