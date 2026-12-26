import { SettingsNotice } from '../SettingsNotice';
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useToolsStore } from '../../../stores/useToolsStore';
import { notify } from '../../ui/toastService';
import { Tabs, TabsContent } from '../../ui/Tabs';
import { Switch } from '../../ui/Switch';
import { useProviderStore } from '../../../stores/useProviderStore';
import { getToolModePolicy } from '../../../services/toolModePolicy';
import { loadPreference, PREF_KEYS } from '../../../services/preferences';
import type { ToolRiskLevel } from '../../../types';
import {
  DEFAULT_TOOL_RISK_LEVEL,
  filterDeniedToolIdsForRiskLevel,
} from '../../../services/toolSecurityPolicy';
import { MCPServersPanel } from '../mcp/MCPServersPanel';
import {
  SettingsCollectionHeader,
  SettingsSearchEmpty,
  useSettingsSearch,
} from '../search/SettingsSearch';
import { Server, Wrench } from 'lucide-react';
import { SettingsSectionHeader } from '../SettingsSectionHeader';
import { SettingsTabsList } from '../SettingsTabsList';
import { Button } from '../../ui/Button';

const chatTools = new Set(getToolModePolicy('Chat').allowedToolIds);
const architectTools = new Set(getToolModePolicy('Architect').allowedToolIds);
const supportedIds = [...new Set([...chatTools, ...architectTools])];
const strictTools = new Set(filterDeniedToolIdsForRiskLevel(supportedIds, 'strict'));

