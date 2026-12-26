import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  canOfferChatPrivateCall, isAllowedSecretHeader, isSendableSecretValue, readSecretRequest, SecretRequestError, secretValuePattern,
  storableSecretRefs,
} from './chatPrivateCall';
import { resolveScopedTurnConfiguration, type ScopedTurnConfiguration } from './configurationClient';
import type { ConfigSnapshot } from '../types/generated/config/ConfigSnapshot';
import { requireMacroToolRegistryEntry, SECRET_REQUEST_HEADERS } from '../shared/macroToolRegistry';
import { validateToolArguments } from './toolArgumentValidation';

const mcpCall = { kind: 'mcp_call', server_id: 'fixture', tool_name: 'read_status', arguments: {} };
const request = (overrides: Record<string, unknown> = {}) => ({
  reason: 'Read the status',
  fields: [{ name: 'API_KEY', label: 'Fixture key' }],
  destination: mcpCall,
  ...overrides,
});

describe('readSecretRequest', () => {
  it('fixes the destination and masks fields by default', () => {
    expect(readSecretRequest(request({ url: 'https://accounts.fixture.test/keys' }))).toEqual({
      reason: 'Read the status',
      fields: [{ name: 'API_KEY', label: 'Fixture key', secret: true }],
      url: 'https://accounts.fixture.test/keys',
      destination: {
        kind: 'mcp_call', serverId: 'fixture', toolName: 'read_status', arguments: {},
        delivery: { kind: 'bearer' },
      },
    });
  });

  it('refuses properties that belong to the other destination kind', () => {
    expect(() => readSecretRequest(request({ destination: { ...mcpCall, secret_refs: {} } })))
      .toThrow('remove secret_refs');
    expect(() => readSecretRequest(request({ destination: {
      kind: 'store', secret_refs: { API_KEY: 'macro-secret://mcp-env/fixture/API_KEY' }, server_id: 'fixture',
    } }))).toThrow('remove server_id');
  });

  it('refuses the former top-level format, which the model no longer sees', () => {
    expect(() => readSecretRequest({
      server_id: 'fixture', tool_name: 'read_status', reason: 'Read the status', arguments: {},
    })).toThrow(SecretRequestError);
  });

  it('matches the schema the shared validator applies before the parser', () => {
    const schema = requireMacroToolRegistryEntry('request_secret').parameters;
    const args = request({ url: 'https://accounts.fixture.test/keys', destination: {
      ...mcpCall, delivery: { kind: 'header', name: 'X-Api-Key' }, result_selection: { field: 'status', choices: ['down', 'ready'] },
    } });
    expect(validateToolArguments(args, schema)).toEqual([]);
    expect(() => readSecretRequest(args)).not.toThrow();
  });

  it.each([
    ['an unknown destination', request({ destination: { ...mcpCall, kind: 'store' } })],
    ['a missing reason', request({ reason: ' ' })],
    ['no fields', request({ fields: [] })],
    ['two fields for an MCP call', request({ fields: [{ name: 'A', label: 'A' }, { name: 'B', label: 'B' }] })],
    ['a visible field for an MCP call', request({ fields: [{ name: 'A', label: 'A', secret: false }] })],
    ['a lowercase field name', request({ fields: [{ name: 'api_key', label: 'Key' }] })],
    ['an http setup page', request({ url: 'http://accounts.fixture.test' })],
    ['credentials in the setup page', request({ url: 'https://user:pass@accounts.fixture.test' })],
    ['the Authorization header', request({ destination: { ...mcpCall, delivery: { kind: 'header', name: 'Authorization' } } })],
    ['the Cookie header', request({ destination: { ...mcpCall, delivery: { kind: 'header', name: 'Cookie' } } })],
    ['the Mcp-Session-Id header', request({ destination: { ...mcpCall, delivery: { kind: 'header', name: 'Mcp-Session-Id' } } })],
    ['the Mcp-Method header', request({ destination: { ...mcpCall, delivery: { kind: 'header', name: 'Mcp-Method' } } })],
    ['the MCP-Name header', request({ destination: { ...mcpCall, delivery: { kind: 'header', name: 'MCP-Name' } } })],
    ['the mcp-param-country header', request({ destination: { ...mcpCall, delivery: { kind: 'header', name: 'mcp-param-country' } } })],
    ['the TE header', request({ destination: { ...mcpCall, delivery: { kind: 'header', name: 'TE' } } })],
    ['the Trailer header', request({ destination: { ...mcpCall, delivery: { kind: 'header', name: 'Trailer' } } })],
    ['the Expect header', request({ destination: { ...mcpCall, delivery: { kind: 'header', name: 'Expect' } } })],
    ['the Keep-Alive header', request({ destination: { ...mcpCall, delivery: { kind: 'header', name: 'Keep-Alive' } } })],
    ['the Proxy-Connection header', request({ destination: { ...mcpCall, delivery: { kind: 'header', name: 'Proxy-Connection' } } })],
    ['the Proxy-Authorization header', request({ destination: { ...mcpCall, delivery: { kind: 'header', name: 'Proxy-Authorization' } } })],
    ['the User-Agent header', request({ destination: { ...mcpCall, delivery: { kind: 'header', name: 'User-Agent' } } })],
    ['the Referer header', request({ destination: { ...mcpCall, delivery: { kind: 'header', name: 'Referer' } } })],
    ['the Host header', request({ destination: { ...mcpCall, delivery: { kind: 'header', name: 'Host' } } })],
    ['the Content-Type header', request({ destination: { ...mcpCall, delivery: { kind: 'header', name: 'Content-Type' } } })],
    ['a tracing header', request({ destination: { ...mcpCall, delivery: { kind: 'header', name: 'X-Request-Id' } } })],
    ['a forwarding header', request({ destination: { ...mcpCall, delivery: { kind: 'header', name: 'X-Forwarded-For' } } })],
    ['the traceparent header', request({ destination: { ...mcpCall, delivery: { kind: 'header', name: 'traceparent' } } })],
    ['an unlisted custom header', request({ destination: { ...mcpCall, delivery: { kind: 'header', name: 'X-Custom' } } })],
    ['an invalid header name', request({ destination: { ...mcpCall, delivery: { kind: 'header', name: 'X Key' } } })],
    ['a missing arguments object', request({ destination: { ...mcpCall, arguments: [] } })],
  ])('refuses %s with a message the model can act on', (_case, args) => {
    expect(() => readSecretRequest(args)).toThrow(SecretRequestError);
  });

  it('accepts every listed key header, whatever its case', () => {
    for (const name of [...SECRET_REQUEST_HEADERS, 'x-api-key', 'PRIVATE-TOKEN']) {
      expect(isAllowedSecretHeader(name)).toBe(true);
    }
  });

  it('keeps the same list as the Rust check', () => {
    const rust = readFileSync(new URL('../../src-tauri/src/commands/mcp/private_call.rs', import.meta.url), 'utf8');
    const block = rust.match(/const SECRET_HEADERS: \[&str; \d+\] = \[([^\]]*)\]/)?.[1] ?? '';
    expect([...block.matchAll(/"([^"]+)"/g)].map(match => match[1]))
      .toEqual(SECRET_REQUEST_HEADERS.map(name => name.toLowerCase()));
  });

  it('accepts a named header', () => {
    expect(readSecretRequest(request({ destination: { ...mcpCall, delivery: { kind: 'header', name: 'X-Api-Key' } } }))
      .destination).toMatchObject({ kind: 'mcp_call', delivery: { kind: 'header', name: 'X-Api-Key' } });
  });
});

