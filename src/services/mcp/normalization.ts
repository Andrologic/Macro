import type { MCPServer, MCPTool } from '../../types';
import { buildMCPToolId, normalizeMCPIdentifier } from './identifiers';

export const isMCPServerEnabled = (server: MCPServer): boolean =>
  server.config?.enabled === true;

export const hasRunnableMCPTransport = (server: Pick<MCPServer, 'transport'>): boolean => {
  const transport = server.transport;
  return transport?.type === 'stdio'
    ? transport.command.trim().length > 0
    : Boolean(transport && 'url' in transport && transport.url.trim().length > 0);
};

const sameEntries = (a: Record<string, string> = {}, b: Record<string, string> = {}) =>
  Object.keys(a).length === Object.keys(b).length &&
  Object.entries(a).every(([key, value]) => b[key] === value);

export const sameMCPConnection = (a: MCPServer, b: MCPServer): boolean => {
  const left = a.transport;
  const right = b.transport;
  if (!left || !right) return left === right;
  if (left.type === 'stdio' || right.type === 'stdio') {
    return left.type === 'stdio' && right.type === 'stdio' &&
      left.command === right.command &&
      JSON.stringify(left.args ?? []) === JSON.stringify(right.args ?? []) &&
      sameEntries(left.env, right.env);
  }

  const auth = a.authorization;
  const nextAuth = b.authorization;
  return left.type === right.type &&
    left.url === right.url &&
    sameEntries(left.headers, right.headers) &&
    (a.protocol?.mode ?? 'auto') === (b.protocol?.mode ?? 'auto') &&
    auth?.type === nextAuth?.type &&
    auth?.clientId === nextAuth?.clientId &&
    auth?.clientMetadataUrl === nextAuth?.clientMetadataUrl &&
    auth?.clientSecretRef === nextAuth?.clientSecretRef &&
    JSON.stringify([...new Set(auth?.scopes)].sort()) === JSON.stringify([...new Set(nextAuth?.scopes)].sort());
};

export const normalizeMCPServerTools = (
  server: Pick<MCPServer, 'id' | 'tools'>,
  tools: MCPTool[] = server.tools ?? []
): MCPTool[] => {
  const normalized = tools.map((tool) => ({
    ...tool,
    id: tool.id || buildMCPToolId(server.id, tool.name),
    serverId: server.id,
    inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
    enabled: tool.enabled !== false,
  }));
  assertUniqueMCPToolIds(normalized);
  return normalized;
};

export const normalizeMCPServer = (server: Partial<MCPServer> & { id: string }): MCPServer => {
  const id = normalizeMCPIdentifier(server.id || server.name || 'server');
  const normalized: MCPServer = {
    ...server,
    id,
    name: server.name?.trim() || id,
    category: server.category ?? 'development',
    status: server.status ?? (hasRunnableMCPTransport(server) ? 'offline' : 'unconfigured'),
    description: server.description ?? 'Custom MCP server',
    icon: server.icon ?? 'server',
    transport: server.transport,
    lastErrorCode: server.lastErrorCode ?? null,
    lastError: server.lastError ?? null,
    discoveredAt: server.discoveredAt ?? null,
    config: {
      ...(server.config ?? {}),
      enabled: server.config?.enabled === true,
    },
  };

  return {
    ...normalized,
    tools: normalizeMCPServerTools(normalized),
  };
};

export const toMCPServerSettingsMap = (servers: MCPServer[]): Record<string, MCPServer> =>
  Object.fromEntries(
    servers.map((server) => {
      const normalized = normalizeMCPServer(server);
      return [normalized.id, normalized];
    })
  );

export const isMCPServerRecord = (value: unknown): value is MCPServer =>
  Boolean(value && typeof value === 'object' && 'id' in value && 'name' in value);

/** Refuse ambiguous catalogs before exposing any callable tool. */
export const assertUniqueMCPToolIds = (tools: readonly MCPTool[]): void => {
  const names = new Map<string, string>();
  for (const tool of tools) {
    if (names.has(tool.id)) {
      throw new Error(`Ambiguous MCP tool ID "${tool.id}": "${names.get(tool.id)}" and "${tool.name}".`);
    }
    names.set(tool.id, tool.name);
  }
};
