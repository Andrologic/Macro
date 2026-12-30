import { CircleCheck, CircleDashed, List, Pencil, ServerOff, TriangleAlert } from 'lucide-react';
import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { MCPServer, MCPTool } from '../../../types';
import {
  formatMCPEnvForEdit,
  formatMCPArgsForEdit,
  getMCPServerHost,
  getMCPStatusLabel,
  normalizeMCPIdentifier,
  parseMCPArgs,
  parseMCPEnv,
} from '../../../services/mcp';
import { Icon } from '../../ui/Icon';
import { Switch } from '../../ui/Switch';
import { notify } from '../../ui/toastService';
import {
  matchesSettingsSearch,
  SettingsCollectionHeader,
  SettingsSearchEmpty,
} from '../search/SettingsSearch';

import { SettingsEmptyState } from '../../shared/SettingsEmptyState';
import { Dialog } from '../../ui/Dialog';
import { SearchBar } from '../../ui/SearchBar';
import { Button } from '../../ui/Button';
import { ConnectionIdentity, ConnectionStatus } from '../views/ai/ConnectionRow';
import { emptyDraft, MCPServerForm, type MCPFormErrors, type MCPServerDraft } from './MCPServerForm';

interface MCPServersPanelProps {
  servers: MCPServer[];
  searchQuery: string;
  onToggleServer: (serverId: string) => Promise<void> | void;
  onUpsertServer: (server: MCPServer) => Promise<void>;
  onRemoveServer: (serverId: string) => Promise<void>;
  onRefreshServerTools: (serverId: string) => Promise<void>;
  onAuthorizeServer: (serverId: string) => Promise<void>;
  onLogoutServer: (serverId: string) => Promise<void>;
  onStoreOAuthClientSecret: (serverId: string, value: string) => Promise<string>;
  onDeleteOAuthClientSecret: (serverId: string) => Promise<void>;
}

type MCPErrorAction = 'authorize' | 'edit' | 'retry';

export const getMCPErrorAction = (
  server: Pick<MCPServer, 'authorization' | 'lastErrorCode'>,
): MCPErrorAction => {
  const code = server.lastErrorCode?.toUpperCase() ?? '';
  if (code.includes('AUTH') || code.includes('OAUTH')) {
    return server.authorization?.type === 'oauth' ? 'authorize' : 'edit';
  }
  if (
    code.includes('CONFIG') ||
    code.includes('INVALID') ||
    code.includes('UNCONFIGURED') ||
    code.includes('SECRET')
  ) {
    return 'edit';
  }
  return 'retry';
};

const toolSearchFields = (tool: MCPTool) => [tool.name, tool.description];