export const ToolsView: React.FC = () => {
  const { t } = useTranslation();
  const {
    internalTools,
    isLoading,
    lastError,
    legacyChatDisabledIds,
    restoreChatToolDefault,
    mcpServers,
    loadSettings,
    refreshMCPRuntimeSnapshot,
    toggleTool,
    toggleMCPServer,
    upsertMCPServer,
    removeMCPServer,
    refreshMCPServerTools,
    authorizeMCPServer,
    logoutMCPServer,
    storeMCPOAuthClientSecret,
    deleteMCPOAuthClientSecret,
    isToolEnabled,
  } = useToolsStore();
  const nativeToolsSupported = useProviderStore((state) =>
    state.selectedSupportsNativeToolCalling()
  );
  const [toolRiskLevel, setToolRiskLevel] =
    useState<ToolRiskLevel>(DEFAULT_TOOL_RISK_LEVEL);

  const { query, setQuery, matches } = useSettingsSearch();
  const [activeToolsTab, setActiveToolsTab] = useState('tools');

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    if (activeToolsTab !== 'mcp') return;
    let disposed = false;
    let timeout: number | undefined;
    const refresh = async () => {
      await refreshMCPRuntimeSnapshot();
      if (!disposed) timeout = window.setTimeout(refresh, 2_000);
    };
    void refresh();
    return () => {
      disposed = true;
      if (timeout !== undefined) window.clearTimeout(timeout);
    };
  }, [activeToolsTab, refreshMCPRuntimeSnapshot]);

  useEffect(() => {
    let cancelled = false;

    void loadPreference<ToolRiskLevel>(PREF_KEYS.TOOL_RISK_LEVEL).then((profile) => {
      if (!cancelled) {
        setToolRiskLevel(profile);
      }
    });

    return () => {
      cancelled = true;
    };
  }, []);

  // Group by mode support. A conversation may override the default permission level.
  const groups = [
    { id: 'shared', title: t('tools.sharedModes', 'Chat and Architect') },
    { id: 'chat', title: t('header.chat', 'Chat') },
    { id: 'architect', title: t('header.architect', 'Architect') },
  ];
  const hints: Record<string, string> = {
    web_fetch: t('tools.webHint', 'Reads a specific URL without a web search.'),
    request_secret: t('tools.secretHint', 'The model cannot see the value you enter.'),
    terminal_run: t('tools.commandHint', 'Each command requires your approval.'),
  };
  const visibleTools = Object.values(internalTools).filter(tool =>
    tool.config?.visible !== false && (chatTools.has(tool.id) || architectTools.has(tool.id))
  );
  const sections = groups.map(group => ({
    ...group,
    tools: visibleTools.filter(tool => {
      const mode = chatTools.has(tool.id) ? architectTools.has(tool.id) ? 'shared' : 'chat' : 'architect';
      return group.id === mode && matches(
        group.title, tool.id, tool.name, tool.description, tool.category, hints[tool.id],
        t(`tools.labels.${tool.id}`, tool.name),
        t(`chat.contextToolbox.toolDescriptions.${tool.id}`, ''),
      );
    }),
  })).filter(group => group.tools.length > 0);

  const strictMessage = t('tools.blockedStrict', 'Blocked in Strict mode');
  if (Object.keys(internalTools).length === 0 && !mcpServers.length) {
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
    <Tabs
      defaultValue="tools"
      value={activeToolsTab}
      onValueChange={(nextTab) => {
        if (nextTab === activeToolsTab) return;
        setActiveToolsTab(nextTab);
        setQuery('');
      }}
      className="animate-fade-in"
    >
      <SettingsTabsList
        label={t('settings.tools', 'Tools & MCP')}
        tabs={[
          { value: 'tools', icon: Wrench, label: t('tools.tabs.builtInTools', 'Built-in Tools') },
          { value: 'mcp', icon: Server, label: t('tools.tabs.mcpServers', 'MCP Servers') },
        ]}
      />
      {!nativeToolsSupported && (
        <SettingsNotice className="mt-4">
          {t('tools.nativeToolSupportWarning', 'Select a compatible model to use these tools.')}
        </SettingsNotice>
      )}
      <TabsContent value="tools" className="space-y-4">
        <SettingsCollectionHeader searchPlaceholder={t('tools.searchBuiltInTools', 'Search tools...')} />
        {sections.map(group => (
          <section key={group.id} className="space-y-2" aria-label={group.title}>
            <SettingsSectionHeader title={group.title} />
            <div className="settings-group">
              {group.tools.map(tool => {
                const label = t(`tools.labels.${tool.id}`, tool.name);
                const enabled = isToolEnabled(tool.id);
                const hint = toolRiskLevel === 'strict' && !strictTools.has(tool.id)
                  ? strictMessage : hints[tool.id];
                return (
                  <div key={tool.id} className="settings-row min-h-10 py-1.5">
                    <div className="min-w-0 flex-1 basis-40">
                      <label htmlFor={tool.id} className="block text-sm font-medium">{label}</label>
                      {hint && <p id={`${tool.id}-hint`} className="mt-0.5 text-xs text-muted-foreground">{hint}</p>}
                      {enabled && legacyChatDisabledIds.includes(tool.id) && (
                        <button
                          type="button"
                          className="mt-1 text-left text-xs font-medium text-foreground underline decoration-muted-foreground underline-offset-2"
                          onClick={() => void restoreChatToolDefault(tool.id).catch(() =>
                            notify.error(t('settings.configuration.saveFailed', 'Could not save configuration')))}
                        >
                          {t('tools.restoreChatDefault', 'Enable by default in Chat')}
                        </button>
                      )}
                    </div>
                    <Switch
                      id={tool.id}
                      aria-label={label}
                      aria-describedby={hint ? `${tool.id}-hint` : undefined}
                      checked={enabled}
                      disabled={tool.config?.locked === true}
                      className="ml-auto aria-[checked=false]:bg-foreground/30"
                      onCheckedChange={() => void toggleTool(tool.id)}
                    />
                  </div>
                );
              })}
            </div>
          </section>
        ))}
        {!sections.length && <SettingsSearchEmpty message={t('tools.noToolsFound', 'No tools found')} />}
      </TabsContent>
      <TabsContent value="mcp" className="space-y-4">
        {toolRiskLevel === 'strict' && mcpServers.length > 0 && <SettingsNotice>{strictMessage}</SettingsNotice>}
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
      </TabsContent>
    </Tabs>
  );
};
