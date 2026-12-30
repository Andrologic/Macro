import { describe, expect, it } from 'bun:test';
import { macroServerContract } from '../../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import { PilotClientError } from './clientError';
import { invalidDraftFields, ServerProviders, type ProviderDraft } from './serverProviders';
import { syntheticProviders } from './serverProviders.testSupport';

const first: ProviderDraft = { alias: 'first', protocol: 'openai-responses', destination: 'https://first.example.test/v1/', models: ['model-a', 'team/model-b'], makeDefault: false };
const second: ProviderDraft = { alias: 'second', protocol: 'anthropic-messages', destination: 'https://second.example.test', models: ['model-a'], makeDefault: false };
const KEYS = ['synthetic-key-first-0001', 'synthetic-key-second-0002', 'synthetic-key-renewed-0003'] as const;

async function setup() {
  const server = syntheticProviders();
  const service = new ServerProviders(server.port, () => server.test.now);
  await service.refresh();
  return { ...server, service, read: () => service.snapshot().settings!, notice: () => service.snapshot().notice };
}
async function configured() {
  const value = await setup();
  expect(await value.service.add(first, KEYS[0])).toBe(true);
  expect(await value.service.add(second, KEYS[1])).toBe(true);
  const [a, b] = value.read().providers.map(item => item.connection_id);
  return { ...value, a, b };
}

