import type { ArchitectProject, BlueprintSummary, BlueprintVersionSummary, VersionKey } from '../ipc/architectLibrary';
import type { LaunchPreview } from '../ipc/architectLaunch';

export type McpDelivery = { kind: 'bearer' } | { kind: 'header'; name: string } | { kind: 'none' } | { kind: 'account' };
export type McpProtocol = 'auto' | 'legacy' | 'modern';

/** Remote MCP server that the owner allows for one system. Never its secret. */
export interface McpDeclaration {
  /** `<library_id>/<system_id>` of the publication. */
  origin: string;
  server: string;
  /** null when the version asks for no secret, with the delivery `none`. */
  secret_name: string | null;
  delivery: McpDelivery;
  destination: string;
  protocol: McpProtocol;
  /** Exact names of tools that the owner declares to only read. */
  read_tools: string[];
}

export interface McpConnection {
  connection_id: string;
  generation: number;
  state: 'active' | 'reauth_required' | 'revoked';
  /** null after an addition that stopped before its end. */
  declaration: McpDeclaration | null;
}

/** Why a version cannot use one of its servers in a personal space. */
export type McpServiceIssue = 'name' | 'address' | 'secret' | 'tools';

/** What a version already says about one remote server, before its secret. */
export interface McpService {
  server: string;
  destination: string;
  issue: McpServiceIssue | null;
  /** Absent only with an issue. `delivery` is a suggestion. */
  declaration: McpDeclaration | null;
}

export interface McpSystem { version: VersionKey; name: string }

/** Local versions whose declarations can be reused. */
export interface McpPublicationSource {
  systems(): Promise<McpSystem[]>;
  services(version: VersionKey): Promise<McpService[]>;
}

type Preview = Pick<LaunchPreview, 'permissions' | 'remoteMcp' | 'remoteMcpSetup'>;

const NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const HEADER = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
const RESERVED_HEADERS = new Set(['host', 'content-length', 'accept', 'content-type', 'last-event-id', 'connection',
  'transfer-encoding', 'upgrade', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'expect', 'keep-alive']);
const LOCAL_NAMES = ['local', 'localhost', 'internal', 'lan'];

/** The protocol and the transport own the other headers. */
export const validMcpHeader = (name: string) =>
  HEADER.test(name) && !/^mcp-/i.test(name) && !RESERVED_HEADERS.has(name.toLowerCase());

/** Same rule as the server: HTTPS, a complete public DNS name, nothing hidden in
 * the address. The server still checks where the name leads. */
