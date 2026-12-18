import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { isAllowedSecretHeader, readSecretRequest, SecretRequestError, secretValuePattern } from './chatPrivateCall';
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
      .destination.delivery).toEqual({ kind: 'header', name: 'X-Api-Key' });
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
