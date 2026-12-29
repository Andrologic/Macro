import { callFailure030, commandResult030, runCaptureKey030 } from '../agsdl/runGraphProjection030';
import { retainedRunValue030, type RunInspection030, type RunInspectionAccess030 } from '../agsdl/runtimeProjection030';
import { operateRunStatus } from '../operateInboxModel';
import type { TaskSnapshot } from './task';
import type { Command } from './actions';
import { runOperatorAction030 } from '../agsdl/operator030';
import type { VersionKey } from '../ipc/architectLibrary';
import { controlOperateRun, terminateOperateRun } from '../../stores/useOperateInboxStore';
import { useArchitectLaunchStore } from '../../stores/useArchitectLaunchStore';

type LocalContext = { label: string; version?: VersionKey; conversationId?: string };

function localActions(run: RunInspection030, { label, version, conversationId }: LocalContext): Command[] {
  const { state } = run;
  const { scope } = state;
  const target = { scope, conversationId };
  const key = JSON.stringify([runCaptureKey030(scope), state.revision, state.verdict, state.paused, label, version, conversationId]);
  const common = { key, label, version: version?.number, runId: scope.systemStartId };
  if (state.verdict && version) return [{
    ...common, kind: 'prepare', async perform() {
      const store = useArchitectLaunchStore.getState();
      if (store.window) return 'changed';
      store.open(version);
      return 'prepared';
    },
  }];
  if (state.stopping || state.verdict !== null || state.ownerStatus !== 'live') return [];
  const commands: Command[] = [{
    ...common, kind: 'stop', async perform() {
      await terminateOperateRun({ ...target, key: JSON.stringify([null, runCaptureKey030(scope)]), canTerminate: true });
      return 'confirmed';
    },
  }];
  const action = runOperatorAction030(run);
  if (action?.kind === 'pauseRun' || action?.kind === 'resumeRun') commands.push({
    ...common, kind: action.kind, async perform() {
      await controlOperateRun(target, action);
      return 'confirmed';
    },
  });
  return commands;
}

function localResult(run: RunInspection030) {
  const { occurrences, revision, scope } = run.state;
  if (occurrences.kind !== 'ready' || occurrences.revision !== revision) return;
  for (const item of [...occurrences.value].reverse()) {
    if (runCaptureKey030(item.scope) !== runCaptureKey030(scope)) continue;
    const failure = callFailure030(item);
    if (failure) return failure.code;
    const text = commandResult030(item)?.output || item.activation.workText;
    if (text?.trim()) return text;
  }
}

// An independent local launch owns its own history even if another launch has
// the same author, blueprint, name and version.
export function localTask(access: RunInspectionAccess030, scope: RunInspection030['state']['scope'], context?: LocalContext): TaskSnapshot | undefined {
  const snapshot = access.getSnapshot();
  const read = snapshot.runs[scope.systemStartId];
  const run = read && retainedRunValue030(read);
  if (!run || runCaptureKey030(run.state.scope) !== runCaptureKey030(scope)) return;
  const { state, inbox } = run;
  const status = operateRunStatus(state.verdict, state.physicalPending, state.stopping, !!inbox?.stoppedByUser, state.paused);
  const text = localResult(run);
  const offline = read.kind !== 'ready' || snapshot.history.kind !== 'ready';
  return {
    scope: JSON.stringify(['local', runCaptureKey030(scope)]), focus: scope.systemStartId,
    offline, commands: context && !offline ? localActions(run, context) : [],
    state: status, observedAtMs: run.observation?.atMs,
    runs: [{ id: scope.systemStartId, status, summary: text?.slice(0, 1200) }],
    async report(id) {
      return id === scope.systemStartId && text ? { text, partial: state.verdict !== 'succeeded' } : undefined;
    },
  };
}
