import { expect, it } from 'bun:test';
import { macroServerContract as contract } from '../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import type { Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import full from '../../contracts/macro-pilot/v2/macro-server/fixtures/inventory/valid/response-inventory-read.json';
import partial from '../../contracts/macro-pilot/v2/macro-server/fixtures/inventory/valid/response-inventory-read-truncated.json';
import extended from '../../contracts/macro-pilot/v2/macro-server/fixtures/inventory/valid/response-inventory-context.json';
import runs from '../../contracts/macro-pilot/v2/macro-server/fixtures/inventory/valid/response-inventory-read-runs.json';
import deployments from '../../contracts/macro-pilot/v2/macro-server/fixtures/inventory/valid/response-inventory-read-deployments.json';
import server from '../../contracts/macro-pilot/v2/macro-server/fixtures/inventory/valid/response-inventory-read-server.json';
import unavailable from '../../contracts/macro-pilot/v2/macro-server/fixtures/inventory/valid/error-inventory-unavailable.json';
import active from '../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-mandate-read-active.json';
import { PilotClientError } from '../services/macroPilot/clientError';
import { readOperateInventory } from '../services/operateInventory';
import type { MandatePort } from '../services/operateMandates';
import { inventoryResult, observed, serverExample } from '../services/operateServerInbox.testSupport';
import { createOperateServerInboxStore } from './operateServerInboxStore';

function setup(example: Wire = partial) {
  const binding = { ...serverExample().current[0], generation: example.result.rights.generation };
  const inventory = structuredClone(example);
  const mandate = structuredClone(active);
  const calls: Wire[] = [];
  const port: MandatePort = {
    contract, usage: 'personal', permissions: [...example.result.rights.permissions].reverse(),
    capabilities: ['macro-server-inventory-1', 'macro-server-mandates-1'],
    isCurrent: () => true,
    async sealed(request) {
      calls.push(request);
      const response = request.operation === 'inventory.read' ? { ...inventory, result: inventoryResult(request, inventory.result) } : mandate;
      return { ...response, request_id: request.request_id };
    },
    async relay() { throw new Error('Unexpected Connect request'); },
  };
  const { connect, inbox } = createOperateServerInboxStore(() => observed, null);
  const stream = connect({ binding, mandates: port, async syncRevocations() {} });
  return { binding, port, calls, inventory, mandate, stream, inbox };
}

it('maps the contract sections, omits absent fields and keeps attested titles separate from fallbacks', async () => {
  for (const example of [full, runs, deployments, server]) {
    const { port, binding, calls } = setup(example);
    const read = await readOperateInventory(port, binding);
    expect(calls[0]).toMatchObject({ operation: 'inventory.read', body: {}, rights_generation: binding.generation });
    expect(read).toMatchObject({ origin: binding.origin, serverLabel: example.result.server_label,
      observedAtMs: Date.parse(example.result.observed_at), runsTruncated: false });
    expect(read.deployments).toHaveLength(example.result.deployments?.length ?? 0);
    expect(read.runs).toHaveLength(example.result.runs?.length ?? 0);
    if (read.deployments.length) {
      expect(read.deployments[0].schedule).toEqual({ nextAtMs: 1768114800000, timeZone: 'Europe/Paris' });
      expect(read.deployments[1]).not.toHaveProperty('schedule');
      expect(read.deployments[1]).not.toHaveProperty('lastResult');
      expect(read.deployments[1]).not.toHaveProperty('activeRunId');
    }
    if (read.runs.length) {
      expect(read.runs[0]).not.toHaveProperty('reportSummary');
      expect(read.runs[0].requests[1]).toEqual({ id: 'human-request-02', threadId: 'thread-analyst-01', kind: 'approval', title: null });
      expect(read.runs[1].reportSummary).toBe(full.result.runs[1].report_summary ?? undefined);
    }
  }
});

it('requires a personal current grant and capability before sending and after awaiting the sealed answer', async () => {
  for (const change of [{ usage: 'invited' }, { usage: undefined }, { isCurrent: () => false },
    { capabilities: [] }, { permissions: ['runs.read'] }]) {
    const { port, binding, calls } = setup();
    const send = port.sealed;
    port.sealed = request => {
      Object.assign(port, change);
      return send(request);
    };
    await expect(readOperateInventory(port, binding)).rejects.toThrow();
    await expect(readOperateInventory(port, binding)).rejects.toThrow();
    expect(calls).toHaveLength(1);
  }
});