describe('personal providers of the associated server', () => {
  it('declares two providers, then changes the default model without any key', async () => {
    const { service, read, writes, vault, a, b } = await configured();
    expect([vault.get(a), vault.get(b)]).toEqual([KEYS[0], KEYS[1]]);
    expect(read()).toMatchObject({ generation: 2, default_model: 'first/model-a' });
    expect(read().providers[0]).toMatchObject({ provider_id: 'provider-first', destination: 'https://first.example.test/v1',
      models: [{ name: 'first/model-a' }, { name: 'first/team/model-b', model_id: 'team/model-b' }] });
    expect(writes()[1].body.providers.map((item: { key: unknown }) => item.key)).toEqual([null, { expected_generation: 0, value: KEYS[1] }]);
    expect(await service.setDefault('second/model-a')).toBe(true);
    expect(read().default_model).toBe('second/model-a');
    expect(JSON.stringify(writes()[2])).not.toContain('synthetic-key');
  });

  it('rotates, disables and reconnects a key with the generation last read', async () => {
    const { service, read, writes, vault, a } = await configured();
    expect(await service.setKey(a, KEYS[2])).toBe(true);
    expect(writes().at(-1)).toMatchObject({ operation: 'providers.renew', body: { connection_id: a, expected_generation: 1 } });
    expect(vault.get(a)).toBe(KEYS[2]);
    expect(await service.disable(a)).toBe(true);
    expect(vault.has(a)).toBe(false);
    // The default model stays on the disabled provider, and nothing replaces it.
    expect(read()).toMatchObject({ default_model: 'first/model-a', connections: [{ state: 'revoked', generation: 3 }, { state: 'active' }] });
    expect(await service.setKey(a, KEYS[0])).toBe(true);
    expect(writes().at(-1)).toMatchObject({ operation: 'providers.configure', body: { providers: [{ key: { expected_generation: 3 } }, { key: null }] } });
    expect(read().connections[0]).toMatchObject({ state: 'active', generation: 4 });
  });

  it('keeps known names and efforts when the models change', async () => {
    const { service, settings, read, a } = await configured();
    settings.providers[0].models[0] = { name: 'legacy/model-a', model_id: 'model-a', efforts: ['high'] };
    settings.default_model = 'legacy/model-a';
    await service.refresh();
    expect(await service.edit(a, { protocol: 'chat-completions', models: ['model-a', 'model-c'], makeDefault: false })).toBe(true);
    expect(read().providers[0]).toMatchObject({ protocol: 'chat-completions', models: [
      { name: 'legacy/model-a', efforts: ['high'] }, { name: 'legacy/model-c', model_id: 'model-c', efforts: [] }] });
  });

  it('disables the key of a removed provider, but never leaves the space without a usable default', async () => {
    const { service, read, writes, vault, notice, a, b } = await configured();
    const before = writes().length;
    expect(await service.remove(a)).toBe(false);
    expect(notice()).toBe('default_required');
    expect(writes()).toHaveLength(before);
    expect(await service.remove(b)).toBe(true);
    expect(vault.has(b)).toBe(false);
    expect(await service.remove(a)).toBe(true);
    expect(read()).toMatchObject({ providers: [], default_model: null });
    // The same provider finds its connection again, with its generation.
    expect(await service.add(first, KEYS[0])).toBe(true);
    expect(read().providers[0].connection_id).toBe(a);
  });

  it('reads the server again after a lost answer and never repeats the write', async () => {
    const { service, test, read, writes, notice, a } = await configured();
    const before = writes().length;
    test.after = ({ operation }) => { if (operation === 'providers.renew') throw new Error(`lost ${KEYS[2]}`); };
    expect(await service.setKey(a, KEYS[2])).toBe(false);
    expect(notice()).toBe('unconfirmed');
    expect(writes()).toHaveLength(before + 1);
    expect(read().connections[0].generation).toBe(2);
    expect(JSON.stringify(service)).not.toContain('synthetic-key');
  });

  it('finishes a declaration interrupted after its key was stored', async () => {
    const { service, settings, test, read } = await setup();
    test.before = ({ operation, body }) => {
      if (operation !== 'providers.configure') return;
      settings.connections.push({ connection_id: body.providers[0].connection_id, generation: 1, state: 'active' });
      return { type: 'error', code: 'unavailable', retryable: true };
    };
    expect(await service.add(first, KEYS[0])).toBe(false);
    test.before = undefined;
    expect(await service.add(first, KEYS[0])).toBe(true);
    expect(read().connections).toEqual([{ connection_id: read().providers[0].connection_id, generation: 2, state: 'active' }]);
  });

  it('explains refusals without details, and drops everything with the session', async () => {
    const { service, test, settings, notice, a } = await configured();
    settings.connections[0].generation = 9;
    expect(await service.setKey(a, KEYS[2])).toBe(false);
    expect(notice()).toBe('changed');
    for (const [code, expected] of [['stale_rights', 'rights'], ['forbidden', 'rights'], ['validation_failed', 'refused'], ['unavailable', 'unavailable']]) {
      test.before = ({ operation }) => operation === 'providers.renew' ? { type: 'error', code, retryable: code === 'unavailable' } : undefined;
      await service.setKey(a, KEYS[2]);
      expect(notice()).toBe(expected as never);
    }
    test.before = () => { throw new PilotClientError('invalid_configuration'); };
    await service.setKey(a, KEYS[2]);
    expect(notice()).toBe('refused');
    test.before = () => { test.current = false; };
    await service.refresh();
    expect(service.snapshot().settings).toBeNull();
  });

  it('sends nothing without the capability, the right, fresh rights or a valid key', async () => {
    const { port, sent, service, test, a } = await configured();
    const count = sent.length;
    expect(new ServerProviders({ ...port, permissions: ['server.read'] }).blocked()).toBe('forbidden');
    for (const change of [{ capabilities: [] }, { usage: 'invited' }]) {
      expect(new ServerProviders({ ...port, capabilities: { result: { ...port.capabilities.result, ...change } } }).blocked()).toBe('unsupported');
    }
    test.now = Date.parse('2026-01-10T07:05:00Z');
    expect(await service.disable(a)).toBe(false);
    expect(sent).toHaveLength(count);
  });

  it('checks a draft before sending', async () => {
    const { service, writes, read } = await configured();
    const count = writes().length;
    for (const destination of ['http://first.example.test', 'https://user:pass@first.example.test', 'https://first.example.test/?key=1', 'first.example.test']) {
      expect(invalidDraftFields({ ...first, alias: 'third', destination }, read())).toEqual(['destination']);
    }
    expect(invalidDraftFields({ ...first, models: ['model-a', 'model-a'] }, read())).toEqual(['alias', 'models']);
    expect(invalidDraftFields({ ...first, alias: 'a/b', models: [] }, read())).toEqual(['alias', 'models']);
    expect(await service.add({ ...first, alias: 'third' }, 'key with spaces')).toBe(false);
    expect(writes()).toHaveLength(count);
  });

  it('only sends messages of the shared contract', async () => {
    const { service, sent, b } = await configured();
    await service.setKey(b, KEYS[2]);
    await service.disable(b);
    await service.setKey(b, KEYS[1]);
    await service.remove(b);
    expect(sent.map(message => macroServerContract.validateMessage(message))).toEqual(sent.map(() => ({ valid: true, code: null })));
  });
});

it('allows plain HTTP only on the server’s canonical loopback addresses', async () => {
  const { read } = await setup();
  const invalid = (destination: string) => invalidDraftFields({ ...first, destination }, read());
  for (const host of ['127.0.0.1', '127.1.2.3', '[::1]']) expect(invalid('http://' + host + ':11434/v1')).toEqual([]);
  for (const host of ['localhost', '127.1', '127.0.0.1.example.org', '10.0.0.1', '[fd00::20]', '2130706433']) {
    expect(invalid('http://' + host + ':11434/v1')).toEqual(['destination']);
  }
  expect(invalid('https://192.168.1.20:8443/v1')).toEqual([]);
});
