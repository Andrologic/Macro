import { CONTRACT, operationPolicy, type Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { PilotClientError } from './macroPilot/clientError';
import type { MandatePort } from './operateMandates';
import { matchesServerSnapshot, type Binding, type Deployment, type OperateServerRead } from './operateServerInbox';

type Snapshot = OperateServerRead['snapshot'];
export type OperateInventory = Omit<Snapshot, 'deployments'> & {
  deployments: readonly Omit<Deployment, 'mandateRead'>[];
};

const operation = 'inventory.read';
const { permission, capability } = operationPolicy({ operation });

function samePermissions(expected: readonly string[], actual: readonly string[]) {
  return expected.length === actual.length && expected.every(right => actual.includes(right));
}

export function canReadOperateInventory(port: MandatePort, binding: Binding, permissions: readonly string[]) {
  const live = port.permissions;
  return port.usage === 'personal' && port.isCurrent(binding)
    && !!permission && live.includes(permission) && !!capability && port.capabilities.includes(capability)
    && samePermissions(permissions, live);
}

export async function readOperateInventory(port: MandatePort, binding: Binding, scheduleDetails = false): Promise<OperateInventory> {
  const scope = { ...binding };
  const { account_id, instance_id, generation, origin } = scope;
  const permissions = [...port.permissions];
  const runsReadable = permissions.includes('runs.read');
  const deploymentsReadable = permissions.includes('deployments.read');
  const context = runsReadable || (deploymentsReadable &&
    (permissions.includes('runs.launch') || permissions.includes('schedules.manage')));

  async function read(withContext: boolean, withDepartures: boolean, details = false): Promise<{ result: Wire; guarded: boolean }> {
    const body = { ...(details && { include_schedule_details: true }), ...(withContext && { include_context: true }), ...(withDepartures && { include_departures: true }) };
    const request = { contract: CONTRACT, type: 'request', operation, request_id: crypto.randomUUID(),
      account_id, instance_id, rights_generation: generation, body };
    if (!canReadOperateInventory(port, scope, permissions) || !port.contract.validateMessage(request).valid) {
      throw new Error('unavailable');
    }
    let response: Wire;
    try {
      response = await port.sealed(request);
    } catch (error) {
      // Older servers reject unknown fields when opening a sealed request. Drop
      // one extension at a time, checking the same grant and using a fresh id.
      if (!(error instanceof PilotClientError) || error.code !== 'unavailable'
        || (!details && !withContext && !withDepartures) || !canReadOperateInventory(port, scope, permissions)) throw error;
      if (details) return read(withContext, withDepartures);
      return read(false, withContext && withDepartures);
    }
    if (!canReadOperateInventory(port, scope, permissions) || !port.contract.validateExchange(request, response).valid
      || response.type !== 'response') throw new Error('invalid_response');
    return { result: response.result, guarded: details };
  }

  const { result, guarded } = await read(context, runsReadable && deploymentsReadable,
    scheduleDetails && deploymentsReadable && permissions.includes('schedules.manage'));
  const { space_id, server_label, observed_at, rights, deployments, runs, runs_truncated } = result;
  const observedAtMs = Date.parse(observed_at);
  const identity = { origin, space_id, rights };
  if (!matchesServerSnapshot(scope, identity) || !matchesServerSnapshot(binding, identity)
    || !Number.isFinite(observedAtMs) || !samePermissions(rights.permissions, permissions)) throw new Error('inventory_scope');

  return {
    origin, space_id, serverLabel: server_label, observedAtMs, rights: { ...rights, permissions },
    runsTruncated: runs_truncated,
    deployments: (deployments ?? []).map((item: Wire) => {
      const { deployment_id, revision, version, state, label, plan_sha256, mandate_id, schedule, last_result, active_run_id } = item;
      return { deployment_id, revision, version, state, label, plan_sha256, mandate_id,
        ...(item.launch_context && { launchContext: item.launch_context }),
        ...(item.departures && { departureHistory: item.departures.map((entry: Wire) => ({
          firstDueAtMs: entry.first_due_at_ms, dueAtMs: entry.due_at_ms, reason: entry.reason,
          ...(entry.blocking_run_id && { blockingRunId: entry.blocking_run_id }),
        })) }),
        ...(guarded && { scheduleGuarded: true }),
        ...(schedule && { schedule: { nextAtMs: schedule.next_at_ms, timeZone: schedule.time_zone,
          ...(schedule.details && { scheduleId: schedule.details.schedule_id, repeat: schedule.details.repeat }) } }),
        ...(last_result && { lastResult: last_result }), ...(active_run_id && { activeRunId: active_run_id }) };
    }),
    runs: (runs ?? []).map((run: Wire) => ({
      id: run.run_id, label: run.label, status: run.status,
      ...(run.started_at_ms !== undefined && { startedAtMs: run.started_at_ms, version: run.version }),
      ...(run.deployment_id && { deploymentId: run.deployment_id }),
      ...(run.report_summary !== null && { reportSummary: run.report_summary }),
      requests: run.requests.map((item: Wire) => ({
        id: item.request_id, threadId: item.thread_id, kind: item.kind, title: item.title,
      })),
    })),
  };
}
