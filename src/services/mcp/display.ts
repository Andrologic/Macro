import type { MCPServer, MCPServerStatus } from '../../types';

export const getMCPStatusLabel = (status: MCPServerStatus): string => {
  switch (status) {
    case 'online':
      return 'Online';
    case 'degraded':
      return 'Degraded';
    case 'offline':
      return 'Offline';
    case 'unconfigured':
      return 'Unconfigured';
  }
};

/** The server list and search should not expose command arguments or URL parameters. */
export const getMCPServerHost = (server: MCPServer): string => {
  if (!server.transport || server.transport.type === 'stdio') return '';
  try {
    return new URL(server.transport.url).host;
  } catch {
    return '';
  }
};