it('rejects uncorrelated, inconsistent, overprivileged and unavailable responses as a whole', async () => {
  const changes: ((response: Wire) => void)[] = [
    response => { response.request_id = 'other-request'; },
    response => { response.account_id = 'other-account'; },
    response => { response.instance_id = 'other-instance'; },
    response => { response.result.space_id = 'other-space'; },
    response => { response.result.rights.session_id = 'other-session'; },
    response => { response.result.rights.device_id = 'other-device'; },
    response => { response.result.rights.generation++; },
    response => { response.result.rights.permissions.pop(); },
    response => { response.result.deployments = null; },
    response => { response.result.runs = []; },
    response => { response.result.runs.push(...response.result.runs); },
  ];
  for (const change of changes) {
    const { port, binding } = setup();
    port.sealed = async request => {
      const response = { ...partial, result: inventoryResult(request, partial.result), request_id: request.request_id };
      change(response);
      return response;
    };
    await expect(readOperateInventory(port, binding)).rejects.toThrow();
  }
  const { port, binding } = setup();
  port.sealed = async request => ({ ...unavailable, request_id: request.request_id });
  await expect(readOperateInventory(port, binding)).rejects.toThrow();
});

it('restarts the entire read once on a concurrent deployment change and retains only the last coherent offline state', async () => {
  const { stream, port, calls, mandate, inventory, inbox } = setup();
  const send = port.sealed;
  port.sealed = async request => {
    const response = await send(request);
    if (calls.length === 2) {
      inventory.result.server_label = 'Updated';
      const changed = structuredClone(response);
      changed.result.mandate.deployment_revision++;
      return changed;
    }
    return response;
  };
  expect(await stream.refresh()).toBe(true);
  expect(calls.map(r => r.operation)).toEqual(['inventory.read', 'mandate.read', 'inventory.read', 'mandate.read']);
  expect(new Set(calls.map(r => r.request_id)).size).toBe(4);
  const read = inbox.getState().reads[0];
  expect(read.snapshot).toMatchObject({ serverLabel: 'Updated', runsTruncated: true });
  expect(read.snapshot.deployments[0]).toMatchObject({ activeRunId: 'run-0001', lastResult: 'succeeded' });
  inventory.result.server_label = 'Stale';
  mandate.result.mandate.plan_sha256 = 'a'.repeat(64);
  expect(await stream.refresh()).toBe(false);
  expect(calls).toHaveLength(8);
  expect(inbox.getState().reads[0]).toEqual({ ...read, online: false });
});

it('drops a read if access changes while reading its mandate', async () => {
  const { port, stream, inbox } = setup();
  const send = port.sealed;
  port.sealed = request => {
    if (request.operation === 'mandate.read') port.permissions = ['server.read', 'deployments.read'];
    return send(request);
  };
  expect(await stream.refresh()).toBe(false);
  expect(inbox.getState().reads).toEqual([]);
});

it('rejects a mandate observation older than its inventory through the injected reader', async () => {
  const { port, binding, mandate } = setup();
  const { connect, inbox } = createOperateServerInboxStore(() => observed, null);
  const stream = connect({ binding, mandates: port, async syncRevocations() {},
    read: () => readOperateInventory(port, binding) });
  mandate.result.observed_at = '2026-01-10T07:09:59Z';
  expect(await stream.refresh()).toBe(false);
  expect(inbox.getState().reads).toEqual([]);
});

it('clears the previous offline inventory when read permissions shrink during refresh', async () => {
  const { port, stream, inbox } = setup();
  expect(await stream.refresh()).toBe(true);
  expect(inbox.getState().reads[0].snapshot.runs.length).toBeGreaterThan(0);
  port.sealed = async () => {
    port.permissions = ['server.read'];
    throw new Error('disconnected');
  };
  expect(await stream.refresh()).toBe(false);
  expect(inbox.getState()).toEqual({ current: [], reads: [] });
});

