import type { MCPServer, MCPServerStatus } from '../../types';

export const MCP_STATUS_STYLES: Record<MCPServerStatus, string> = {
  online: 'bg-primary/10 text-foreground border-primary/40',
  degraded: 'bg-secondary text-secondary-foreground border-border',
  offline: 'bg-muted text-muted-foreground border-border',
  unconfigured: 'bg-destructive/10 text-foreground border-destructive/40',
};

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

export const summarizeMCPServerCommand = (server: MCPServer): string => {
  if (server.transport?.type === 'streamable_http' || server.transport?.type === 'sse') {
    return server.transport.url;
  }
  if (server.transport?.type !== 'stdio') {
    return server.description;
  }
  return [server.transport.command, ...(server.transport.args ?? [])]
    .filter(Boolean)
    .join(' ');
};
