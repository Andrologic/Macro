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
export const getMCPServerLocation = (server: MCPServer): string => {
  if (!server.transport) return '';
  if (server.transport.type === 'stdio') {
    const command = server.transport.command.trim();
    if (/\s/.test(command)) return '';
    const executable = command.split(/[\\/]/).pop() ?? '';
    return /^[\w.+-]+$/.test(executable) ? executable : '';
  }
  try {
    return new URL(server.transport.url).host;
  } catch {
    return '';
  }
};