export function publicMcpAddress(value: string): boolean {
  const authority = /^https:\/\/([^\s\p{Cc}@?#\\/]+)(?:\/[^\s\p{Cc}@?#\\]*)?$/u.exec(value)?.[1];
  if (!authority || value.length > 2048) return false;
  const [host, port, ...rest] = authority.split(':');
  const labels = host.split('.');
  const last = labels[labels.length - 1].toLowerCase();
  if (rest.length || (port !== undefined && !(/^\d{1,5}$/.test(port) && Number(port) > 0 && Number(port) < 65_536))
    || labels.length < 2 || !labels.every(label => /^[A-Za-z0-9-]+$/.test(label)) || !/^[a-z]/.test(last)
    || LOCAL_NAMES.includes(last) || host.toLowerCase().endsWith('.home.arpa')) return false;
  try {
    // Parsing must not turn the approved address into another one.
    const { href } = new URL(value);
    return href === value || href === `${value}/`;
  } catch { return false; }
}

const exactTools = (tools: readonly string[]) =>
  tools.length > 0 && new Set(tools).size === tools.length && tools.every(tool => NAME.test(tool));

export function validMcpDeclaration(value: McpDeclaration): boolean {
  return NAME.test(value.server) && Boolean(value.origin.trim())
    && (value.delivery.kind === 'none' ? value.secret_name === null : Boolean(value.secret_name?.trim()))
    && publicMcpAddress(value.destination) && exactTools(value.read_tools)
    && (value.delivery.kind !== 'header' || validMcpHeader(value.delivery.name));
}

/** Tools that the agents and steps name on this server, or null if a rule is not exact. */
function namedTools({ agents, directCalls }: Preview['permissions'], server: string): string[] | null {
  const tools = new Set<string>();
  for (const { usage, target } of directCalls) {
    if (usage === 'declaredOnly' || target.type !== 'mcp' || target.server !== server) continue;
    if (usage !== 'reachable' || !NAME.test(target.tool)) return null;
    tools.add(target.tool);
  }
  for (const agent of Object.values(agents)) {
    if (agent.usage === 'declaredOnly' || !agent.mcpServers.includes(server)) continue;
    let named = false;
    for (const { action, match, effect } of agent.permissions.rules) {
      if (action !== 'mcp') continue;
      const slash = match?.indexOf('/') ?? -1;
      const target = slash < 0 ? null : match!.slice(0, slash);
      if (target !== null && target !== server && NAME.test(target)) continue;
      const tool = match?.slice(slash + 1) ?? '';
      if (target !== server || !NAME.test(tool) || !['allow', 'ask'].includes(effect)) return null;
      tools.add(tool);
      named = true;
    }
    if (!named) return null;
  }
  return tools.size ? [...tools].sort() : null;
}

/** The names come from an archive and may match a property of any object. */
const own = <T,>(values: Record<string, T> | undefined, name: string): T | undefined =>
  values && Object.hasOwn(values, name) ? values[name] : undefined;

/** The way chosen on this computer for this version, or the one suggested. */
function knownDelivery({ remoteMcp, remoteMcpSetup }: Preview, server: string, secret: string): McpDelivery {
  const chosen = own(own(remoteMcp, server)?.delivery, secret);
  const suggested = own(own(remoteMcpSetup, server)?.suggestions, secret);
  if (chosen && chosen !== 'Authorization: Bearer') return { kind: 'header', name: chosen };
  return !chosen && suggested?.type === 'header' ? { kind: 'header', name: suggested.name } : { kind: 'bearer' };
}

/** Remote servers that a version uses. Everything comes from its archive except
 * the header, so that the owner only checks it and types the secret. */
export function versionMcpServices(preview: Preview, libraryId: string, systemId: string): McpService[] {
  return Object.entries(preview.permissions.mcpServers).flatMap(([server, { usage, transport, requiredSecrets }]): McpService[] => {
    if (usage === 'declaredOnly' || transport.type !== 'remote') return [];
    const destination = transport.url;
    const tools = namedTools(preview.permissions, server);
    const issue: McpServiceIssue | null = !NAME.test(server) ? 'name' : !publicMcpAddress(destination) ? 'address'
      : requiredSecrets.length > 1 ? 'secret' : !tools ? 'tools' : null;
    const secret_name = requiredSecrets[0] ?? null;
    return [{ server, destination, issue, declaration: issue ? null : {
      origin: `${libraryId}/${systemId}`, server, secret_name, destination, protocol: 'auto',
      delivery: secret_name === null ? { kind: 'none' } : knownDelivery(preview, server, secret_name), read_tools: tools!,
    } }];
  });
}

/** Whether a version finds this connection for this server. The header does not
 * count: two connections that differ only by it are two accounts to choose from. */
export const servesMcp = (connection: McpConnection, wanted: McpDeclaration) => {
  const known = connection.declaration;
  return known !== null && (['origin', 'server', 'secret_name', 'destination'] as const).every(field => known[field] === wanted[field]);
};

/** `configuration.connections` of a publication. The server requires an explicit
 * choice, so a service with several active connections is left out. */
export function publicationConnections(services: readonly McpService[], connections: readonly McpConnection[]) {
  return services.flatMap(({ server, declaration }) => {
    const usable = declaration ? connections.filter(item => item.state === 'active' && servesMcp(item, declaration)) : [];
    return usable.length === 1 ? [{ component: `mcpServers/${server}`, connection_id: usable[0].connection_id }] : [];
  });
}

interface Library {
  listProjects(): Promise<ArchitectProject[]>;
  listBlueprints(projectId: string): Promise<BlueprintSummary[]>;
  listVersions(blueprintId: string): Promise<BlueprintVersionSummary[]>;
}

/** Latest saved version of each local system. */
export function localMcpSource(libraryId: string, library: Library, prepare: (version: VersionKey) => Promise<Preview>): McpPublicationSource {
  return {
    async systems() {
      const projects = await library.listProjects();
      const blueprints = (await Promise.all(projects.map(project => library.listBlueprints(project.id)))).flat();
      const systems = await Promise.all(blueprints.filter(item => !item.archived).map(async ({ id, name }) => {
        const numbers = (await library.listVersions(id)).filter(item => item.storageState !== 'recovery').map(item => item.number);
        return numbers.length ? [{ name, version: { blueprintId: id, number: Math.max(...numbers) } }] : [];
      }));
      return systems.flat().sort((a, b) => a.name.localeCompare(b.name));
    },
    services: async version => versionMcpServices(await prepare(version), libraryId, version.blueprintId),
  };
}
