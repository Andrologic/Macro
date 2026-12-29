import type { OperateRunStatus } from '../operateInboxModel';
import type { ToolCallResolution } from '../ai/contracts';
import { buildMCPToolId } from '../mcp/identifiers';
import type { MCPTool } from '../../types';
import type { Deployment } from '../operateServerInbox';
import type { Command, PendingReceipt } from './actions';

// Explicit opt-in for the pilot, including a packaged QA WebView.
export const taskAgentEnabled = import.meta.env.VITE_MACRO_TASK_AGENT === '1';

export interface Passage {
  id: string;
  status: OperateRunStatus;
  startedAtMs?: number;
  version?: number;
  summary?: string;
}

export interface TaskSnapshot {
  /** Stable across sessions, distinct from the short-lived authority to read it. */
  scope: string;
  focus?: string;
  offline: boolean;
  observedAtMs?: number;
  stale?: boolean;
  state: string;
  commands?: Command[];
  receipts?: PendingReceipt[];
  launch?: { state: string; runId?: string };
  mandate?: string;
  schedule?: (NonNullable<Deployment['schedule']> & { departure?: 'next' | 'held' | 'unconfirmed' }) | null;
  runs: Passage[];
  truncated?: boolean;
  report(id: string): Promise<{ text: string; partial: boolean } | undefined>;
}

export type ReadTask = () => TaskSnapshot | undefined;
export type TaskTool = {
  definition: MCPTool;
  call(args: Record<string, unknown>, task: TaskSnapshot): Promise<ToolCallResolution>;
};

export function tool(name: string, description: string, call: TaskTool['call'],
  properties: Record<string, unknown> = {}, required: string[] = []): TaskTool {
  const serverId = 'macro_operate';
  return {
    definition: {
      id: buildMCPToolId(serverId, name), serverId, name, description, enabled: true,
      inputSchema: { type: 'object', additionalProperties: false, properties, required },
    },
    call,
  };
}

export const invalidTool: ToolCallResolution = {
  kind: 'result', isError: true, errorKind: 'validation', result: 'Unavailable target or invalid arguments. Do not retry automatically.',
};

export function readTools(): TaskTool[] {
  return [
    tool('task_status', 'Read the selected task, schedule, next passage and observation time. A held or unconfirmed deadline is not a promised launch.', async (_, task) => ({
      kind: 'result', result: JSON.stringify({ state: task.state, selected_run: task.focus, observed_at_ms: task.observedAtMs,
        local_time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone, now: new Date().toISOString(),
        schedule: task.schedule && {
          next_at: new Date(task.schedule.nextAtMs).toISOString(), time_zone: task.schedule.timeZone,
          departure: task.schedule.departure, repeat: task.schedule.repeat,
        },
        stale: task.stale, launch: task.launch, mandate: task.mandate, pending_receipts: task.receipts?.map(item => item.kind) }),
    })),
    tool('list_runs', 'List observed runs for this task. Use the exact returned id for read_report. Missing dates do not imply order.', async (_, task) => ({
      kind: 'result', result: JSON.stringify({
        runs: task.runs.slice(0, 60).map(({ id, status, version, startedAtMs }) => ({ id, status, version, startedAtMs })),
        truncated: !!task.truncated || task.runs.length > 60, stale: task.stale,
      }),
    })),
    tool('read_report', 'Read one authorized report. Cite its date or id. A partial report is not a complete result.',
      async ({ run_id: id }, task) => {
        if (typeof id !== 'string' || !task.runs.some(run => run.id === id)) return invalidTool;
        const report = await task.report(id);
        if (!report) return invalidTool;
        return { kind: 'result', result: JSON.stringify({
          id, text: report.text.slice(0, 16000), partial: report.partial || report.text.length > 16000,
        }) };
      }, { run_id: { type: 'string' } }, ['run_id']),
  ];
}

// The catalogue belongs to one turn. Never fall back to a user-configured MCP server.
export function taskMcp(tools: TaskTool[], read: ReadTask, scope: string, signal: AbortSignal) {
  const current = () => {
    const task = !signal.aborted && read();
    return task && task.scope === scope && !task.offline ? task : undefined;
  };
  return {
    mcpTools: tools.map(item => item.definition),
    allowedToolIds: tools.map(item => item.definition.id),
    async onToolCall(id: string, args: Record<string, unknown>): Promise<ToolCallResolution> {
      const item = tools.find(t => t.definition.id === id);
      const task = current();
      if (!item || !task || !args || typeof args !== 'object' || Array.isArray(args)) return invalidTool;
      const schema = item.definition.inputSchema!;
      const fields = Object.keys(schema.properties as object);
      if (Object.keys(args).some(key => !fields.includes(key))
        || (schema.required as string[]).some(key => !Object.hasOwn(args, key))) return invalidTool;
      const result = await item.call(args, task);
      return current() ? result : invalidTool;
    },
  };
}
