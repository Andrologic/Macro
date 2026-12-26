import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { loadPreference, PREF_KEYS } from '../../../services/preferences';
import { DEFAULT_TOOL_RISK_LEVEL } from '../../../services/toolSecurityPolicy';
import { useProviderStore } from '../../../stores/useProviderStore';
import { useToolsStore } from '../../../stores/useToolsStore';
import type { ToolRiskLevel } from '../../../types';
import { Button } from '../../ui/Button';
import { SettingsNotice } from '../SettingsNotice';
import { MCPServersPanel } from '../mcp/MCPServersPanel';
import { useSettingsSearch } from '../search/SettingsSearch';

export function ToolsView() {
  const { t } = useTranslation();
  const { query } = useSettingsSearch();
  const {
    internalTools,
    isLoading,
    lastError,
    mcpServers,
    loadSettings,
    refreshMCPRuntimeSnapshot,
    toggleMCPServer,
    upsertMCPServer,
    removeMCPServer,
    refreshMCPServerTools,
    authorizeMCPServer,
    logoutMCPServer,
    storeMCPOAuthClientSecret,
    deleteMCPOAuthClientSecret,
  } = useToolsStore();
  const hasServers = mcpServers.length > 0;
  const nativeToolsSupported = useProviderStore(state => state.selectedSupportsNativeToolCalling());
  const [toolRiskLevel, setToolRiskLevel] = useState<ToolRiskLevel>(DEFAULT_TOOL_RISK_LEVEL);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    if (!hasServers) return;
    let disposed = false;
    const refresh = async () => {
      await refreshMCPRuntimeSnapshot();
      if (!disposed) timeout = window.setTimeout(refresh, 2_000);
    };
    // loadSettings already fetches the initial runtime snapshot.
    let timeout = window.setTimeout(refresh, 2_000);
    return () => {
      disposed = true;
      window.clearTimeout(timeout);
    };
  }, [hasServers, refreshMCPRuntimeSnapshot]);

  useEffect(() => {
    let cancelled = false;
    void loadPreference<ToolRiskLevel>(PREF_KEYS.TOOL_RISK_LEVEL).then(profile => {
      if (!cancelled) setToolRiskLevel(profile);
    });
    return () => { cancelled = true; };
  }, []);

  if (!hasServers && Object.keys(internalTools).length === 0) {
    if (isLoading) return <p role="status" className="text-sm text-muted-foreground">{t('common.loading', 'Loading...')}</p>;
    if (lastError) return (
      <SettingsNotice inline role="alert">
        <span className="flex-1">{lastError}</span>
        <Button size="sm" variant="secondary" onClick={() => void loadSettings()}>
          {t('common.retry', 'Retry')}
        </Button>
      </SettingsNotice>
    );
  }

  return (
    <div className="space-y-4">
      {hasServers && !nativeToolsSupported && (
        <SettingsNotice>{t('tools.nativeToolSupportWarning', 'Select a compatible model to use MCP tools.')}</SettingsNotice>
      )}
      {hasServers && toolRiskLevel === 'strict' && (
        <SettingsNotice>{t('tools.blockedStrict', 'Strict mode blocks MCP tool calls.')}</SettingsNotice>
      )}
      <MCPServersPanel
        servers={mcpServers}
        searchQuery={query}
        onToggleServer={toggleMCPServer}
        onUpsertServer={upsertMCPServer}
        onRemoveServer={removeMCPServer}
        onRefreshServerTools={refreshMCPServerTools}
        onAuthorizeServer={authorizeMCPServer}
        onLogoutServer={logoutMCPServer}
        onStoreOAuthClientSecret={storeMCPOAuthClientSecret}
        onDeleteOAuthClientSecret={deleteMCPOAuthClientSecret}
      />
    </div>
  );
}
