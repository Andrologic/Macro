import type { MCPServer } from '../../types';

export const MCP_ENV_SECRET_REF_PREFIX = 'macro-secret://mcp-env/';
export const SENSITIVE_MCP_ENV_KEY_PATTERN =
  /(TOKEN|SECRET|PASSWORD|PASS|API[_-]?KEY|ACCESS[_-]?KEY|AUTH|CREDENTIAL)/i;

export const isSensitiveMCPEnvKey = (key: string): boolean =>
  SENSITIVE_MCP_ENV_KEY_PATTERN.test(key);

export const isMCPEnvSecretRef = (value: string): boolean =>
  value.startsWith(MCP_ENV_SECRET_REF_PREFIX);

export const shouldMaskMCPEnvValue = (key: string, value: string): boolean =>
  isSensitiveMCPEnvKey(key) || isMCPEnvSecretRef(value);

export const parseMCPEnvSecretRef = (
  value: string
): { serverId: string; key: string; id: string } | null => {
  if (!isMCPEnvSecretRef(value)) return null;
  const suffix = value.slice(MCP_ENV_SECRET_REF_PREFIX.length);
  const separator = suffix.indexOf('/');
  if (separator <= 0 || separator === suffix.length - 1) return null;
  const serverId = suffix.slice(0, separator);
  const key = suffix.slice(separator + 1);
  return { serverId, key, id: `${serverId}/${key}` };
};

export const collectMCPEnvSecretRefs = (
  servers: Record<string, MCPServer>
): Map<string, { serverId: string; key: string }> => {
  const refs = new Map<string, { serverId: string; key: string }>();
  Object.values(servers).forEach((server) => {
    if (server.transport?.type !== 'stdio') return;
    Object.values(server.transport.env ?? {}).forEach((value) => {
      const ref = parseMCPEnvSecretRef(value);
      if (ref) {
        refs.set(ref.id, { serverId: ref.serverId, key: ref.key });
      }
    });
  });
  return refs;
};

export const parseMCPArgs = (value: string): string[] => {
  const trimmed = value.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === 'string')
        : [];
    } catch {
      // Fall through to shell-style parsing for a partially typed JSON value.
    }
  }
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let index = 0; index < trimmed.length; index += 1) {
    const character = trimmed[index];
    if (quote && character === '\\' && index + 1 < trimmed.length) {
      const next = trimmed[index + 1];
      if (next === quote || next === '\\') {
        current += next;
        index += 1;
        continue;
      }
    }
    if (character === '"' || character === "'") {
      if (quote === character) {
        quote = null;
      } else if (!quote) {
        quote = character;
      } else {
        current += character;
      }
      continue;
    }
    if (!quote && /\s/.test(character)) {
      if (current) {
        args.push(current);
        current = '';
      }
      continue;
    }
    current += character;
  }
  if (current) args.push(current);
  return args;
};

export const formatMCPArgsForEdit = (args: string[] = []): string => {
  const plain = args.join(' ');
  const parsed = parseMCPArgs(plain);
  return parsed.length === args.length && parsed.every((value, i) => value === args[i])
    ? plain
    : JSON.stringify(args);
};

export type MCPEntry = { key: string; value: string; stored?: boolean };

export const mcpEntriesForEdit = (values: Record<string, string> = {}): MCPEntry[] =>
  Object.entries(values).map(([key, value]) => shouldMaskMCPEnvValue(key, value)
    ? { key, value: '', stored: true }
    : { key, value });

// Keep bulk paste available without collapsing duplicate keys before validation.
export const parsePastedMCPEntries = (text: string, headers: boolean): MCPEntry[] | null => {
  const entries: MCPEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const separator = line.search(headers ? /[:=]/ : /=/);
    if (separator <= 0) return null;
    entries.push({ key: line.slice(0, separator).trim(), value: line.slice(separator + 1).trim() });
  }
  return entries.length ? entries : null;
};

export const resolveMCPEntries = (
  entries: MCPEntry[],
  headers: boolean,
  previous: Record<string, string> = {},
): { values: Record<string, string> } | { index: number; issue: 'duplicate' | 'invalid' } => {
  const seen = new Set<string>();
  const pairs: [string, string][] = [];
  for (const [index, entry] of entries.entries()) {
    const key = entry.key.trim();
    if (!key && !entry.value && !entry.stored) continue;
    const normalized = headers ? key.toLowerCase() : key;
    if (seen.has(normalized)) return { index, issue: 'duplicate' };
    if (!key || (headers ? !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) : /[=\s]/.test(key))) {
      return { index, issue: 'invalid' };
    }
    seen.add(normalized);
    if (entry.stored && !entry.value && !Object.hasOwn(previous, key)) return { index, issue: 'invalid' };
    pairs.push([key, entry.stored && !entry.value ? previous[key] : entry.value]);
  }
  return { values: Object.fromEntries(pairs) };
};
