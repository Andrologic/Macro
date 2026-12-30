import { expect, it } from 'bun:test';
import { selectOperateServerRows } from '../services/operateServerInbox';
import { observed, serverExample } from '../services/operateServerInbox.testSupport';
import { createOperateServerInboxStore, type OperateServerPort } from './operateServerInboxStore';

function simulation() {
  const store = createOperateServerInboxStore(() => observed);
  const { current, reads } = serverExample();
  const { snapshot } = reads[0];
  const events: string[] = [];
  const port: OperateServerPort = {
    binding: current[0],
    async syncRevocations() { events.push('check'); },
    async read() {
      events.push('read');
      return structuredClone(snapshot);
    },
  };
  const stream = store.connect(port);
  const rows = () => selectOperateServerRows(store.inbox.getState(), {}, observed);
  const deployment = () => {
    const row = rows()[0];
    if (row?.kind !== 'deployment') throw new Error('Missing deployment');
    return row;
  };
  return { store, stream, port, snapshot, events, rows, deployment };
}

it('distinguishes an in-flight inventory refresh from a failed read or a real disconnect', async () => {
  const { stream, port, snapshot, deployment } = simulation();
  expect(await stream.refresh()).toBe(true);
  for (const outcome of ['success', 'failure', 'disconnect'] as const) {
    const delayed = Promise.withResolvers<typeof snapshot>();
    port.read = () => delayed.promise;
    const pending = stream.refresh();
    await Promise.resolve();
    expect(deployment()).toMatchObject({ refreshing: true, offline: true, canLaunch: false });
    if (outcome === 'disconnect') {
      stream.lost();
      expect(deployment().refreshing).toBeUndefined();
    }
    if (outcome === 'failure') delayed.reject(new Error('unavailable'));
    else delayed.resolve(snapshot);
    expect(await pending).toBe(outcome === 'success');
    expect(deployment().refreshing).toBeUndefined();
    expect(deployment().offline).toBe(outcome !== 'success');
    if (outcome === 'failure') {
      port.read = async () => snapshot;
      expect(await stream.refresh()).toBe(true);
    }
  }
});

it('freezes the last read on loss, drops late events and replaces removed requests on reconnect', async () => {
  const { stream, port, snapshot, rows, deployment } = simulation();
  await stream.refresh();
  const old = deployment();
  const delayed = Promise.withResolvers<typeof snapshot>();
  const read = port.read;
  port.read = () => delayed.promise;
  const late = stream.refresh();
  await Promise.resolve();
  stream.lost();
  expect(deployment()).toMatchObject({ offline: true, canLaunch: false, observedAtMs: observed });
  expect(await stream.launch(old)).toBe(false);
  port.read = read;
  const stale = structuredClone(snapshot);
  snapshot.runs = [];
  snapshot.observedAtMs++;
  expect(await stream.refresh()).toBe(true);
  delayed.resolve(stale);
  expect(await late).toBe(false);
  expect(rows()).toHaveLength(1);
  expect(deployment()).toMatchObject({ offline: false, canLaunch: false });
  snapshot.observedAtMs--;
  expect(await stream.refresh()).toBe(false);
  expect(deployment()).toMatchObject({ offline: true, observedAtMs: observed + 1 });
});

it('clears the old account synchronously and rejects late reads, callbacks and commands', async () => {
  const { store, stream, port, snapshot, rows, deployment } = simulation();
  await stream.refresh();
  const old = deployment();
  const delayed = Promise.withResolvers<typeof snapshot>();
  port.read = () => delayed.promise;
  const late = stream.refresh();
  await Promise.resolve();
  const other = store.connect({ ...port, binding: { ...port.binding, account_id: 'other' },
    read: async () => snapshot });
  expect(rows()).toEqual([]);
  delayed.resolve(snapshot);
  expect(await late).toBe(false);
  expect(await other.refresh()).toBe(false);
  expect(rows()).toEqual([]);
  const back = store.connect({ ...port, read: async () => snapshot });
  await back.refresh();
  stream.close();
  stream.lost();
  expect(await stream.launch(old)).toBe(false);
  expect(await back.launch(old)).toBe(false);
  expect(deployment().canLaunch).toBe(false);
});

it('checks revocations before server renewal and keeps commands blocked until acknowledgement', async () => {
  const { stream, port, snapshot, events, deployment } = simulation();
  const item = snapshot.deployments[0];
  const read = port.read;
  port.read = async () => {
    if (!item.revocation) events.push('renew');
    return read();
  };
  await stream.refresh();
  stream.lost();
  port.syncRevocations = async () => { throw new Error('Connect unavailable'); };
  expect(await stream.refresh()).toBe(false);
  expect(deployment().offline).toBe(true);
  expect(events).toEqual(['check', 'renew', 'read']);
  port.syncRevocations = async () => {
    events.push('check');
    item.revocation = item.revocation === 'pending' ? 'applied' : 'pending';
  };
  await stream.refresh();
  expect(deployment()).toMatchObject({ mandate: 'pending', canLaunch: false });
  await stream.refresh();
  expect(deployment()).toMatchObject({ mandate: 'revoked', canLaunch: false });
  expect(events).toEqual(['check', 'renew', 'read', 'check', 'read', 'check', 'read']);
});

it('does not re-enable a revoked mandate or roll back a deployment on a newer observation', async () => {
  const { stream, snapshot, deployment, rows } = simulation();
  const item = snapshot.deployments[0];
  item.revocation = 'applied';
  await stream.refresh();
  snapshot.observedAtMs++;
  item.revocation = undefined;
  expect(await stream.refresh()).toBe(false);
  expect(deployment()).toMatchObject({ mandate: 'revoked', offline: true });
  item.revocation = 'applied';
  item.revision--;
  expect(await stream.refresh()).toBe(false);
  snapshot.rights.state = 'revoked';
  await stream.refresh();
  expect(rows()).toEqual([]);
  snapshot.rights.state = 'granted';
  expect(await stream.refresh()).toBe(false);
  expect(rows()).toEqual([]);
});
