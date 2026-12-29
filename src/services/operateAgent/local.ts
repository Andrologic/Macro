import { commandResult030, runCaptureKey030 } from '../agsdl/runGraphProjection030';
import { retainedRunValue030, type RunInspection030, type RunInspectionAccess030 } from '../agsdl/runtimeProjection030';
import { operateRunStatus } from '../operateInboxModel';
import type { TaskSnapshot } from './task';

function localResult(run: RunInspection030) {
  const { occurrences, revision, scope } = run.state;
  if (occurrences.kind !== 'ready' || occurrences.revision !== revision) return;
  for (const item of [...occurrences.value].reverse()) {
    if (runCaptureKey030(item.scope) !== runCaptureKey030(scope)) continue;
    const text = commandResult030(item)?.output || item.activation.workText;
    if (text?.trim()) return text;
  }
}

// An independent local launch owns its own history even if another launch has
// the same author, blueprint, name and version.
export function localTask(access: RunInspectionAccess030, scope: RunInspection030['state']['scope']): TaskSnapshot | undefined {
  const snapshot = access.getSnapshot();
  const read = snapshot.runs[scope.systemStartId];
  const run = read && retainedRunValue030(read);
  if (!run || runCaptureKey030(run.state.scope) !== runCaptureKey030(scope)) return;
  const { state, inbox } = run;
  const status = operateRunStatus(state.verdict, state.physicalPending, state.stopping, !!inbox?.stoppedByUser, state.paused);
  const text = localResult(run);
  return {
    scope: JSON.stringify(['local', runCaptureKey030(scope)]), focus: scope.systemStartId,
    offline: read.kind !== 'ready' || snapshot.history.kind !== 'ready',
    state: status, observedAtMs: run.observation?.atMs,
    runs: [{ id: scope.systemStartId, status, summary: text?.slice(0, 1200) }],
    async report(id) {
      return id === scope.systemStartId && text ? { text, partial: state.verdict !== 'succeeded' } : undefined;
    },
  };
}
