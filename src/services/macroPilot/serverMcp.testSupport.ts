import { macroServerContract } from '../../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import type { Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import type { ServerMcpPort } from './serverMcp';
import type { McpConnection, McpDeclaration } from './serverMcpDeclarations';

export const declaration: McpDeclaration = {
  origin: 'library-test/system-test', server: 'orders', secret_name: 'ORDERS_TOKEN', delivery: { kind: 'bearer' },
  destination: 'https://orders.example.com/mcp', protocol: 'auto', read_tools: ['read-orders'],
};

/** Instance in memory with the rules of the space: one receipt per operation,
 * compared generations. */
export function syntheticMcpServer(initial: McpConnection[] = []) {
  const connections = new Map(initial.map(item => [item.connection_id, structuredClone(item)]));
  const receipts = new Map<string, Wire>();
  const secrets = new Map<string, string>();
  const sent: Wire[] = [];
  const test = {
    now: Date.parse('2026-01-10T07:00:00Z'), current: true, generation: 1,
    permissions: ['server.read', 'connections.manage'],
    capabilities: { result: { usage: 'personal', capabilities: ['macro-server-connections-1'], expires_at: '2026-01-10T07:05:00Z',
      agent_capabilities: [{ capability: 'remote_mcp', state: 'available', reason: null }] } } as Wire,
    binding: { instance_id: 'instance-test', usage: 'personal' } as Wire,
    /** Runs before the instance. Throw to lose the request. */
    before: undefined as undefined | ((request: Wire) => Wire | undefined),
    /** Runs after the instance. Throw to lose the answer. */
    after: undefined as undefined | ((request: Wire) => void),
  };
  function answer({ operation, body }: Wire): Wire {
    const error = (code: string) => ({ type: 'error', code, retryable: false });
    if (operation === 'connections.read') return { type: 'response', result: { connections: structuredClone([...connections.values()]) } };
    if (operation === 'connections.authorize') return { type: 'response', result: { connection_id: body.connection_id,
      authorization_url: 'https://login.example.com/authorize?state=synthetic', expires_at: '2026-01-10T07:10:00Z' } };
    const done = receipts.get(body.operation_id);
    if (done) return { type: 'response', result: done };
    const found = connections.get(body.connection_id);
    if ((found?.generation ?? 0) !== body.expected_generation) return error('stale_revision');
    if (!found && operation !== 'connections.add') return error('not_found');
    const generation = body.expected_generation + 1;
    connections.set(body.connection_id, { connection_id: body.connection_id, generation,
      state: operation === 'connections.revoke' ? 'revoked' : 'active', declaration: body.declaration ?? found?.declaration ?? null });
    if (body.secret) secrets.set(body.connection_id, body.secret);
    const result = { operation_id: body.operation_id, connection_id: body.connection_id, generation };
    receipts.set(body.operation_id, result);
    return { type: 'response', result };
  }
  const port: ServerMcpPort = {
    contract: macroServerContract,
    scope: { account_id: 'account-test' },
    get binding() { return test.binding; },
    get generation() { return test.generation; },
    get permissions() { return test.permissions; },
    get capabilities() { return test.capabilities; },
    isCurrent: () => test.current,
    async sealed(request) {
      sent.push(structuredClone(request));
      const base = { account_id: request.account_id, instance_id: request.instance_id, contract: request.contract, request_id: request.request_id, operation: request.operation };
      const special = test.before?.(request);
      const reply = special ?? answer(request);
      test.after?.(request);
      return { ...base, ...reply };
    },
  };
  return { test, port, sent, secrets, connections, changes: () => sent.filter(item => item.operation !== 'connections.read') };
}