function MCPToolCatalog({ server, searchQuery, onClose }: {
  server: MCPServer;
  searchQuery: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [initialQuery] = useState(() =>
    server.tools?.some(tool => matchesSettingsSearch(searchQuery, ...toolSearchFields(tool)))
      ? searchQuery.trim()
      : ''
  );
  const [query, setQuery] = useState(initialQuery);
  const items = server.tools?.filter(tool => matchesSettingsSearch(query, ...toolSearchFields(tool))) ?? [];
  const title = t('tools.mcp.catalog', 'Tools from {{name}}', { name: server.name });
  return (
    <Dialog title={title} onClose={onClose} closeOnBackdropClick
      panelClassName="flex max-h-[80vh] w-full max-w-lg flex-col gap-3 rounded-xl border border-border bg-card p-4 shadow-xl">
      <div className="flex items-center justify-between gap-2">
        <h3 className="min-w-0 break-words text-sm font-medium">{title}</h3>
        <Button size="sm" variant="ghost" className="h-8 w-8 shrink-0 p-0" onClick={onClose} aria-label={t('common.close', 'Close')}>
          <Icon name="x" size={16} />
        </Button>
      </div>
      {(initialQuery || (server.tools?.length ?? 0) > 8) && (
        <SearchBar className="h-9 shrink-0 bg-background" value={query} onChange={setQuery}
          placeholder={t('tools.mcp.searchTools', 'Search tools…')} />
      )}
      <ul className="settings-group min-h-0 overflow-y-auto">
        {items.map(tool => (
          <li key={tool.id} className="break-words py-2">
            <span className="text-sm font-medium">{tool.name}</span>
            {tool.description && <p className="text-xs text-muted-foreground">{tool.description}</p>}
          </li>
        ))}
        {!items.length && <li className="py-3 text-center text-sm text-muted-foreground">{t('tools.noToolsFound', 'No tools found')}</li>}
      </ul>
      {server.discoveredAt && (
        <p className="text-xs text-muted-foreground">
          {t('tools.mcp.discoveredAt', 'Last refreshed {{time}}', { time: new Date(server.discoveredAt).toLocaleString() })}
        </p>
      )}
    </Dialog>
  );
}

interface RowProps {
  searchQuery: string;
  server: MCPServer;
  onEdit: (server: MCPServer) => void;
  onRefresh: (serverId: string) => Promise<void>;
  onToggle: (serverId: string) => Promise<void>;
  onAuthorize: (serverId: string) => Promise<void>;
}

function MCPServerRow({ server, searchQuery, onEdit, onRefresh, onToggle, onAuthorize }: RowProps) {
  const { t } = useTranslation();
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const enabled = server.config?.enabled === true;
  const count = server.tools?.length ?? 0;
  const error = server.lastError || server.lastErrorCode;
  const recovery = error ? getMCPErrorAction(server) : null;
  const connect = server.authorization?.type === 'oauth' && (recovery === 'authorize' || (!error && server.status === 'offline'));
  const status = !enabled ? t('common.disabled', 'Disabled')
    : recovery === 'authorize' ? t('tools.mcp.signIn', 'Sign-in required')
    : t(`tools.mcp.status.${server.status}`, getMCPStatusLabel(server.status));
  const symbol = !enabled ? ServerOff : error || server.status === 'degraded' || server.status === 'unconfigured'
    ? TriangleAlert : server.status === 'online' ? CircleCheck : CircleDashed;
  const location = server.transport?.type === 'stdio' ? t('tools.mcp.local', 'This computer') : getMCPServerHost(server);
  const run = async (action: (serverId: string) => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await action(server.id);
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="py-1" aria-label={server.name}>
      <div className="settings-row min-h-14">
        <ConnectionIdentity name={server.name} status={<ConnectionStatus Icon={symbol} label={status} />}>
          {location && <span className="max-w-full truncate text-xs text-muted-foreground" title={location}>{location}</span>}
        </ConnectionIdentity>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
          {count > 0 && (
            <Button size="sm" variant="ghost" className="px-1.5 text-xs" aria-haspopup="dialog"
              title={t('tools.mcp.catalog', 'Tools from {{name}}', { name: server.name })} onClick={() => setCatalogOpen(true)}>
              <List aria-hidden="true" size={14} />
              {t('tools.mcp.toolCount', '{{count}} tools', { count })}
            </Button>
          )}
          {enabled && connect && (
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run(onAuthorize)}>
              {t('tools.mcp.oauth.authorize', 'Connect')}
            </Button>
          )}
          {enabled && recovery !== 'edit' && recovery !== 'authorize' && (
            <Button size="sm" variant="ghost" className="h-8 min-w-8 px-2" disabled={busy}
              aria-label={recovery === 'retry' ? t('tools.mcp.errorActionRetry', 'Try again') : t('tools.mcp.refreshTools', 'Refresh tools')}
              title={t('tools.mcp.refreshTools', 'Refresh tools')} onClick={() => void run(onRefresh)}>
              <Icon name="refresh-cw" size={15} />
              {recovery === 'retry' && t('tools.mcp.errorActionRetry', 'Try again')}
            </Button>
          )}
          <Button size="sm" className="px-2" variant={recovery === 'edit' && enabled ? 'secondary' : 'ghost'}
            title={t('common.edit', 'Edit')} disabled={busy} onClick={() => onEdit(server)}>
            <Pencil aria-hidden="true" size={15} className="hidden [@container(max-width:29rem)]:block" />
            <span className="[@container(max-width:29rem)]:sr-only">{t('common.edit', 'Edit')}</span>
          </Button>
          <Switch checked={enabled} disabled={busy} className="ml-1 aria-[checked=false]:bg-foreground/30"
            aria-label={t('tools.mcp.enableNamed', 'Enable {{name}}', { name: server.name })}
            onCheckedChange={() => void run(onToggle)} />
        </div>
      </div>
      {enabled && error && !connect && (
        <p className="break-words pb-2 pl-11 text-xs text-destructive" title={server.lastErrorCode ?? undefined}>
          {error}
        </p>
      )}
      {catalogOpen && <MCPToolCatalog server={server} searchQuery={searchQuery} onClose={() => setCatalogOpen(false)} />}
    </li>
  );
}

