import { createNativeHumanRequestClient030 } from './agsdl/humanReadAccess030';
import type { HumanRequestClient030 } from './agsdl/humanRequests030';
import { createRunInspectionAccess030 } from './agsdl/runAccess030';
import { runCaptureKey030 } from './agsdl/runGraphProjection030';
import type { RunInspection030,RunInspectionAccess030 } from './agsdl/runtimeProjection030';
import { type OperateLocation } from './operateInboxModel';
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
    archiveRefreshInFlight = readArchiveRunAccess(registryGeneration, !!options?.poll).finally(() => { archiveRefreshInFlight = undefined; });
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
    .map(({ access }) => access.refreshCatalog?.({ passive: true }) ?? access.refreshHistory()));
}

async function readArchiveRunAccess(generation: number, passive: boolean): Promise<void> {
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
  await Promise.allSettled(bundles.map(({ access }) => access.refreshCatalog?.({ passive }) ?? access.refreshHistory()));
}
export {
  openWorkflowRun030, subscribeWorkflowRunTarget030, workflowRunTargetSnapshot030,
  type WorkflowRunTarget030,
} from './operateWorkspace';
