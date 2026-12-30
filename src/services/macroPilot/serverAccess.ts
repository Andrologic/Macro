/** Desktop view models only. Connect does not yet define these operations.
 * The authenticated adapter must reconcile independent receipts on read,
 * including unknown outcomes. Never project credentials or raw errors here. */
export interface AccessScope {
  relayOrigin: string;
  account_id: string;
  session_id: string;
  device_id: string;
  instance_id: string;
  space_id: string;
  rights_generation: number;
}

export type McpConnection = {
  connection_id: string;
  destination: string;
  permissions: readonly string[];
  binding_sha256: string;
  generation: number;
  state: 'active' | 'reauth_required' | 'revoked';
  pending: boolean;
} & ({ authentication: 'secret'; secret_names: readonly string[] } | { authentication: 'authorization' });

export interface McpPort {
  list(): Promise<readonly McpConnection[]>;
  // Verify destination, binding and expected generation, seal to the confirmed
  // instance before transit. A revoked entry requires explicit reconnection.
  connect(connection: McpConnection, secrets?: Readonly<Record<string, string>>): Promise<void>;
  revoke(connection: McpConnection): Promise<void>;
}

export interface GuestAccess {
  account_id: string;
  state: 'invited' | 'expired' | 'cancelling' | 'cancelled' | 'active' | 'removing' | 'removed';
  expires_at?: string;
  // Bound to this specific invitation or grant, never a later re-invitation.
  cancel?: () => Promise<void>;
  remove?: () => Promise<void>;
}

export interface InvitationPort {
  list(): Promise<readonly GuestAccess[]>;
  // Connect verifies management independently of the availability of the host.
  canManage(): boolean;
  // Absent if the operator has withdrawn permission to issue new invitations.
  invite?(account: string): Promise<void>;
}

export interface ServerAccessPort {
  readonly scope: Readonly<AccessScope>;
  isCurrent(): boolean;
  mcp?: McpPort;
  // Only supplied for the administrator. The relay checks each operation.
  invitations?: InvitationPort;
}

export interface AccessPanel<T> {
  key: string;
  port: T;
  current(): boolean;
}

export interface ServerAccess {
  mcp?: AccessPanel<McpPort> & { canConnect(): boolean };
}

export function serverAccess(adapter: ServerAccessPort | undefined, target: AccessScope,
  permissions: readonly string[], capabilities: () => {
    usage: 'personal' | 'invited';
    agent_capabilities: readonly { capability: string; state: string }[];
  },
  fresh: () => boolean): ServerAccess {
  if (!adapter) return {};
  const matches = () => (Object.keys(target) as (keyof AccessScope)[]).every(key => adapter.scope[key] === target[key]);
  // Remount private inputs and account lists on a change of identity or grant.
  const key = JSON.stringify(target);
  const canConnect = () => current() && capabilities().agent_capabilities.some(item => item.capability === 'remote_mcp' && item.state === 'available');
  const current = () => fresh() && matches() && adapter.isCurrent();
  if (!matches() || !adapter.isCurrent()) return {};
  return {
    mcp: permissions.includes('connections.manage') && adapter.mcp
      ? { key, port: adapter.mcp, current, canConnect } : undefined,
  };
}