export const MCPServersPanel: React.FC<MCPServersPanelProps> = ({
  servers,
  searchQuery,
  onToggleServer,
  onUpsertServer,
  onRemoveServer,
  onRefreshServerTools,
  onAuthorizeServer,
  onLogoutServer,
  onStoreOAuthClientSecret,
  onDeleteOAuthClientSecret,
}) => {
  const { t } = useTranslation();
  const [adding, setAdding] = useState(false);
  const [editingServerId, setEditingServerId] = useState<string | null>(null);
  const [draft, setDraft] = useState<MCPServerDraft>(emptyDraft);
  const [validationErrors, setValidationErrors] = useState<MCPFormErrors>({});

  const filteredServers = useMemo(() => {
    return servers.filter((server) =>
      matchesSettingsSearch(
        searchQuery,
        server.name,
        server.description,
        server.website,
        server.category,
        server.transport?.type,
        getMCPServerHost(server),
        ...(server.tools ?? []).flatMap(toolSearchFields),
      )
    );
  }, [servers, searchQuery]);

  const resetDraft = () => {
    setAdding(false);
    setValidationErrors({});
    setEditingServerId(null);
    setDraft(emptyDraft());
  };

  const beginEditServer = (server: MCPServer) => {
    setValidationErrors({});
    setEditingServerId(server.id);
    setDraft({
      name: server.name,
      transportType: server.transport?.type === 'streamable_http' ? 'streamable_http' : 'stdio',
      command: server.transport?.type === 'stdio' ? server.transport.command : '',
      args:
        server.transport?.type === 'stdio' && server.transport.args
          ? formatMCPArgsForEdit(server.transport.args)
          : '',
      env:
        server.transport?.type === 'stdio' && server.transport.env
          ? formatMCPEnvForEdit(server.transport.env)
          : '',
      url: server.transport?.type === 'streamable_http' ? server.transport.url : '',
      headers:
        server.transport?.type === 'streamable_http'
          ? formatMCPEnvForEdit(server.transport.headers ?? {})
          : '',
      protocolMode: server.protocol?.mode ?? 'auto',
      oauth: server.authorization?.type === 'oauth',
      scopes:
        server.authorization?.type === 'oauth'
          ? (server.authorization.scopes ?? []).join(' ')
          : '',
      oauthClientId:
        server.authorization?.type === 'oauth' ? server.authorization.clientId ?? '' : '',
      oauthClientMetadataUrl:
        server.authorization?.type === 'oauth'
          ? server.authorization.clientMetadataUrl ?? ''
          : '',
      oauthClientSecret: '',
      oauthClientSecretConfigured:
        server.authorization?.type === 'oauth' && Boolean(server.authorization.clientSecretRef),
      enabled: server.config?.enabled === true,
    });
  };

  const saveDraft = async () => {
    const name = draft.name.trim();
    const command = draft.command.trim();
    const url = draft.url.trim();
    const oauthClientId = draft.oauthClientId.trim();
    const oauthClientMetadataUrl = draft.oauthClientMetadataUrl.trim();
    const useOAuth = draft.transportType === 'streamable_http' && draft.oauth;
    const nextErrors: MCPFormErrors = {};
    if (!name) nextErrors.name = t('tools.mcp.nameRequired', 'Server name is required.');
    if (draft.transportType === 'stdio' ? !command : !url) {
      nextErrors.endpoint = draft.transportType === 'stdio'
        ? t('tools.mcp.commandRequired', 'Command is required for a local server.')
        : t('tools.mcp.urlRequired', 'URL is required for a remote server.');
    }
    if (nextErrors.name || nextErrors.endpoint) {
      setValidationErrors(nextErrors);
      return;
    }
    if (useOAuth && oauthClientId && oauthClientMetadataUrl) {
      setValidationErrors({ form: t(
          'tools.mcp.oauth.clientIdentityConflict',
          'Use either an OAuth client ID or a client metadata URL, not both.'
        ) });
      return;
    }
    if (useOAuth && draft.oauthClientSecret && !oauthClientId) {
      setValidationErrors({ form: t(
          'tools.mcp.oauth.clientSecretNeedsId',
          'An OAuth client secret requires a pre-registered client ID.'
        ) });
      return;
    }
    setValidationErrors({});

    const existing = editingServerId
      ? servers.find((server) => server.id === editingServerId)
      : null;
    const id = existing?.id ?? normalizeMCPIdentifier(name);
    if (!existing && servers.some((server) => normalizeMCPIdentifier(server.id) === id)) {
      notify.error(
        t(
          'tools.mcp.identifierCollision',
          'Another MCP server already uses this normalized identifier. Choose a different name.'
        )
      );
      return;
    }
    const previousEnv =
      existing?.transport?.type === 'stdio' ? existing.transport.env ?? {} : {};
    const previousHeaders =
      existing?.transport?.type === 'streamable_http' ? existing.transport.headers ?? {} : {};
    const existingOAuthSecretRef =
      existing?.authorization?.type === 'oauth'
        ? existing.authorization.clientSecretRef
        : undefined;
    let oauthClientSecretRef =
      useOAuth &&
      oauthClientId &&
      existing?.authorization?.type === 'oauth' &&
      existing.authorization.clientId === oauthClientId
        ? existingOAuthSecretRef
        : undefined;
    if (useOAuth && oauthClientId && draft.oauthClientSecret) {
      try {
        oauthClientSecretRef = await onStoreOAuthClientSecret(id, draft.oauthClientSecret);
      } catch (error) {
        notify.error(t('tools.mcp.oauth.clientSecretSaveFailed', 'Failed to store OAuth secret.'), {
          description: error instanceof Error ? error.message : String(error),
        });
        return;
      }
    }
    const server: MCPServer = {
      ...(existing ?? {
        id,
        category: 'development',
        description:
          draft.transportType === 'stdio'
            ? 'Custom MCP stdio server'
            : 'Custom MCP Streamable HTTP server',
        icon: 'server',
        status: 'offline',
      }),
      id,
      name,
      transport:
        draft.transportType === 'stdio'
          ? {
              type: 'stdio',
              command,
              args: parseMCPArgs(draft.args),
              env: parseMCPEnv(draft.env, previousEnv),
            }
          : {
              ...(existing?.transport?.type === 'streamable_http' ? existing.transport : {}),
              type: 'streamable_http',
              url,
              headers: parseMCPEnv(draft.headers, previousHeaders),
            },
      protocol:
        draft.transportType === 'streamable_http'
          ? { ...(existing?.protocol ?? {}), mode: draft.protocolMode }
          : undefined,
      authorization:
        useOAuth
          ? {
              type: 'oauth',
              scopes: Array.from(
                new Set(
                  draft.scopes
                    .split(/[\s,]+/)
                    .map((scope) => scope.trim())
                    .filter(Boolean)
                  )
              ),
              ...(oauthClientId ? { clientId: oauthClientId } : {}),
              ...(oauthClientMetadataUrl ? { clientMetadataUrl: oauthClientMetadataUrl } : {}),
              ...(oauthClientSecretRef ? { clientSecretRef: oauthClientSecretRef } : {}),
            }
          : undefined,
      // Replacing a stored secret can leave its reference unchanged.
      ...(useOAuth && draft.oauthClientSecret ? { tools: [], discoveredAt: null } : {}),
      status: existing?.status === 'online' ? 'offline' : existing?.status ?? 'offline',
      lastError: null,
      lastErrorCode: null,
      config: {
        ...(existing?.config ?? {}),
        enabled: draft.enabled,
      },
    };

    try {
      await onUpsertServer(server);
      if (existingOAuthSecretRef && !oauthClientSecretRef) {
        await onDeleteOAuthClientSecret(id).catch(() => {
          notify.warning(
            t(
              'tools.mcp.oauth.clientSecretCleanupFailed',
              'The obsolete OAuth client secret could not be removed.'
            )
          );
        });
      }
      notify.success(
        editingServerId
          ? t('tools.mcp.serverUpdated', 'MCP server updated.')
          : t('tools.mcp.serverAdded', 'MCP server added.')
      );
      resetDraft();
    } catch (error) {
      notify.error(t('tools.mcp.saveFailed', 'Failed to save MCP server.'), {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const refreshServer = async (serverId: string) => {
    try {
      await onRefreshServerTools(serverId);
      notify.success(t('tools.mcp.toolsRefreshed', 'MCP tools refreshed.'));
    } catch (error) {
      notify.error(t('tools.mcp.refreshFailed', 'Failed to refresh MCP tools.'), {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const deleteServer = async (serverId: string) => {
    try {
      const server = servers.find((candidate) => candidate.id === serverId);
      if (server?.authorization?.type === 'oauth') {
        await onLogoutServer(serverId).catch(() => undefined);
      }
      await onRemoveServer(serverId);
      if (server?.authorization?.type === 'oauth' && server.authorization.clientSecretRef) {
        await onDeleteOAuthClientSecret(serverId).catch(() => {
          notify.warning(
            t(
              'tools.mcp.oauth.clientSecretCleanupFailed',
              'The obsolete OAuth client secret could not be removed.'
            )
          );
        });
      }
      if (editingServerId === serverId) resetDraft();
      notify.success(t('tools.mcp.serverDeleted', 'MCP server deleted.'));
    } catch (error) {
      notify.error(t('tools.mcp.deleteFailed', 'Failed to delete MCP server.'), {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const toggleServer = async (serverId: string) => {
    try {
      await onToggleServer(serverId);
    } catch (error) {
      notify.error(t('tools.mcp.toggleFailed', 'Failed to update MCP server.'), {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const authorizeServer = async (serverId: string) => {
    try {
      await onAuthorizeServer(serverId);
      notify.success(t('tools.mcp.oauth.authorized', 'MCP server authorized and connected.'));
    } catch (error) {
      notify.error(t('tools.mcp.oauth.failed', 'MCP authorization failed.'), {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const logoutServer = async (serverId: string) => {
    try {
      await onLogoutServer(serverId);
      notify.success(t('tools.mcp.oauth.loggedOut', 'MCP authorization removed.'));
    } catch (error) {
      notify.error(t('tools.mcp.oauth.logoutFailed', 'Failed to remove MCP authorization.'), {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  if (adding || editingServerId) {
    return (
      <MCPServerForm
        draft={draft}
        server={servers.find(server => server.id === editingServerId)}
        onCancel={resetDraft}
        onChange={(nextDraft) => {
          setDraft(nextDraft);
          setValidationErrors({});
        }}
        onSave={saveDraft}
        onDelete={deleteServer}
        onLogout={logoutServer}
        errors={validationErrors}
      />
    );
  }

  const addButton = (
    <Button size="sm" className="h-9" title={t('tools.mcp.addServer', 'Add MCP server')} onClick={() => setAdding(true)}>
      <Icon name="plus" size={14} />
      <span className={servers.length ? '[@container(max-width:29rem)]:sr-only' : undefined}>
        {t('tools.mcp.addServer', 'Add MCP server')}
      </span>
    </Button>
  );

  if (!servers.length) return (
    <SettingsEmptyState
      icon="server"
      title={t('tools.noCustomMcpServers', 'No MCP servers configured')}
      description={t('tools.mcp.emptyHint', 'Connect Macro to tools on this computer or a remote server.')}
      action={addButton}
    />
  );

  return (
    <div className="space-y-4 [container-type:inline-size]">
      <SettingsCollectionHeader searchPlaceholder={t('tools.searchMcpServers', 'Search servers or tools…')} action={addButton} />
      {filteredServers.length > 0 ? (
        <ul className="settings-group">
          {filteredServers.map(server => (
            <MCPServerRow key={server.id} server={server} searchQuery={searchQuery}
              onEdit={beginEditServer}
              onRefresh={refreshServer}
              onToggle={toggleServer}
              onAuthorize={authorizeServer}
            />
          ))}
        </ul>
      ) : <SettingsSearchEmpty message={t('tools.mcp.noMatches', 'No matching server or tool')} />}
    </div>
  );
};
