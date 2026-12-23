import { CONTRACT, operationPolicy, type Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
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

export async function readOperateInventory(port: MandatePort, binding: Binding): Promise<OperateInventory> {
  const scope = { ...binding };
  const { account_id, instance_id, generation, origin } = scope;
  const permissions = [...port.permissions];
  const request = { contract: CONTRACT, type: 'request', operation, request_id: crypto.randomUUID(),
    account_id, instance_id, rights_generation: generation, body: {} };
  if (!canReadOperateInventory(port, scope, permissions) || !port.contract.validateMessage(request).valid) {
    throw new Error('unavailable');
  }

  const response = await port.sealed(request);
  if (!canReadOperateInventory(port, scope, permissions) || !port.contract.validateExchange(request, response).valid
    || response.type !== 'response') throw new Error('invalid_response');

  const { space_id, server_label, observed_at, rights, deployments, runs, runs_truncated } = response.result;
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
        ...(schedule && { schedule: { nextAtMs: schedule.next_at_ms, timeZone: schedule.time_zone } }),
        ...(last_result && { lastResult: last_result }), ...(active_run_id && { activeRunId: active_run_id }) };
    }),
    runs: (runs ?? []).map((run: Wire) => ({
      id: run.run_id, label: run.label, status: run.status,
      ...(run.report_summary !== null && { reportSummary: run.report_summary }),
      requests: run.requests.map((item: Wire) => ({
        id: item.request_id, threadId: item.thread_id, kind: item.kind, title: item.title,
      })),
    })),
  };
}