describe('secretValuePattern', () => {
  const accepts = (bearer: boolean, value: string) => new RegExp(`^(?:${secretValuePattern(bearer)})$`).test(value);
  it('matches the characters Rust accepts in each header', () => {
    expect(accepts(true, 'abc-123')).toBe(true);
    expect(accepts(true, 'two words')).toBe(false);
    expect(accepts(false, 'two words')).toBe(true);
    for (const value of [' leading', 'trailing ', 'accentué', '']) {
      expect(accepts(false, value)).toBe(false);
    }
  });
});

describe('isSendableSecretValue', () => {
  it('counts UTF-8 bytes and refuses control characters, as Rust does', () => {
    expect(isSendableSecretValue('mot de passe été')).toBe(true);
    expect(isSendableSecretValue('a'.repeat(4096))).toBe(true);
    // 2,049 characters, but 4,098 bytes.
    expect(isSendableSecretValue('é'.repeat(2049))).toBe(false);
    expect(isSendableSecretValue('two\nlines')).toBe(false);
    expect(isSendableSecretValue('tab\tinside')).toBe(false);
    expect(isSendableSecretValue('c1\u0085control')).toBe(false);
    expect(isSendableSecretValue('')).toBe(false);
  });
});

describe('store destination', () => {
  const login = [
    { name: 'DB_USER', label: 'Identifiant', secret: false },
    { name: 'DB_PASSWORD', label: 'Mot de passe' },
  ];
  const refs = {
    DB_USER: 'macro-secret://mcp-env/clients/DB_USER',
    DB_PASSWORD: 'macro-secret://mcp-env/clients/DB_PASSWORD',
  };
  const store = (secretRefs: Record<string, unknown>, fields: unknown = login) =>
    request({ fields, destination: { kind: 'store', secret_refs: secretRefs } });

  it('maps each field, masked or not, to its own reference', () => {
    expect(readSecretRequest(store(refs)).destination).toEqual({ kind: 'store', secretRefs: refs });
    expect(validateToolArguments(store(refs), requireMacroToolRegistryEntry('request_secret').parameters)).toEqual([]);
  });

  it.each([
    ['a field without reference', { DB_USER: refs.DB_USER }],
    ['a reference without field', { ...refs, OTHER: 'macro-secret://mcp-env/clients/OTHER' }],
    ['the same reference twice', { DB_USER: refs.DB_PASSWORD, DB_PASSWORD: refs.DB_PASSWORD }],
    ['a plain value', { ...refs, DB_USER: 'alice' }],
    ['no mapping', {}],
  ])('refuses %s', (_case, secretRefs) => {
    expect(() => readSecretRequest(store(secretRefs))).toThrow(SecretRequestError);
  });

  it('offers only the references MCP servers declare for themselves', () => {
    expect(storableSecretRefs({ declaredMcpServers: {
      // A disabled server can receive its credentials before it is turned on.
      clients: { enabled: false, transport: { type: 'stdio', env: { ...refs, REGION: 'eu', OTHER: 'macro-secret://mcp-env/billing/KEY' } } },
      billing: {
        transport: { type: 'streamable_http', headers: { 'X-Api-Key': 'macro-secret://mcp-env/billing/X-Api-Key' } },
        authorization: { type: 'oauth', clientSecretRef: 'macro-secret://mcp-oauth-client/billing' },
      },
      // Older documents write the OAuth reference in snake_case.
      legacy: { transport: { type: 'sse', headers: { KEY: 'macro-secret://mcp-env/legacy/KEY' } } },
      crm: { transport: { type: 'streamable_http' }, authorization: { type: 'oauth', client_secret_ref: 'macro-secret://mcp-oauth-client/crm' } },
    } }).sort()).toEqual([
      'macro-secret://mcp-env/billing/X-Api-Key',
      refs.DB_PASSWORD,
      refs.DB_USER,
      'macro-secret://mcp-oauth-client/billing',
      'macro-secret://mcp-oauth-client/crm',
    ]);
  });

  it('reads every server of the global tools document, enabled or not', () => {
    const snapshot = { effective: { tools: { mcpServers: {
      clients: { enabled: false, transport: { type: 'stdio', env: { DB_PASSWORD: refs.DB_PASSWORD } } },
    } } }, projectEffective: {} } as unknown as ConfigSnapshot;
    const config = resolveScopedTurnConfiguration(snapshot, { projectIds: [], mode: 'Chat' });
    expect(config.mcpServers).toEqual({});
    expect(storableSecretRefs(config)).toContain(refs.DB_PASSWORD);
  });
});

