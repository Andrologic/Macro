import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useToolsStore } from '../../../stores/useToolsStore';
import { notify } from '../../ui/toastService';
import { Icon } from '../../ui/Icon';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '../../ui/Tabs';
import { Switch } from '../../ui/Switch';
import { useAppStore } from '../../../stores/useAppStore';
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

export const ToolsView: React.FC = () => {
  const { t } = useTranslation();
  const {
    internalTools,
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
  const mode = useAppStore((state) => state.mode);
  const nativeToolsSupported = useProviderStore((state) =>
    state.selectedSupportsNativeToolCalling()
  );
  const [toolRiskLevel, setToolRiskLevel] =
    useState<ToolRiskLevel>(DEFAULT_TOOL_RISK_LEVEL);

  const chatPolicy = useMemo(
    () => ({
      ...getToolModePolicy('Chat'),
      allowedToolIds: filterDeniedToolIdsForRiskLevel(
        getToolModePolicy('Chat').allowedToolIds,
        toolRiskLevel,
        'Chat'
      ),
    }),
    [toolRiskLevel]
  );
  const architectPolicy = useMemo(
    () => ({
      ...getToolModePolicy('Architect'),
      allowedToolIds: filterDeniedToolIdsForRiskLevel(
        getToolModePolicy('Architect').allowedToolIds,
        toolRiskLevel,
        'Architect'
      ),
    }),
    [toolRiskLevel]
  );
  const implementPolicy = useMemo(
    () => ({
      ...getToolModePolicy('Implement'),
      allowedToolIds: filterDeniedToolIdsForRiskLevel(
        getToolModePolicy('Implement').allowedToolIds,
        toolRiskLevel,
        'Implement'
      ),
    }),
    [toolRiskLevel]
  );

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

  const filteredTools = useMemo(
    () => Object.values(internalTools).filter(
      (tool) => tool.config?.visible !== false && matches(tool.name, tool.description, tool.category, t(`tools.labels.${tool.id}`, tool.name))
    ),
    [internalTools, matches, t]
  );
  const modeHint =
    mode === 'Chat'
      ? t(
          'tools.modeHintChat',
          'Chat mode: user-selected tools from the Chat toolbox are respected before execution.'
        )
      : t(
            'tools.modeHintAuto',
            'Architect/Operate: enabled tools may run automatically when the model needs them; usage is shown inline in chat.'
          );

  return (
    <div className="h-full flex flex-col animate-in fade-in slide-in-from-bottom-2 duration-300">
      {!nativeToolsSupported && (
        <div className="mb-4 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
          {t(
            'tools.nativeToolSupportWarning',
            'The currently selected provider or model does not support native tool calling. Tools remain configurable here, but they will not be injected until a compatible model is selected.'
          )}
        </div>
      )}

      <Tabs
        defaultValue="tools"
        value={activeToolsTab}
        onValueChange={(nextTab) => {
          setActiveToolsTab(nextTab);
          setQuery('');
        }}
        className="flex-1 flex flex-col overflow-hidden"
      >
        <TabsList className="mb-4 shrink-0 overflow-x-auto">
          <TabsTrigger value="tools" className="flex shrink-0 items-center gap-2 px-3 py-1.5 text-xs">
            <Icon name="tool" size={14} />
            {t('tools.tabs.builtInTools', 'Built-in Tools')}
          </TabsTrigger>
          <TabsTrigger value="mcp" className="flex shrink-0 items-center gap-2 px-3 py-1.5 text-xs">
            <Icon name="server" size={14} />
            {t('tools.tabs.mcpServers', 'MCP Servers')}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="tools" className="flex-1 overflow-y-auto pr-2 space-y-3">
          <SettingsCollectionHeader
            searchPlaceholder={t('tools.searchBuiltInTools', 'Search tools...')}
            className="pb-1"
          />
          <p className="text-xs text-muted-foreground">{modeHint}</p>
          {filteredTools.map((tool) => {
            const label = t(`tools.labels.${tool.id}`, tool.name);
            const modes = [
              chatPolicy.allowedToolIds.includes(tool.id) && t('header.chat', 'Chat'),
              architectPolicy.allowedToolIds.includes(tool.id) && t('header.architect', 'Architect'),
              implementPolicy.allowedToolIds.includes(tool.id) && t('header.implement', 'Operate'),
            ].filter(Boolean);

            return (
              <div key={tool.id} className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 border-b border-border/60 px-1 pb-3">
                <details className="group/tool min-w-0 flex-1">
                  <summary className="flex min-h-6 cursor-pointer list-none items-center gap-2 text-sm font-medium text-foreground">
                    <Icon name="chevron-right" size={14} className="shrink-0 text-muted-foreground group-open/tool:rotate-90" />
                    <span className="min-w-0 break-words">{label}</span>
                    {modes.length > 0 && modes.length < 3 && (
                      <span className="ml-auto shrink-0 text-xs font-normal text-muted-foreground">{modes.join(' · ')}</span>
                    )}
                  </summary>
                  <div className="mt-1 space-y-1 pl-6 text-xs text-muted-foreground">
                    <p>{t(`chat.contextToolbox.toolDescriptions.${tool.id}`, tool.description)}</p>
                    {modes.length === 3 && <p>{modes.join(' · ')}</p>}
                    {(tool.id === 'write' || tool.id === 'edit') && (
                      <p className="text-amber-600 dark:text-amber-400">{t('tools.architectMacroOnly', 'Architect: @macro only')}</p>
                    )}
                  </div>
                </details>
                {legacyChatDisabledIds.includes(tool.id) && isToolEnabled(tool.id) && (
                  <button
                    type="button"
                    className="min-h-6 text-xs text-primary hover:underline"
                    onClick={() => void restoreChatToolDefault(tool.id).catch(() =>
                      notify.error(t('settings.configuration.saveFailed', 'Could not save configuration')))}
                  >
                    {t('tools.restoreChatDefault', 'Enable by default in Chat')}
                  </button>
                )}
                <Switch
                  checked={isToolEnabled(tool.id)}
                  onCheckedChange={() => void toggleTool(tool.id)}
                  aria-label={label}
                  id={tool.id}
                />

              </div>
            );
          })}

          {filteredTools.length === 0 && (
            query.trim()
              ? <SettingsSearchEmpty message={t('tools.noToolsFound', 'No tools found')} />
              : (
                <div className="rounded-xl border border-dashed border-border px-4 py-10 text-center text-sm text-muted-foreground">
                  {t('tools.noToolsFound', 'No tools found')}
                </div>
              )
          )}
        </TabsContent>

        <TabsContent value="mcp" className="flex-1 overflow-y-auto pr-2 space-y-3">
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

    </div>
  );
};
