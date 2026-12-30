import { scheduleFields, taskTiming } from './schedule';
import type { TaskTiming } from '../operateSchedules';
import type { Deployment } from '../operateServerInbox';
import { invalidTool, tool, type ReadTask, type TaskSnapshot, type TaskTool } from './task';

const descriptions = {
  schedule: 'Set a new schedule. Read task_status first. Choose once, daily or weekly explicitly.',
  reschedule: 'Replace the observed schedule atomically. Preserve its recurrence unless the user changes it. Read task_status first.',
  clear_schedule: 'Remove the observed schedule. This does not stop work already running.',
  launch: 'Launch the current server version once. Never schedule or retry a launch.',
  prepare: 'Open the local launch form for this archived version. Only the user can launch it.',
  stop: 'Stop the single current run. Future departures are unaffected.',
  suspend: 'Suspend future server departures. The active run continues.',
  resume: 'Resume departures for the suspended deployment. This does not start a manual run.',
  revoke: 'Revoke the departure mandate of this deployment. This does not stop a running job.',
  pauseRun: 'Pause this local run.',
  resumeRun: 'Continue this paused local run.',
};

export type Change = keyof typeof descriptions;
export type Outcome = 'confirmed' | 'unconfirmed' | 'prepared' | 'declined' | 'changed';
export interface Command {
  kind: Change;
  /** Includes volatile authority and parameters. Never serialize into an exchange or tool result. */
  key: string;
  label: string;
  server?: string;
  version?: number;
  runId?: string;
  launchContext?: Deployment['launchContext'];
  previous?: Deployment['schedule'];
  perform(timing?: TaskTiming): Promise<Outcome>;
}
export type Proposal = Omit<Command, 'perform'> & { timing?: TaskTiming };
export interface PendingReceipt {
  kind: Change;
  key: string;
  check(): Promise<Outcome>;
}

function matching(task: TaskSnapshot | undefined, proposal: Proposal) {
  return task?.commands?.find(item => item.kind === proposal.kind && item.key === proposal.key);
}

// A model call can only interrupt the turn. No handler has an argument that
// accepts a decision, target, tool name or user-provided operation id.
export function actionTools(initial: TaskSnapshot, propose: (proposal: Proposal) => void): TaskTool[] {
  let proposed = false;
  const tools = (initial.commands ?? []).map(command => {
    const { kind, key, label, version, runId, server, launchContext, previous } = command;
    const schedules = kind === 'schedule' || kind === 'reschedule';
    return tool('propose_' + kind, 'Request human confirmation. ' + descriptions[kind], async (args, current) => {
      if (proposed || !matching(current, command)) return invalidTool;
      const timing = schedules ? taskTiming(args, previous) : undefined;
      if (schedules && !timing) return invalidTool;
      proposed = true;
      propose({ kind, key, label, version, runId, server, launchContext, previous, timing });
      return { kind: 'interrupt', result: 'Awaiting human consent. No change made.', visibleContent: 'Pending' };
    }, schedules ? scheduleFields : {}, schedules ? ['time', 'time_zone', 'repeat'] : []);
  });
  for (const receipt of initial.receipts ?? []) {
    let checked = false;
    tools.push(tool('check_' + receipt.kind + '_receipt', 'Read an existing receipt once, without resending the command.',
      async (_, task) => {
        const current = task.receipts?.find(r => r.kind === receipt.kind && r.key === receipt.key);
        if (!current || checked) return invalidTool;
        checked = true;
        try { return { kind: 'result', result: await current.check() }; }
        catch { return { kind: 'result', result: 'unconfirmed' }; }
      }));
  }
  return tools;
}

// Created only by the owning view, never passed to streamChat. Consume before
// any asynchronous work. A lost response must be reconciled via the journal.
export function decision(read: ReadTask, scope: string, proposal: Proposal) {
  let used = false;
  return async (accept: boolean): Promise<Outcome> => {
    if (used) return 'changed';
    used = true;
    if (!accept) return 'declined';
    const current = read();
    if (!current || current.offline || current.stale || current.scope !== scope) return 'changed';
    const command = matching(current, proposal);
    if (!command) return 'changed';
    if ((command.kind === 'schedule' || command.kind === 'reschedule') &&
      (!proposal.timing || proposal.timing.firstAtMs <= Date.now())) return 'changed';
    try { return await command.perform(proposal.timing); }
    catch { return 'unconfirmed'; }
  };
}
