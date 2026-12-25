import { describe, expect, it } from 'bun:test';
import { PilotClientError } from './clientError';
import { ServerMcp, validMcpSecret } from './serverMcp';
import { declaration, syntheticMcpServer } from './serverMcp.testSupport';
import type { McpConnection } from './serverMcpDeclarations';

const SECRET = 'private-test-value';
const active: McpConnection = { connection_id: 'mcp_orders-1', generation: 3, state: 'active', declaration };
const lost = () => { throw new PilotClientError('offline'); };

async function open(initial: McpConnection[] = []) {
  const server = syntheticMcpServer(initial);
  const service = new ServerMcp(server.port, undefined, () => server.test.now, async () => {});
  await service.refresh();
  return { ...server, service };
}

describe('personal MCP connections', () => {
  it('connects from generation zero, then renews and revokes at the generation read', async () => {
    const { service, changes, secrets } = await open();
    expect(await service.connect(declaration, SECRET)).toBe(true);
    const [{ connection_id: id }] = service.snapshot().connections!;
    expect(id).toMatch(/^mcp_[0-9a-f]{32}$/);
    expect(await service.setSecret(id, 'second-value')).toBe(true);
    expect(await service.revoke(id)).toBe(true);
    expect(service.snapshot().notice).toBe('saved');
    // A revoked connection is added again with the same declaration.
    expect(await service.setSecret(id, 'third-value')).toBe(true);
    expect(changes().map(({ operation, body }) => [operation, body.expected_generation, Object.keys(body).sort()])).toEqual([
      ['connections.add', 0, ['connection_id', 'declaration', 'expected_generation', 'operation_id', 'secret']],
      ['connections.renew', 1, ['connection_id', 'expected_generation', 'operation_id', 'secret']],
      ['connections.revoke', 2, ['connection_id', 'expected_generation', 'operation_id']],
      ['connections.add', 3, ['connection_id', 'declaration', 'expected_generation', 'operation_id', 'secret']],
    ]);
    expect(secrets.get(id)).toBe('third-value');
    expect(new Set(changes().map(item => item.body.operation_id)).size).toBe(4);
  });

  it('connects a service without a key, which has no secret to send or renew', async () => {
    const { service, changes } = await open();
    const keyless = { ...declaration, secret_name: null, delivery: { kind: 'none' as const } };
    expect(await service.connect(keyless, SECRET)).toBe(false);
    expect(await service.connect(declaration, null)).toBe(false);
    expect(changes()).toEqual([]);
    expect(await service.connect(keyless, null)).toBe(true);
    expect(changes()[0].body).toMatchObject({ declaration: keyless, secret: null });
    const [{ connection_id: id }] = service.snapshot().connections!;
    expect(await service.setSecret(id, null)).toBe(false);
    expect(await service.revoke(id)).toBe(true);
    expect(await service.setSecret(id, null)).toBe(true);
    expect(changes().map(item => item.operation)).toEqual(['connections.add', 'connections.revoke', 'connections.add']);
  });

  it('sends the same operation again when the answer is lost', async () => {
    const { service, test, changes } = await open([active]);
    let losses = 1;
    test.after = ({ operation }) => { if (operation !== 'connections.read' && losses-- > 0) lost(); };
    expect(await service.setSecret(active.connection_id, SECRET)).toBe(true);
    const [first, second, ...rest] = changes();
    expect(rest).toEqual([]);
    expect(second.body).toEqual(first.body);
    expect(second.request_id).not.toBe(first.request_id);
    expect(service.snapshot().notice).toBe('saved');
    expect(service.snapshot().connections![0].generation).toBe(4);
  });

  it('keeps the identifier, never the secret, of an operation without any answer', async () => {
    const { service, test, changes } = await open([active]);
    test.before = ({ operation }) => operation === 'connections.read' ? undefined : lost();
    expect(await service.setSecret(active.connection_id, SECRET)).toBe(false);
    expect(service.snapshot().notice).toBe('unconfirmed');
    expect(Bun.inspect(service, { depth: 10 })).not.toContain(SECRET);
    test.before = undefined;
    expect(await service.setSecret(active.connection_id, SECRET)).toBe(true);
    expect(new Set(changes().map(item => item.body.operation_id)).size).toBe(1);
  });

  it('distinguishes a change seen on the server from a received confirmation', async () => {
    const { service, test, connections } = await open([active]);
    test.after = ({ operation }) => { if (operation !== 'connections.read') lost(); };
    expect(await service.setSecret(active.connection_id, SECRET)).toBe(true);
    expect(service.snapshot().notice).toBe('observed');
    expect(await service.revoke(active.connection_id)).toBe(true);
    expect(service.snapshot().notice).toBe('saved');
    expect(connections.get(active.connection_id)!.state).toBe('revoked');
  });

  it('reads again after a stale generation without repeating the change', async () => {
    const { service, connections, changes, secrets } = await open([active]);
    connections.set(active.connection_id, { ...active, generation: 8 });
    expect(await service.setSecret(active.connection_id, SECRET)).toBe(false);
    expect(changes()).toHaveLength(1);
    expect(secrets.size).toBe(0);
    expect(service.snapshot()).toMatchObject({ notice: 'changed', connections: [{ generation: 8 }] });
  });

  it('starts another operation after an answered failure', async () => {
    const { service, test, changes } = await open([active]);
    test.before = ({ operation }) => operation === 'connections.read' ? undefined : { type: 'error', code: 'unavailable', retryable: true };
    expect(await service.setSecret(active.connection_id, SECRET)).toBe(false);
    expect(service.snapshot().notice).toBe('unavailable');
    test.before = undefined;
    expect(await service.setSecret(active.connection_id, SECRET)).toBe(true);
    const ids = changes().map(item => item.body.operation_id);
    expect(new Set(ids.slice(0, 3)).size).toBe(1);
    expect(ids[3]).not.toBe(ids[0]);
  });

  it('finds an interrupted or an existing connection instead of creating another', async () => {
    const first = await open();
    await first.service.connect(declaration, SECRET);
    const id = first.changes()[0].body.connection_id;
    const again = await open([{ connection_id: id, generation: 1, state: 'active', declaration: null }]);
    expect(await again.service.connect(declaration, SECRET)).toBe(true);
    expect(again.changes()[0].body).toMatchObject({ connection_id: id, expected_generation: 1 });
    const known = await open([active]);
    expect(await known.service.connect({ ...declaration, read_tools: ['list-orders', 'read-orders'] }, SECRET)).toBe(true);
    expect(known.changes()[0].body).toMatchObject({ connection_id: active.connection_id, expected_generation: 3 });
    // The server binds a secret to its header: another one needs another connection.
    await known.service.connect({ ...declaration, delivery: { kind: 'header', name: 'X-Key' } }, SECRET);
    expect(known.changes()[1].body.connection_id).not.toBe(active.connection_id);
  });

  it('requires a personal server, the capability, the right and a current session', async () => {
    const { service, test, sent } = await open([active]);
    test.permissions = ['server.read'];
    expect(service.blocked()).toBe('forbidden');
    const count = sent.length;
    expect(await service.revoke(active.connection_id)).toBe(false);
    test.permissions = ['connections.manage'];
    test.binding = { ...test.binding, usage: 'invited' };
    expect(service.blocked()).toBe('unsupported');
    test.binding = { ...test.binding, usage: 'personal' };
    test.capabilities.result.capabilities = [];
    expect(service.blocked()).toBe('unsupported');
    test.capabilities.result.capabilities = ['macro-server-connections-1'];
    test.now = Date.parse(test.capabilities.result.expires_at);
    await service.refresh();
    expect(service.snapshot().notice).toBe('unread');
    expect(sent).toHaveLength(count);
    test.current = false;
    await service.refresh();
    expect(service.snapshot().connections).toBeNull();
    expect(sent).toHaveLength(count);
  });

  it('refuses unusable input before sending anything', async () => {
    const { service, changes } = await open();
    for (const bad of [{ destination: 'https://192.0.2.1/mcp' }, { read_tools: [] }, { read_tools: ['*'] },
      { delivery: { kind: 'header' as const, name: 'Mcp-Session-Id' } }]) {
      expect(await service.connect({ ...declaration, ...bad }, SECRET)).toBe(false);
    }
    expect(await service.connect(declaration, 'line\nbreak')).toBe(false);
    expect(service.snapshot().notice).toBe('refused');
    expect(changes()).toEqual([]);
    expect(['a', 'a b', 'x'.repeat(8192)].every(validMcpSecret)).toBe(true);
    expect(['', ' a', 'a ', 'é', 'x'.repeat(8193)].some(validMcpSecret)).toBe(false);
  });
});
