import { expect, it } from 'bun:test';
import type { Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import capabilitiesFixture from '../../contracts/macro-pilot/v2/macro-server/fixtures/inventory/valid/response-capabilities-inventory.json';
import inventoryFixture from '../../contracts/macro-pilot/v2/macro-server/fixtures/inventory/valid/response-inventory-read.json';
import mandateFixture from '../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-mandate-read-active.json';
import prepareFixture from '../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-publication-prepare-ready.json';
import { desktopServerContract as contract } from '../services/macroPilot/macroServerContract';
import { PilotClientError } from '../services/macroPilot/clientError';
import type { LiveServer } from '../services/macroPilot/serverSession';
import { until } from '../services/macroPilot/serverSession.testSupport';
import { inventoryResult, database } from '../services/operateServerInbox.testSupport';
import { selectOperateServerRows, type OperateServerRow } from '../services/operateServerInbox';
import type { OperateServerConnection } from '../stores/useMacroServerStore';
import { createArchitectLaunchStore } from '../stores/useArchitectLaunchStore';
import { createServerSurfaces } from './macroServerSurfaces';

const version = { blueprintId: prepareFixture.result.plan.source.system_id, number: prepareFixture.result.plan.source.version };
const flush = () => new Promise(resolve => setTimeout(resolve, 5));

function setup(storage = database()) {
  const { rights, observed_at, space_id } = inventoryFixture.result;
  const base = Date.parse(observed_at);
  const state = { now: base + 1_000, current: true, failures: 0, inventory: 0, idle: false, restored: false };
  const sent: Wire[] = [];
  let hold: Promise<void> | undefined;
  const iso = (time: number) => new Date(time).toISOString();
  const capabilities = () => ({ ...structuredClone(capabilitiesFixture), account_id: rights.account_id, instance_id: rights.instance_id,
    result: { ...structuredClone(capabilitiesFixture.result), instance_id: rights.instance_id,
      observed_at: iso(state.now), expires_at: iso(state.now + 300_000) } }) as Wire;
  const reply = (request: Wire, result: Wire) => ({ contract: 'macro-server-1', type: 'response', request_id: request.request_id,
    account_id: request.account_id, instance_id: request.instance_id, operation: request.operation, result });
  const live: LiveServer = {
    contract, label: 'Machine', generation: rights.generation, permissions: [...rights.permissions], capabilities: capabilities(),
    scope: { relayOrigin: 'https://relay.example', account_id: rights.account_id, session_id: rights.session_id, device_id: rights.device_id },
    binding: { instance_id: rights.instance_id, space_id },
    isCurrent: () => state.current,
    async relay(request) { sent.push(request); throw new Error('lost'); },
    async sealed(request) {
      sent.push(request);
      if (request.operation === 'inventory.read') {
        state.inventory++;
        await hold;
        return reply(request, { ...inventoryResult(request, inventoryFixture.result), observed_at: iso(state.now),
          ...(state.restored && { deployments: [], runs: [] }),
          ...(request.body.publication_source && { publication_target: state.restored
            ? { kind: 'update', deployment_id: 'deployment-restored', expected_revision: 4 }
            : { kind: 'new' } }),
          ...(state.idle && { runs: [], deployments: inventoryFixture.result.deployments.map(item => ({ ...item, active_run_id: null })) }) });
      }
      if (request.operation === 'mandate.read') {
        const item = inventoryFixture.result.deployments.find(entry => entry.deployment_id === request.body.deployment_id)!;
        return reply(request, { ...structuredClone(mandateFixture.result), observed_at: iso(state.now), departures: 'allowed',
          mandate: { ...structuredClone(mandateFixture.result.mandate), state: 'active', account_id: rights.account_id, instance_id: rights.instance_id, space_id,
            mandate_id: item.mandate_id, deployment_id: item.deployment_id, deployment_revision: item.revision, plan_sha256: item.plan_sha256,
            validated_at: iso(state.now - 1_000), expires_at: iso(state.now + 3_600_000) } });
      }
      if (request.operation === 'run.launch') { await hold; }
      throw new Error('lost');
    },
  };
  const architect = createArchitectLaunchStore(storage);
  let operate: OperateServerConnection | null = null;
  const panels: Parameters<Parameters<typeof createServerSurfaces>[0]['settings']>[] = [];
  const surfaces = createServerSurfaces({ storage, architect, now: () => state.now,
    mcpSource: () => ({ services: async () => [], systems: async () => [] }),
    settings: (...services) => { panels.push(services); },
    preview: async () => ({ startMessageRequired: true, launchFields: undefined }),
    publish: value => { operate = value; }, publicationFailed: () => { state.failures++; } });
  const rows = () => selectOperateServerRows(operate!.inbox.getState(), {}, state.now);
  return { panels, state, sent, live, architect, surfaces, storage, rows, capabilities,
    operate: () => operate!, holding: (work?: Promise<void>) => { hold = work; } };
}

const deploymentRow = (rows: OperateServerRow[]) => rows.find(row => row.kind === 'deployment')! as Extract<OperateServerRow, { kind: 'deployment' }>;

it('gives Operate the inventory and Architect a publication service', async () => {
  const { surfaces, live, architect, rows, operate } = setup();
  surfaces.online(live);
  await until(() => architect.getState().publication && operate().inbox.getState().reads[0]?.online);
  expect(rows().some(row => row.kind === 'deployment' && !row.offline)).toBe(true);
  const { publication } = architect.getState();
  expect(publication!.available()).toBe(true);
  expect(publication!.transport).toMatchObject({ server: 'Machine', relayOrigin: 'https://relay.example' });
  surfaces.closed();
  await flush();
  expect(operate()).toBeNull();
  expect(architect.getState().publication).toBeNull();
  // A service kept by an open window loses its rights at once.
  expect(publication!.available()).toBe(false);
});

it('keeps the services across a renewal and replaces them when the rights change', async () => {
  const { surfaces, live, architect, operate, capabilities, state } = setup();
  surfaces.online(live);
  await until(() => architect.getState().publication);
  const [first, service] = [operate(), architect.getState().publication];
  state.now += 240_000;
  live.capabilities = capabilities();
  surfaces.online(live);
  await flush();
  expect(operate()).toBe(first);
  expect(architect.getState().publication).toBe(service);
  live.generation++;
  surfaces.online(live);
  expect(operate()).not.toBe(first);
  surfaces.closed();
});

it('joins the first Operate read before a simulated server crash', async () => {
  const { surfaces, live, operate, rows, holding, state } = setup();
  let release!: () => void;
  holding(new Promise(resolve => { release = resolve; }));
  surfaces.online(live);
  await until(() => state.inventory === 1);
  expect(rows()).toHaveLength(0);
  const ready = operate().stream.refresh();
  release();
  expect(await ready).toBe(true);
  expect(state.inventory).toBe(1);
  expect(deploymentRow(rows()).offline).toBe(false);
  surfaces.offline();
  expect(deploymentRow(rows()).offline).toBe(true);
  surfaces.closed();
});

it('keeps an offline inventory, where only a revocation stays possible', async () => {
  const { surfaces, live, operate, rows, state } = setup();
  surfaces.online(live);
  await until(() => operate().inbox.getState().reads[0]?.online);
  surfaces.offline();
  state.now += 600_000;
  const row = deploymentRow(rows());
  expect(row).toMatchObject({ offline: true, canLaunch: false, canSchedule: false, canRevoke: true });
  expect(await operate().stream.refresh()).toBe(false);
  surfaces.closed();
});

it('does not reread the inventory during a command', async () => {
  const { surfaces, live, operate, rows, state, sent, holding } = setup();
  state.idle = true;
  surfaces.online(live);
  await until(() => operate().inbox.getState().reads[0]?.online);
  let release!: () => void;
  holding(new Promise(resolve => { release = resolve; }));
  const before = state.inventory;
  const launch = operate().stream.launch(rows().find(row => row.kind === 'deployment' && row.canLaunch) as ReturnType<typeof deploymentRow>);
  await flush();
  expect(await operate().stream.refresh()).toBe(false);
  expect(state.inventory).toBe(before);
  expect(sent.at(-1)?.operation).toBe('run.launch');
  release();
  await launch;
  // The result is read once the command has ended.
  await until(() => state.inventory > before);
  surfaces.closed();
});

it('reads what a version needs before its publication opens, and reports a failure', async () => {
  const { surfaces, live, architect } = setup();
  surfaces.online(live);
  await until(() => architect.getState().publication);
  architect.getState().deploy(version, 'Report');
  expect(architect.getState().window).toBeNull();
  await until(() => architect.getState().window?.deployment);
  expect(architect.getState().publication!.transport.describe(version)).toMatchObject({ requiresMessage: true, missing: [], target: null });
  surfaces.closed();
});

it('resolves a restored deployment without an old journal or a visible mandate', async () => {
  const { surfaces, live, architect, state, sent, rows, operate } = setup();
  state.restored = true;
  surfaces.online(live);
  await until(() => architect.getState().publication && operate().inbox.getState().reads[0]?.online);
  const port = architect.getState().publication!.transport;
  await port.load!(version);
  expect(port.describe(version).target).toEqual({ deployment_id: 'deployment-restored', revision: 4 });
  expect(sent.at(-1)?.body).toEqual({ publication_source: {
    library_id: port.library_id, system_id: version.blueprintId, version: version.number,
  } });
  expect(rows()).toEqual([]);
  expect(port.describe({ ...version, blueprintId: 'other' }).target).toBeNull();
  const sealed = live.sealed;
  live.sealed = request => request.body.publication_source ? Promise.reject(new PilotClientError('unavailable')) : sealed(request);
  await expect(port.load!(version)).rejects.toThrow('unavailable');
  expect(port.describe(version).target).toEqual({ deployment_id: 'deployment-restored', revision: 4 });
  const nextVersion = { ...version, number: version.number + 1 };
  await expect(port.load!(nextVersion)).rejects.toThrow('unavailable');
  expect(port.describe(nextVersion).target).toEqual({ deployment_id: 'deployment-restored', revision: 4 });
  // An older server that rejects the option can still accept a first publication.
  const other = { ...version, blueprintId: 'other' };
  await port.load!(other);
  expect(port.describe(other).target).toBeNull();
  live.sealed = sealed;
  state.restored = false;
  await port.load!(version);
  expect(port.describe(version).target).toBeNull();
  surfaces.closed();
});

it('rejects a target returned for another space or device session', async () => {
  const { surfaces, live, architect, state, operate } = setup();
  state.restored = true;
  const sealed = live.sealed;
  let wrongSpace = true;
  live.sealed = async request => {
    const reply = await sealed(request);
    if (request.body.publication_source) {
      if (wrongSpace) reply.result.space_id = 'space-other';
      else reply.result.rights.session_id = 'session-other';
    }
    return reply;
  };
  surfaces.online(live);
  await until(() => architect.getState().publication && operate().inbox.getState().reads[0]?.online);
  const port = architect.getState().publication!.transport;
  await expect(port.load!(version)).rejects.toThrow('publication_unavailable');
  wrongSpace = false;
  await expect(port.load!(version)).rejects.toThrow('publication_unavailable');
  expect(port.describe(version).target).toBeNull();
  surfaces.closed();
});

it('updates the deployment planned by this library, even while the inventory is reread', async () => {
  const shared = database();
  const { surfaces, live, architect, state, operate } = setup(shared);
  const [deployed] = inventoryFixture.result.deployments;
  const sealed = live.sealed;
  live.sealed = async request => {
    if (request.operation !== 'publication.prepare') return sealed(request);
    const { plan } = structuredClone(prepareFixture.result);
    Object.assign(plan, { account_id: request.account_id, instance_id: request.instance_id, publication_id: request.body.publication_id,
      configuration_sha256: contract.configurationDigest(request.body.configuration) });
    plan.source.library_id = JSON.parse(shared.values.get('macroServer:library:v1')!);
    plan.deployment.deployment_id = deployed.deployment_id;
    return { ...structuredClone(prepareFixture), request_id: request.request_id, account_id: request.account_id, instance_id: request.instance_id,
      result: { ...structuredClone(prepareFixture.result), plan, plan_sha256: contract.planDigest(plan) } };
  };
  surfaces.online(live);
  await until(() => architect.getState().publication && operate().inbox.getState().reads[0]?.online);
  const port = architect.getState().publication!.transport;
  expect(port.describe(version).target).toBeNull();
  const request = { contract: 'macro-server-1', type: 'request', operation: 'publication.prepare', request_id: 'request-prepare-1',
    account_id: live.scope.account_id, instance_id: live.binding.instance_id, rights_generation: live.generation,
    body: { publication_id: 'publication-test-1', configuration: { start_message: 'Go', inputs: [], connections: [] } } };
  const answer = await port.exchange(request);
  expect(contract.validateExchange(request, answer)).toEqual({ valid: true, code: null });
  const target = { deployment_id: deployed.deployment_id, revision: deployed.revision };
  expect(port.describe(version).target).toEqual(target);
  // The link survives a restart, and a lost connection never hides the target.
  surfaces.offline();
  expect(port.describe(version).target).toEqual(target);
  await expect(port.load!(version)).rejects.toThrow('publication_unavailable');
  expect(state.failures).toBe(1);
  surfaces.closed();

  const next = setup(shared);
  next.surfaces.online(next.live);
  await until(() => next.architect.getState().publication && next.operate().inbox.getState().reads[0]?.online);
  expect(next.architect.getState().publication!.transport.describe(version).target).toEqual(target);
  next.surfaces.closed();
});

it('ignores a server that closed while the local settings were being read', async () => {
  const { surfaces, live, architect } = setup();
  surfaces.online(live);
  surfaces.closed();
  await flush();
  expect(architect.getState().publication).toBeNull();
});

it('keeps personal settings through renewal and removes both services on disconnect', async () => {
  const { surfaces, live, panels } = setup();
  live.binding.usage = 'personal';
  surfaces.online(live);
  await until(() => panels.at(-1)?.[1]);
  expect(panels[0][0]).toBe(panels.at(-1)![0]);
  const count = panels.length;
  surfaces.online(live);
  await flush();
  expect(panels).toHaveLength(count);
  surfaces.closed();
  expect(panels.at(-1)).toEqual([null, null]);
});

it('discards an older empty lookup after a concurrent load found the restored target', async () => {
  const { surfaces, live, architect, state, operate } = setup();
  surfaces.online(live);
  await until(() => architect.getState().publication && operate().inbox.getState().reads[0]?.online);
  const port = architect.getState().publication!.transport;
  const sealed = live.sealed;
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  live.sealed = async request => {
    const response = await sealed(request);
    if (request.body.publication_source && !state.restored) {
      ready.resolve();
      await release.promise;
    }
    return response;
  };
  const earlier = port.load!(version);
  await ready.promise;
  state.restored = true;
  await port.load!(version);
  release.resolve();
  await expect(earlier).rejects.toThrow('publication_unavailable');
  expect(port.describe(version).target).toEqual({ deployment_id: 'deployment-restored', revision: 4 });
  surfaces.closed();
});
