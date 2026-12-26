// Local counterpart of the VM journey. The window and the network adapter are
// doubles by default. With --xvfb, WebKit invokes the handlers in a real window.
// SQLite, Secret Service and the device key are real in both modes.
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import type { Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import type { SyntheticAccounts } from '../../../services/macro-connect/test/accounts';
import { newComputer, until } from '../../../services/macro-connect/test/desktop';
import { desktopServerContract } from '../../../src/services/macroPilot/macroServerContract';
import { MacroPilotNativeClient, type PilotClientDependencies } from '../../../src/services/macroPilot/nativeClient';
import type { ServerAssociation } from '../../../src/services/macroPilot/serverAssociation';
import { createServerSession, type LiveServer } from '../../../src/services/macroPilot/serverSession';
import { selectOperateServerRows } from '../../../src/services/operateServerInbox';
import { selectedServerRow, serverTarget } from '../../../src/services/operateServerSelection';
import * as storage from '../../../src/services/tauriIpc';
import { createOperateServerInboxStore } from '../../../src/stores/operateServerInboxStore';
import { nativeDependencies, startDesktopIpc } from '../relay/desktopIpc';
import { reportCommands } from './service-reports';

// Exercise the Desktop reader against the same space as the publication,
// including its mandate, optional inventory context and detailed report.
function operateReader(live: LiveServer) {
  const { scope, binding, generation } = live;
  const { inbox, connect } = createOperateServerInboxStore(Date.now, storage);
  const stream = connect({
    binding: { origin: scope.relayOrigin, account_id: scope.account_id, session_id: scope.session_id,
      device_id: scope.device_id, instance_id: binding.instance_id, space_id: binding.space_id, generation },
    mandates: {
      contract: live.contract, usage: live.capabilities.result.usage,
      get permissions() { return live.permissions; },
      get capabilities() { return live.capabilities.result.capabilities; },
      isCurrent: () => live.isCurrent() && live.generation === generation,
      sealed: request => live.sealed(request), relay: request => live.relay(request),
    },
    async syncRevocations() {},
  });
  return {
    async rows() {
      assert.equal(await stream.refresh(), true, 'Operate inventory');
      return selectOperateServerRows(inbox.getState(), {}, Date.now());
    },
    readDetail: stream.readDetail,
    close: stream.close,
  };
}

export async function nativeJourney(directory: string, origin: string, accounts: SyntheticAccounts, tls: { ca: string }, args: string[]) {
  assert.ok(args.length === 0 || args.length === 4, 'expected PORT1 MODEL1 PORT2 MODEL2');
  const endpoints = args.length ? [0, 2].map(index => {
    const port = args[index];
    const model = args[index + 1];
    assert.match(port, /^[1-9]\d{0,4}$/);
    assert.ok(Number(port) <= 65535);
    assert.match(model, /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
    return { destination: `http://127.0.0.1:${port}/v1`, model };
  }) : undefined;
  if (endpoints) assert.notEqual(endpoints[0].destination, endpoints[1].destination);
  const login = accounts.open();
  const { device, token } = login;
  const { values } = newComputer(origin, accounts, login);
  const binary = process.env.MACRO_DESKTOP_TEST_BIN!;
  let ipc = startDesktopIpc(binary, directory);
  Object.assign(globalThis, { window: { __TAURI_INTERNALS__: {
    invoke: (command: string, args: Wire) => ipc.invoke(command, args),
  } } });
  const space = spawn(process.env.MACRO_SPACE_TEST_BIN!, [
    '--exact', 'connect::https::tests::desktop::personal_space', '--ignored', '--nocapture',
  ], { stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = new Promise(resolve => space.once('close', resolve));
  const pendingOffer = (async () => {
    for await (const line of createInterface({ input: space.stdout })) {
      if (line.startsWith('@')) return JSON.parse(line.slice(1)) as Wire;
    }
  })();
  space.stdin.write(JSON.stringify([origin, tls.ca, endpoints?.[1].model ?? null]) + '\n');

  let association: ServerAssociation | null;
  let lose = true;
  async function start() {
    const client = new MacroPilotNativeClient({
      ...nativeDependencies,
      fetch: (async (input, init) => {
        const { method, headers, body, signal } = init!;
        assert.equal(new URL(String(input)).origin, origin);
        const response = await fetch(String(input), { method, headers, body, signal, redirect: 'error', tls });
        if (lose && body && JSON.parse(String(body)).operation === 'association.confirm') {
          lose = false;
          await response.arrayBuffer();
          throw new Error('lost confirmation');
        }
        return response;
      }) as PilotClientDependencies['fetch'],
      randomBytes: size => crypto.getRandomValues(new Uint8Array(size)),
      sha256: async value => new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(value))),
      now: () => new Date(),
    });
    const session = createServerSession({
      transport: client.serverTransport(), contract: desktopServerContract, storage,
      surfaces: { online() {}, offline() {}, closed() {} },
      publish: value => { association = value; },
    });
    const stop = session.start();
    await client.initialize();
    await until(() => client.getState().status === 'connected', 'account');
    return { session, stop };
  }

  let app: Awaited<ReturnType<typeof start>> | undefined;
  let completed = false;
  try {
    const state = values.macro_pilot_native_v1 as Wire;
    await nativeDependencies.setStateValue('macro_pilot_native_v1', state);
    const scope = { configuration_id: state.configurationId, relay_origin: origin };
    const { generation } = await nativeDependencies.vaultActivate({ ...scope, owner_id: device.session_id });
    await nativeDependencies.secretWrite({ ...scope, kind: 'session_token', resource_id: device.session_id }, token, generation);
    app = await start();
    const offer = await pendingOffer;
    assert.ok(offer, 'space did not register its offer');
    assert.equal(await app.session.openLink(origin + '/#' + offer.fragment), 'opened');
    const review = await until(() => association?.snapshot().phase === 'review' ? association : null, 'review');
    await review.confirm();
    assert.equal(review.snapshot().phase, 'recover');
    assert.equal(lose, false);
    app.stop();
    await ipc.stop();
    ipc = startDesktopIpc(binary, directory);
    app = await start();
    await until(() => association?.snapshot().phase === 'online', 'recovery after IPC restart', 45_000);
    console.log('Association recovered after lost confirmation and Desktop IPC restart');
    const live = () => app!.session.current()!.live;
    async function exchange(request: Wire) {
      const answer = await live().sealed(request);
      assert.ok(desktopServerContract.validateExchange(request, answer).valid);
      return answer;
    }
    const commands = reportCommands({
      endpoints, relayOrigin: origin, device, settingsPort: async () => live(), exchange,
      async archive(model) { return Buffer.from(offer[model.name ? 'explicit' : 'default'], 'base64'); },
      ask(operation, body) {
        const { binding, generation } = live();
        return exchange({ contract: 'macro-server-1', type: 'request', request_id: crypto.randomUUID(),
          account_id: device.account_id, instance_id: binding.instance_id, operation, body, rights_generation: generation });
      },
    });
    assert.deepEqual(await commands.models({}), [`first/${endpoints?.[0].model ?? 'synthetic-model'}`, 'active', 'active']);
    const operate = operateReader(live());
    const published = new Set<string>();
    for (const [report, model] of [['default', 'first'], ['explicit', 'second']]) {
      assert.deepEqual(await commands.propose({ report }), [['provider-' + model], [['local_network', 'agents/analyst', model]]]);
      assert.deepEqual(await commands.refuse({ report }), ['forbidden', ['rejected', 'forbidden']]);
      assert.equal(await commands.approve({ report }), 'applied');
      const before = await operate.rows();
      const fresh = before.filter(row => row.kind === 'deployment' && !published.has(row.deploymentId));
      assert.equal(fresh.length, 1);
      const [deployment] = fresh;
      assert.ok(deployment.kind === 'deployment' && deployment.canLaunch);
      published.add(deployment.deploymentId);
      assert.ok(!before.some(row => row.kind === 'run' && row.deploymentId === deployment.deploymentId));
      const expectedModel = endpoints?.[model === 'first' ? 0 : 1].model ?? 'synthetic-model';
      // F3 omits the entire summary for a model identifier over 56 bytes.
      if (expectedModel.length <= 56) {
        assert.deepEqual(deployment.launchContext?.models, [`provider-${model} · ${expectedModel}`]);
        assert.ok(deployment.launchContext?.capabilities.includes('local_network'));
      } else {
        assert.equal(deployment.launchContext, undefined);
      }
      assert.equal(await commands.launch({ report }), 'applied');
      assert.deepEqual(await commands.repeat({ report }), ['applied', true, true]);
      const deadline = Date.now() + 60_000;
      let result: unknown[];
      do {
        await Bun.sleep(200);
        result = await commands.report({ report }) as unknown[];
      } while (result[1] === 'active' && Date.now() < deadline);
      assert.deepEqual(result, ['succeeded', 'succeeded', 'report-' + report, endpoints ? '3 orders' : '3 orders, from the ' + model + ' model']);
      const after = await operate.rows();
      const selected = selectedServerRow(after, serverTarget(deployment));
      assert.ok(selected?.kind === 'deployment' && selected.lastResult === 'succeeded');
      const runs = after.filter(row => row.kind === 'run' && row.deploymentId === deployment.deploymentId);
      assert.equal(runs.length, 1, 'one run for the replayed launch');
      const [run] = runs;
      assert.ok(run.kind === 'run' && run.startedAtMs && run.startedAtMs <= run.observedAtMs);
      assert.equal(run.version, deployment.version);
      const detail = await operate.readDetail(run, null);
      assert.ok(detail.state === 'ready' && !detail.page.next);
      assert.equal(detail.page.parts.filter(part => part.section === 'report').map(part => part.text).join(''), result[3]);
      console.log('Operate: one linked run and matching full report for version', run.version);
      console.log(report, result[1], result[3]);
    }
    operate.close();
    assert.deepEqual(await commands.departures({}), endpoints ? [2, 2] : [2, 2, 2, 2]);
    completed = true;
    return endpoints ? 'local' : 'simulated';
  } finally {
    app?.stop();
    space.stdin.end();
    if (!completed) space.kill();
    const [code] = await Promise.all([closed, ipc.stop()]);
    if (completed) assert.equal(code, 0, 'personal space failed');
  }
}