describe('canOfferChatPrivateCall', () => {
  const config = (overrides: Partial<ScopedTurnConfiguration>): ScopedTurnConfiguration => ({
    projectIds: [], focusProjectId: null, riskLevel: 'automatic', maxTurns: null, models: {}, builtInTools: {},
    modeTools: {}, allowedMcpServerIds: [], mcpServers: {}, declaredMcpServers: {}, ...overrides,
  });
  const desktop = <T,>(run: () => T): T => {
    const scope = globalThis as { isTauri?: boolean };
    const previous = scope.isTauri;
    scope.isTauri = true;
    try { return run(); } finally { scope.isTauri = previous; }
  };
  const stdio = { enabled: false, transport: { type: 'stdio', env: { DB_PASSWORD: 'macro-secret://mcp-env/clients/DB_PASSWORD' } } };

  it('needs somewhere to send or save the values', () => desktop(() => {
    expect(canOfferChatPrivateCall(config({}))).toBe(false);
    // A disabled server can still receive its credentials in the vault.
    expect(canOfferChatPrivateCall(config({ declaredMcpServers: { clients: stdio } }))).toBe(true);
    expect(canOfferChatPrivateCall(config({ declaredMcpServers: { clients: stdio }, riskLevel: 'strict' }))).toBe(false);
  }));

  it('follows Rust when it refuses every declared reference', () => desktop(() => {
    // For example a place an AI provider also reads, or a server a loaded project redefines.
    const refused = config({ declaredMcpServers: { clients: stdio }, storableSecretRefs: [] });
    expect(canOfferChatPrivateCall(refused)).toBe(false);
    expect(storableSecretRefs(refused)).toEqual([]);
    const accepted = config({ declaredMcpServers: {}, storableSecretRefs: ['macro-secret://mcp-env/clients/DB_PASSWORD'] });
    expect(storableSecretRefs(accepted)).toEqual(['macro-secret://mcp-env/clients/DB_PASSWORD']);
    expect(canOfferChatPrivateCall(accepted)).toBe(true);
  }));
});
