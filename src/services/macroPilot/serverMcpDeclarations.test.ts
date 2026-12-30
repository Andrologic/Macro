import { expect, it } from 'bun:test';
import { previewFixture } from '../../components/architect/architectLibrary.testSupport';
import type { ImportPreview } from '../ipc/architectLibrary';
import {
  localMcpSource, publicationConnections, publicMcpAddress, versionMcpServices, type McpConnection,
} from './serverMcpDeclarations';

const url = 'https://orders.example.com/mcp';
type Rule = ImportPreview['agents'][string]['permissions']['rules'][number];
const rule = (match: string | null, effect = 'allow'): Rule => ({ action: 'mcp', match, effect });

function preview(rules: Rule[], server: Partial<ImportPreview['mcpServers'][string]> = {}, change: Partial<ImportPreview> = {}) {
  const base = previewFixture();
  const permissions: ImportPreview = { ...base, agents: { writer: { ...base.agents.writer, mcpServers: ['orders'],
    permissions: { ...base.agents.writer.permissions, rules } } },
  mcpServers: { orders: { usage: 'reachable', transport: { type: 'remote', url }, packagedFiles: [], requiredSecrets: ['ORDERS_KEY'], ...server } },
  ...change };
  return { permissions, remoteMcp: {}, remoteMcpSetup: { orders: { url, addressScope: 'public' as const,
    suggestions: { ORDERS_KEY: { type: 'header' as const, name: 'X-Secret-ORDERS-KEY' } } } } };
}
const read = (value: ReturnType<typeof preview>) => versionMcpServices(value, 'library-test', 'system-test');

it('takes everything but the secret from the version', () => {
  const known = preview([rule('orders/read-orders'), rule('orders/find', 'ask'), { action: 'shell', match: '*', effect: 'deny' }]);
  expect(read(known)).toEqual([{ server: 'orders', destination: url, issue: null, declaration: {
    origin: 'library-test/system-test', server: 'orders', secret_name: 'ORDERS_KEY', destination: url, protocol: 'auto',
    delivery: { kind: 'header', name: 'X-Secret-ORDERS-KEY' }, read_tools: ['find', 'read-orders'],
  } }]);
  // The choice made for a local launch wins over the suggestion.
  const chosen = { ...known, remoteMcp: { orders: { url, addressScope: 'public' as const, delivery: { ORDERS_KEY: 'Authorization: Bearer' } } } };
  expect(read(chosen)[0].declaration!.delivery).toEqual({ kind: 'bearer' });
});

it('combines exact step and agent tools for the same remote server only', () => {
  const call = (server: string, tool: string, usage: ImportPreview['directCalls'][number]['usage'] = 'reachable') => ({
    location: { file: 'agsdl.json', pointer: '' }, usage, target: { type: 'mcp' as const, server, tool },
  });
  const directCalls = [call('orders', 'find'), call('other', 'list'), call('orders', 'unused', 'declaredOnly')];
  const steps = preview([], {}, { directCalls, agents: {} });
  expect(read(steps)[0].declaration?.read_tools).toEqual(['find']);
  const mixed = preview([rule('orders/read'), rule('orders/find')], {}, { directCalls });
  expect(read(mixed)[0].declaration?.read_tools).toEqual(['find', 'read']);
  expect(read(preview([], {}, { directCalls: [call('orders', 'find', 'unknown')], agents: {} }))[0].issue).toBe('tools');
});

it('explains what the server would refuse', () => {
  const ok = [rule('orders/read-orders')];
  const issue = (value: ReturnType<typeof preview>) => read(value)[0].issue;
  for (const rules of [[], [rule(null)], [rule('*')], [rule('orders/*')], [...ok, rule('orders/write', 'deny')]]) {
    expect(issue(preview(rules))).toBe('tools');
  }
  const target = { type: 'mcp' as const, server: 'orders', tool: '*' };
  expect(issue(preview(ok, {}, { directCalls: [{ location: { file: 'agsdl.json', pointer: '' }, usage: 'reachable', target }] }))).toBe('tools');
  expect(issue(preview(ok, { requiredSecrets: [] }))).toBeNull();
  expect(read(preview(ok, { requiredSecrets: [] }))[0].declaration).toMatchObject({ secret_name: null, delivery: { kind: 'none' } });
  expect(issue(preview(ok, { requiredSecrets: ['A', 'B'] }))).toBe('secret');
  expect(issue(preview(ok, { transport: { type: 'remote', url: 'http://orders.example.com/mcp' } }))).toBe('address');
  expect(read(preview(ok, { usage: 'declaredOnly' }))).toEqual([]);
  expect(read(preview(ok, { transport: { type: 'local', command: ['node'] } }))).toEqual([]);
});

it('only accepts an exact public HTTPS address', () => {
  for (const good of [url, 'https://example.com', 'https://example.com:8443/a/b']) expect(publicMcpAddress(good)).toBe(true);
  for (const bad of ['http://example.com', 'https://localhost/mcp', 'https://nas.local', 'https://box.home.arpa', 'https://192.0.2.1/mcp',
    'https://[2001:db8::1]/', 'https://user@example.com', 'https://example.com/?key=1', 'https://example.com/#a', 'https://example.com:0/',
    'https://EXAMPLE.com/', 'https://example.com/a/../b', 'https://example.com:443/']) expect(publicMcpAddress(bad)).toBe(false);
});

it('chooses the connection of a publication only when it is the single active one', () => {
  const services = read(preview([rule('orders/read-orders')]));
  const connection: McpConnection = { connection_id: 'mcp_orders-1', generation: 2, state: 'active', declaration: services[0].declaration };
  const chosen = [{ component: 'mcpServers/orders', connection_id: 'mcp_orders-1' }];
  expect(publicationConnections(services, [connection, { ...connection, connection_id: 'mcp_orders-2', state: 'revoked' }])).toEqual(chosen);
  expect(publicationConnections(services, [connection, { ...connection, connection_id: 'mcp_orders-2' }])).toEqual([]);
  expect(publicationConnections(services, [{ ...connection, declaration: { ...connection.declaration!, origin: 'library-test/other' } }])).toEqual([]);
});

it('offers the latest usable version of each local system', async () => {
  const blueprint = { projectId: 'p', revision: 1, origin: null, archived: false, conversationId: null };
  const source = localMcpSource('library-test', {
    listProjects: async () => [{ id: 'p', name: 'Project' }],
    listBlueprints: async () => [{ ...blueprint, id: 'b', name: 'B' }, { ...blueprint, id: 'a', name: 'A' },
      { ...blueprint, id: 'old', name: 'Old', archived: true }, { ...blueprint, id: 'draft', name: 'Draft' }],
    listVersions: async blueprintId => blueprintId === 'draft' ? [] : [{ blueprintId, number: 2, revision: 1, note: null },
      { blueprintId, number: 1, revision: 1, note: null }, { blueprintId, number: 3, revision: 1, note: null, storageState: 'recovery' }],
  }, async () => preview([rule('orders/read-orders')]));
  expect(await source.systems()).toEqual([{ name: 'A', version: { blueprintId: 'a', number: 2 } }, { name: 'B', version: { blueprintId: 'b', number: 2 } }]);
  expect((await source.services({ blueprintId: 'a', number: 2 }))[0].declaration!.origin).toBe('library-test/a');
});