it('reads bounded departure ranges and rejects inconsistent reasons, dates and blockers', async () => {
  const { port, binding, calls, inventory } = setup(full);
  const entry = { first_due_at_ms: 10, due_at_ms: 20, reason: 'deployment_busy', blocking_run_id: 'run-0001' };
  const deployment = inventory.result.deployments[0];
  deployment.departures = [entry];
  const read = await readOperateInventory(port, binding);
  expect(calls[0].body).toEqual({ include_departures: true, include_context: true });
  expect(read.deployments[0].departureHistory).toEqual([{
    firstDueAtMs: 10, dueAtMs: 20, reason: 'deployment_busy', blockingRunId: 'run-0001',
  }]);
  for (const invalid of [[entry, entry, entry, entry], [{ ...entry, due_at_ms: 9 }],
    [{ ...entry, reason: 'unknown' }], [{ ...entry, reason: 'schedule_missed' }],
    [{ ...entry, blocking_run_id: 'run-0000' }], [entry, { ...entry, due_at_ms: 30 }]]) {
    deployment.departures = invalid;
    await expect(readOperateInventory(port, binding)).rejects.toThrow();
  }
  const limited = setup(deployments);
  limited.inventory.result.deployments[0].departures = [{ first_due_at_ms: 10, due_at_ms: 10, reason: 'refused' }];
  await expect(readOperateInventory(limited.port, limited.binding)).rejects.toThrow();
});

it('can read an older instance that refuses the extended inventory request', async () => {
  const { port, binding } = setup(full);
  const send = port.sealed;
  const ids = new Set<string>();
  port.sealed = async request => {
    ids.add(request.request_id);
    if (request.body.include_departures) throw new PilotClientError('unavailable');
    return send(request);
  };
  const read = await readOperateInventory(port, binding);
  expect(ids.size).toBe(3);
  expect(read.deployments[0]).not.toHaveProperty('departureHistory');
});

it('keeps the exact run version, start and deployment link, and only the permitted launch summary', async () => {
  const { port, binding } = setup(extended);
  const read = await readOperateInventory(port, binding);
  expect(read.runs[0]).toMatchObject({ deploymentId: 'deployment-01', version: 2, startedAtMs: 1768028400000 });
  expect(read.deployments[0].launchContext).toEqual({ models: ['provider-demo · model-demo'], capabilities: ['models', 'remote_mcp'] });
  const limited = setup(runs);
  const own = await readOperateInventory(limited.port, limited.binding);
  expect(limited.calls[0].body).toEqual({ include_context: true });
  expect(own.runs[0]).not.toHaveProperty('deploymentId');
  expect(own.runs[0].version).toBe(1);
});

it('keeps departures on the previous server version and never retries a refused or superseded read', async () => {
  const { port, binding, calls } = setup(full);
  const send = port.sealed;
  port.sealed = async request => {
    if (request.body.include_context) throw new PilotClientError('unavailable');
    return send(request);
  };
  const read = await readOperateInventory(port, binding);
  expect(calls[0].body).toEqual({ include_departures: true });
  expect(read.runs[0]).not.toHaveProperty('version');
  for (const error of ['forbidden', 'unavailable'] as const) {
    let count = 0;
    port.sealed = async () => {
      count++;
      if (error === 'unavailable') port.permissions = ['server.read'];
      throw new PilotClientError(error);
    };
    await expect(readOperateInventory(port, binding)).rejects.toThrow();
    expect(count).toBe(1);
  }
});

it('requests the unique schedule only for managers and falls back to read-only deadlines on older servers', async () => {
  const { port, binding, calls, inventory } = setup(full);
  const schedule = inventory.result.deployments[0].schedule;
  schedule.details = { schedule_id: 'schedule-001', repeat: { kind: 'weekly', weekdays: [0, 4] } };
  const result = await readOperateInventory(port, binding, true);
  expect(calls[0].body.include_schedule_details).toBe(true);
  expect(result.deployments[0]).toMatchObject({ scheduleGuarded: true,
    schedule: { scheduleId: 'schedule-001', repeat: schedule.details.repeat } });
  await expect(readOperateInventory(port, binding)).rejects.toThrow();
  delete schedule.details;
  const original = port.sealed;
  port.sealed = async request => {
    if (request.body.include_schedule_details) throw new PilotClientError('unavailable');
    return original(request);
  };
  const legacy = await readOperateInventory(port, binding, true);
  expect(legacy.deployments[0].schedule?.nextAtMs).toBe(schedule.next_at_ms);
  expect(legacy.deployments[0].scheduleGuarded).toBeUndefined();
});
