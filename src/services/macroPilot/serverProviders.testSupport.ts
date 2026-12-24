import type { Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { macroServerContract } from '../../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import type { ProviderSettings, ServerProvidersPort } from './serverProviders';

/** Instance in memory, with the generations and refusals of `SpaceProviders`. */
export function syntheticProviders() {
  const settings: ProviderSettings = { generation: 0, default_model: null, providers: [], connections: [] };
  const vault = new Map<string, string>();
  const sent: Wire[] = [];
  const test = {
    now: Date.parse('2026-01-10T07:01:00Z'), current: true,
    /** Called before the instance (`before`) or once it applied the request. */
    before: undefined as undefined | ((request: Wire) => Wire | void),
    after: undefined as undefined | ((request: Wire) => void),
  };
  const refuse = (code: string) => { throw { code }; };
  const find = (id: string) => settings.connections.find(item => item.connection_id === id);

  function apply({ operation, body }: Wire): unknown {
    if (operation === 'providers.read') return structuredClone(settings);
    const { operation_id, connection_id } = body;
    if (operation === 'providers.revoke') {
      const connection = find(connection_id) ?? refuse('not_found')!;
      Object.assign(connection, { generation: connection.generation + 1, state: 'revoked' });
      vault.delete(connection_id);
      return { operation_id, connection_id, generation: connection.generation };
    }
    if (operation === 'providers.renew') {
      const connection = find(connection_id) ?? refuse('not_found')!;
      if (connection.state !== 'active') refuse('validation_failed');
      if (connection.generation !== body.expected_generation) refuse('stale_revision');
      connection.generation++;
      vault.set(connection_id, body.key);
      return { operation_id, connection_id, generation: connection.generation };
    }
    if (body.expected_generation !== settings.generation) refuse('stale_revision');
    for (const { connection_id: id, key, models } of body.providers) {
      if (key && (find(id)?.generation ?? 0) !== key.expected_generation) refuse('stale_revision');
      if (!key && !find(id)) refuse('validation_failed');
      if (!key && find(id)!.state !== 'active' && models.some((model: Wire) => model.name === body.default_model)) refuse('validation_failed');
    }
    for (const { connection_id: id, key } of body.providers) {
      if (!key) continue;
      vault.set(id, key.value);
      const connection = find(id);
      if (connection) Object.assign(connection, { generation: connection.generation + 1, state: 'active' });
      else settings.connections.push({ connection_id: id, generation: 1, state: 'active' });
    }
    settings.generation++;
    settings.default_model = body.default_model;
    settings.providers = body.providers.map(({ key: _key, ...provider }: Wire) => structuredClone(provider));
    return { operation_id, generation: settings.generation, default_model: settings.default_model, connections: settings.providers
      .map(item => { const { connection_id: id, generation, state } = find(item.connection_id)!; return { connection_id: id, generation, active: state === 'active' }; }) };
  }

  const port = {
    contract: macroServerContract,
    scope: { account_id: 'account-alice' },
    binding: { instance_id: 'instance-alice-01' },
    generation: 1,
    permissions: ['server.read', 'providers.manage'],
    capabilities: { result: { usage: 'personal', capabilities: ['macro-server-providers-1'], expires_at: '2026-01-10T07:05:00Z' } },
    isCurrent: () => test.current,
    async sealed(request: Wire): Promise<Wire> {
      sent.push(structuredClone(request));
      const { contract, request_id, account_id, instance_id, operation } = request;
      const base = { contract, request_id, account_id, instance_id, operation };
      const special = test.before?.(request);
      if (special) return { ...base, ...special };
      try {
        const result = apply(request);
        test.after?.(request);
        return { ...base, type: 'response', result };
      } catch (error) {
        if (error instanceof Error) throw error;
        return { ...base, type: 'error', code: (error as Wire).code, retryable: false };
      }
    },
  } satisfies ServerProvidersPort;
  return { port, settings, vault, sent, test, writes: () => sent.filter(item => item.operation !== 'providers.read') };
}
