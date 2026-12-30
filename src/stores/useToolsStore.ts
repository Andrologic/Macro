import { type LifecycleContext } from '../services/lifecycleScope';
import { assertUniqueMCPToolIds, sameMCPConnection } from '../services/mcp/normalization';
import { create } from 'zustand';
import { services } from '../services';
import type { Tool, MCPServer, MCPTool } from '../types';
import type { MCPRuntimeSnapshotDto, MCPRuntimeServerSnapshot } from '../services/contracts/serviceProvider';
import { toServiceError } from '../services/contracts/errors';
import { normalizeArchitectToolId } from '../services/architectToolNames';
import { getToolModePolicy } from '../services/toolModePolicy';
import { getEffectiveConfigDocument, patchUserConfigTopLevel } from '../services/configDocuments';
import { isConfigurationClientAvailable } from '../services/configurationClient';
import { callScopedMcpTool } from '../services/scopedMcpRuntime';
import { loadPreference, PREF_KEYS, savePreference } from '../services/preferences';
import { createSerialQueue } from '../services/serialQueue';
import {
  isMCPServerEnabled,
  isMCPToolId,
  normalizeMCPServer,
  normalizeMCPServerTools,
  toMCPServerSettingsMap,
} from '../services/mcp';

let chatModeToolIds: Set<string> | null = null;
const getChatModeToolIds = (): Set<string> => {
  chatModeToolIds ??= new Set(getToolModePolicy('Chat').allowedToolIds);
  return chatModeToolIds;
};
const CHAT_TERMINAL_TOOL_IDS = [
  'terminal_create_session',
  'terminal_run',
  'terminal_read',
  'terminal_kill',
] as const;
const CHAT_TOGGLE_GROUPS: Record<string, readonly string[]> = {
  terminal: CHAT_TERMINAL_TOOL_IDS,
};

const MCP_SERVER_DEGRADING_ERROR_CODES = new Set([
  'MCP_RUNTIME_NOT_CONNECTED',
  'MCP_RUNTIME_STALE_GENERATION',
  'MCP_RUNTIME_CONFIG_CHANGED',
  'MCP_RUNTIME_CONNECT_FAILED',
  'MCP_RUNTIME_CALL_TOOL_FAILED',
  'MCP_RUNTIME_CLOSE_TIMEOUT',
]);

const getConfigBoolean = (tool: Tool, key: string): boolean | undefined => {
  const value = tool.config?.[key];
  return typeof value === 'boolean' ? value : undefined;
};

const getConfigString = (tool: Tool, key: string): string | undefined => {
  const value = tool.config?.[key];
  return typeof value === 'string' ? value : undefined;
};

const isToolEnabledState = (tool: Tool): boolean => {
  const enabledFromConfig = getConfigBoolean(tool, 'enabled');
  return enabledFromConfig ?? tool.status === 'enabled';
};

const isChatEligibleTool = (tool: Tool): boolean =>
  getChatModeToolIds().has(tool.id) && getConfigBoolean(tool, 'chatMode') !== false;
const isVisibleChatTool = (tool: Tool): boolean =>
  isChatEligibleTool(tool) &&
  getConfigBoolean(tool, 'visible') !== false &&
  getConfigBoolean(tool, 'chatToolboxVisible') !== false;
const isLockedTool = (tool: Tool): boolean => getConfigBoolean(tool, 'locked') === true;
const getChatToggleGroupIds = (tool: Tool): readonly string[] => {
  const group = getConfigString(tool, 'chatToggleGroup');
  return group ? CHAT_TOGGLE_GROUPS[group] ?? [tool.id] : [tool.id];
};

interface ToolsModeConfigDocument extends Record<string, unknown> {
  modes?: Record<string, Record<string, boolean>>;
}

let chatModeSettingsCache: Record<string, boolean> = {};

const normalizeChatModeSettings = (value: unknown): Record<string, boolean> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    (Object.entries(value)
      .filter(([, enabled]) => typeof enabled === 'boolean') as Array<[string, boolean]>).map(
      ([id, enabled]) => [normalizeArchitectToolId(id), enabled],
    ),
  );
};

const loadChatModeToolSettings = async (): Promise<Record<string, boolean>> => {
  if (!isConfigurationClientAvailable()) return chatModeSettingsCache;
  const config = await getEffectiveConfigDocument<ToolsModeConfigDocument>('tools');
  chatModeSettingsCache = normalizeChatModeSettings(config.modes?.Chat);
  return chatModeSettingsCache;
};

type ConversationToolSettings = Record<string, string[]>;
const enqueueConversationSettings = createSerialQueue();
const persistConversationSettings = (settings: ConversationToolSettings) => {
  return enqueueConversationSettings(() => savePreference(PREF_KEYS.CHAT_DISABLED_TOOLS_BY_CONVERSATION, settings))
    .catch(error => useToolsStore.setState({ lastError: toServiceError(error).message }));
};

let settingsMutationVersion = 0;
const mcpRefreshTokens = new Map<string, symbol>();
const enqueueToolSettingsMutation = createSerialQueue();
let pendingToolSettingsMutations = 0;

const runtimeStatusToServerStatus = (
  snapshot: MCPRuntimeServerSnapshot,
): MCPServer['status'] => {
  if (snapshot.status === 'ready') return 'online';
  if (snapshot.status === 'failed' || snapshot.status === 'reconnecting') return 'degraded';
  return 'offline';
};

const mergeMCPRuntimeSnapshot = (
  servers: MCPServer[],
  runtimeSnapshot: MCPRuntimeSnapshotDto | null,
  polledServers?: ReadonlySet<MCPServer>,
): MCPServer[] => {
  if (!runtimeSnapshot?.servers.length) return servers;
  const latestByServerId = new Map<string, MCPRuntimeServerSnapshot>();
  for (const snapshot of runtimeSnapshot.servers) {
    const current = latestByServerId.get(snapshot.key.serverId);
    if (!current || snapshot.updatedAt > current.updatedAt) {
      latestByServerId.set(snapshot.key.serverId, snapshot);
    }
  }
  return servers.map((server) => {
    const snapshot = latestByServerId.get(server.id);
    if (!snapshot) return server;
    // A background poll must not replace a server being checked or undo a newer result.
    if (polledServers && (!polledServers.has(server) || mcpRefreshTokens.has(server.id))) return server;
    const snapshotHasError = Boolean(snapshot.lastErrorCode || snapshot.lastError);
    const recoveredRuntimeError = snapshot.status === 'ready'
      && (server.status === 'degraded'
        || server.lastErrorCode?.startsWith('MCP_RUNTIME_') === true);
    return {
      ...server,
      status: runtimeStatusToServerStatus(snapshot),
      lastErrorCode: snapshotHasError
        ? snapshot.lastErrorCode ?? null
        : recoveredRuntimeError
          ? null
          : server.lastErrorCode ?? null,
      lastError: snapshotHasError
        ? snapshot.lastError ?? null
        : recoveredRuntimeError
          ? null
          : server.lastError ?? null,
    };
  });
};

interface ToolsStore {
  // Internal Tools
  internalTools: Record<string, Tool>;
  chatToolStates: Record<string, boolean>;
  legacyChatDisabledIds: string[];
  restoreChatToolDefault: (toolId: string) => Promise<void>;
  disabledToolsByConversation: ConversationToolSettings | null;

  // MCP Servers
  mcpServers: MCPServer[];

  // Settings state
  isLoading: boolean;
  lastError: string | null;
  saving: boolean;

  // Actions
  loadSettings: (lifecycle?: LifecycleContext) => Promise<void>;
  refreshMCPRuntimeSnapshot: () => Promise<void>;
  toggleTool: (toolId: string) => Promise<void>;
  toggleMCPServer: (serverId: string) => Promise<void>;
  upsertMCPServer: (server: MCPServer) => Promise<void>;
  removeMCPServer: (serverId: string) => Promise<void>;
  refreshMCPServerTools: (serverId: string) => Promise<void>;
  authorizeMCPServer: (serverId: string) => Promise<void>;
  logoutMCPServer: (serverId: string) => Promise<void>;
  storeMCPOAuthClientSecret: (serverId: string, value: string) => Promise<string>;
  deleteMCPOAuthClientSecret: (serverId: string) => Promise<void>;
  saveAll: (tools?: Record<string, boolean>, servers?: Record<string, boolean>) => Promise<void>;
  resetToDefaults: () => Promise<void>;
  toggleChatTool: (toolId: string, conversationId: string) => Promise<void>;
  clearChatToolSettings: (conversationIds: string[]) => void;
  isChatToolEnabled: (toolId: string, conversationId?: string | null) => boolean;
  getChatModeTools: () => Tool[];
  getEnabledChatTools: (conversationId: string) => Tool[];
  getEnabledChatToolIds: (conversationId: string) => string[];
  getEnabledMCPTools: () => MCPTool[];
  getEnabledMCPToolIds: () => string[];
  getMCPToolById: (toolId: string) => { server: MCPServer; tool: MCPTool } | null;
  callMCPTool: (toolId: string, args: Record<string, unknown>) => Promise<string>;
  isToolEnabled: (toolId: string) => boolean;
}

export const useToolsStore = create<ToolsStore>((set, get) => ({
  internalTools: {},
  chatToolStates: {},
  legacyChatDisabledIds: [],
  disabledToolsByConversation: null,
  mcpServers: [],
  isLoading: false,
  lastError: null,
  saving: false,

  loadSettings: async (lifecycle) => {
    lifecycle?.assertActive();
    const hydrationVersion = settingsMutationVersion;
    set({ isLoading: true, lastError: null });
    try {
      const [toolsDto, mcpServersDto, runtimeSnapshot] = await Promise.all([
        services.getToolSettings(),
        services.getMCPServerSettings(),
        services.mcpRuntimeGetSnapshot().catch(() => null),
      ]);
      lifecycle?.assertActive();

      const loadedTools = toolsDto.tools as unknown as Record<string, Tool>;
      const persistedChatStates = await loadChatModeToolSettings();
      const disabledTools = get().disabledToolsByConversation ??
        await loadPreference<ConversationToolSettings>(PREF_KEYS.CHAT_DISABLED_TOOLS_BY_CONVERSATION);
      lifecycle?.assertActive();
      const chatToolStates: Record<string, boolean> = {};
      Object.values(loadedTools).forEach((tool) => {
        if (!isChatEligibleTool(tool)) return;
        if (isLockedTool(tool)) {
          chatToolStates[tool.id] = true;
          return;
        }
        // Global enablement is checked live, including after a Settings toggle.
        chatToolStates[tool.id] = persistedChatStates[tool.id] ?? true;
      });
      Object.values(CHAT_TOGGLE_GROUPS).forEach((groupIds) => {
        const representativeId = groupIds[0];
        if (!representativeId || !(representativeId in chatToolStates)) return;
        const groupEnabled =
          persistedChatStates[representativeId] ??
          groupIds.every((toolId) => {
            const tool = loadedTools[toolId];
            return tool ? isToolEnabledState(tool) : false;
          });
        groupIds.forEach((toolId) => {
          if (toolId in chatToolStates) {
            chatToolStates[toolId] = groupEnabled;
          }
        });
      });
      const currentState = get();
      const shouldPreserveLocalState = hydrationVersion !== settingsMutationVersion;
      const nextChatToolStates = shouldPreserveLocalState
        ? currentState.chatToolStates
        : chatToolStates;
      const nextInternalTools = shouldPreserveLocalState
        ? Object.fromEntries(
            Object.entries(loadedTools).map(([toolId, loadedTool]) => {
              const currentTool = currentState.internalTools[toolId];
              if (!currentTool) return [toolId, loadedTool];
              const enabled = isToolEnabledState(currentTool);
              return [
                toolId,
                {
                  ...loadedTool,
                  status: enabled ? 'enabled' : 'disabled',
                  config: { ...loadedTool.config, enabled },
                },
              ];
            })
          ) as Record<string, Tool>
        : loadedTools;
      const loadedMcpServers = Object.values(mcpServersDto.servers)
        .filter((server): server is MCPServer => Boolean(server && typeof server === 'object' && 'id' in server))
        .map(normalizeMCPServer);
      const baseMcpServers =
        shouldPreserveLocalState && currentState.mcpServers.length > 0
          ? currentState.mcpServers
          : loadedMcpServers;
      const nextMcpServers = mergeMCPRuntimeSnapshot(baseMcpServers, runtimeSnapshot);

      set({
        internalTools: nextInternalTools,
        chatToolStates: nextChatToolStates,
        legacyChatDisabledIds: shouldPreserveLocalState ? currentState.legacyChatDisabledIds :
          Object.values(loadedTools).filter(tool => isVisibleChatTool(tool) && !isLockedTool(tool)
            && persistedChatStates[tool.id] === false).map(tool => tool.id),
        disabledToolsByConversation: currentState.disabledToolsByConversation ?? disabledTools,
        mcpServers: nextMcpServers,
        isLoading: false,
      });
    } catch (error) {
      lifecycle?.assertActive();
      set({
        isLoading: false,
        lastError: toServiceError(error).message,
      });
    }
  },

  refreshMCPRuntimeSnapshot: async () => {
    try {
      const polledServers = new Set(get().mcpServers);
      const runtimeSnapshot = await services.mcpRuntimeGetSnapshot();
      set((state) => ({
        mcpServers: mergeMCPRuntimeSnapshot(state.mcpServers, runtimeSnapshot, polledServers),
      }));
    } catch {
      // Remote runtimes may not expose persistent MCP snapshots.
    }
  },

  toggleTool: async (toolId: string) => {
    settingsMutationVersion += 1;
    pendingToolSettingsMutations += 1;
    set({ saving: true, lastError: null });
    try {
      await enqueueToolSettingsMutation(async () => {
        const currentTools = get().internalTools;
        const tool = currentTools[toolId];
        if (!tool || tool.config?.locked === true) return;

        const nextEnabled = !isToolEnabledState(tool);
        const newSettings = Object.fromEntries(
          Object.entries(currentTools).map(([id, t]) => [
            id,
            id === toolId ? nextEnabled : isToolEnabledState(t),
          ])
        );

        await services.updateToolSettings({ tools: newSettings });
        set((state) => ({
          internalTools: {
            ...state.internalTools,
            [toolId]: {
              ...tool,
              status: nextEnabled ? 'enabled' : 'disabled',
              config: {
                ...tool.config,
                enabled: nextEnabled,
              },
            },
          },
        }));
      });
    } catch (error) {
      set({
        lastError: toServiceError(error).message,
      });
    } finally {
      pendingToolSettingsMutations -= 1;
      set({ saving: pendingToolSettingsMutations > 0 });
    }
  },

  toggleMCPServer: async (serverId: string) => {
    settingsMutationVersion += 1;
    set({ saving: true, lastError: null });
    try {
      const currentServers = get().mcpServers;
      const server = currentServers.find((s) => s.id === serverId);

      if (server) {
        const nextServers = currentServers.map((s) => {
          if (s.id !== serverId) return s;
          const enabled = !isMCPServerEnabled(s);
          const status = enabled
            ? s.transport
              ? s.status === 'unconfigured'
                ? 'offline'
                : s.status
              : 'unconfigured'
            : 'offline';
          return {
            ...s,
            status,
            config: { ...s.config, enabled },
          } satisfies MCPServer;
        });

        await services.updateMCPServerSettings({ servers: toMCPServerSettingsMap(nextServers) });
        set({ mcpServers: nextServers });
      }

      set({ saving: false });
    } catch (error) {
      const message = toServiceError(error).message;
      set({ saving: false, lastError: message });
      throw new Error(message);
    }
  },

  upsertMCPServer: async (server: MCPServer) => {
    settingsMutationVersion += 1;
    set({ saving: true, lastError: null });
    try {
      const normalized = normalizeMCPServer(server);
      const currentServers = get().mcpServers;
      const existing = currentServers.find((s) => s.id === normalized.id);
      if (existing && !sameMCPConnection(existing, normalized)) {
        normalized.tools = [];
        normalized.discoveredAt = null;
        normalized.status = normalized.transport ? 'offline' : 'unconfigured';
      }
      const nextServers = existing
        ? currentServers.map((s) => (s.id === normalized.id ? normalized : s))
        : [...currentServers, normalized];
      await services.updateMCPServerSettings({ servers: toMCPServerSettingsMap(nextServers) });
      set({ mcpServers: nextServers, saving: false });
    } catch (error) {
      const message = toServiceError(error).message;
      set({ saving: false, lastError: message });
      throw new Error(message);
    }
  },

  removeMCPServer: async (serverId: string) => {
    settingsMutationVersion += 1;
    set({ saving: true, lastError: null });
    try {
      const nextServers = get().mcpServers.filter((server) => server.id !== serverId);
      await services.updateMCPServerSettings({ servers: toMCPServerSettingsMap(nextServers) });
      set({ mcpServers: nextServers, saving: false });
    } catch (error) {
      const message = toServiceError(error).message;
      set({ saving: false, lastError: message });
      throw new Error(message);
    }
  },

  refreshMCPServerTools: async (serverId: string) => {
    const refreshVersion = settingsMutationVersion;
    const token = Symbol();
    mcpRefreshTokens.set(serverId, token);
    set({ saving: true, lastError: null });
    const currentServers = get().mcpServers;
    const server = currentServers.find((s) => s.id === serverId);
    if (!server) {
      mcpRefreshTokens.delete(serverId);
      set({ saving: mcpRefreshTokens.size > 0 });
      return;
    }
    const isCurrentRefresh = () => refreshVersion === settingsMutationVersion
      && mcpRefreshTokens.get(serverId) === token
      && get().mcpServers.some((candidate) => candidate.id === serverId
        && isMCPServerEnabled(candidate) === isMCPServerEnabled(server)
        && sameMCPConnection(candidate, server));

    try {
      const snapshot = await services.mcpRuntimeConnect({ serverId, projectIds: [] });
      if (!isCurrentRefresh()) return;
      const response = await services.mcpRuntimeRefreshCatalog(snapshot.key);
      if (!isCurrentRefresh()) return;
      assertUniqueMCPToolIds(response.tools);
      const discoveredAt = new Date().toISOString();
      const tools = normalizeMCPServerTools(server, response.tools).map((tool) => ({
        ...tool,
        discoveredAt,
      }));
      const nextServers = get().mcpServers.map((s) =>
        s.id === serverId
          ? {
              ...s,
              status: 'online' as const,
              tools,
              lastErrorCode: null,
              lastError: null,
              discoveredAt,
            }
          : s
      );
      set({ mcpServers: nextServers });
    } catch (error) {
      if (!isCurrentRefresh()) return;
      const normalizedError = toServiceError(error);
      const message = normalizedError.message;
      const nextServers = get().mcpServers.map((s) =>
        s.id === serverId
          ? {
              ...s,
              status: s.transport ? ('degraded' as const) : ('unconfigured' as const),
              lastErrorCode: normalizedError.code,
              lastError: message,
            }
          : s
      );
      set({ mcpServers: nextServers, lastError: message });
      throw error;
    } finally {
      if (mcpRefreshTokens.get(serverId) === token) {
        mcpRefreshTokens.delete(serverId);
        if (refreshVersion === settingsMutationVersion) set({ saving: mcpRefreshTokens.size > 0 });
      }
    }
  },

  authorizeMCPServer: async (serverId: string) => {
    set({ saving: true, lastError: null });
    try {
      await services.mcpOAuthAuthorize({ serverId, projectIds: [] });
      set({ saving: false });
      await get().refreshMCPServerTools(serverId);
    } catch (error) {
      const message = toServiceError(error).message;
      set({ saving: false, lastError: message });
      throw new Error(message);
    }
  },

  logoutMCPServer: async (serverId: string) => {
    set({ saving: true, lastError: null });
    try {
      await services.mcpOAuthLogout({ serverId, projectIds: [] });
      mcpRefreshTokens.delete(serverId);
      set((state) => ({
        mcpServers: state.mcpServers.map((server) =>
          server.id === serverId
            ? { ...server, status: 'offline' as const, lastErrorCode: null, lastError: null }
            : server
        ),
        saving: false,
      }));
    } catch (error) {
      const message = toServiceError(error).message;
      set({ saving: false, lastError: message });
      throw new Error(message);
    }
  },

  storeMCPOAuthClientSecret: async (serverId: string, value: string) => {
    try {
      return await services.mcpStoreOAuthClientSecret({ serverId, value });
    } catch (error) {
      const message = toServiceError(error).message;
      set({ lastError: message });
      throw new Error(message);
    }
  },

  deleteMCPOAuthClientSecret: async (serverId: string) => {
    try {
      await services.mcpDeleteOAuthClientSecret(serverId);
    } catch (error) {
      const message = toServiceError(error).message;
      set({ lastError: message });
      throw new Error(message);
    }
  },

  saveAll: async (tools?: Record<string, boolean>, servers?: Record<string, any>) => {
    settingsMutationVersion += 1;
    set({ saving: true, lastError: null });
    try {
      const state = get();
      const toolsToSave = tools || Object.fromEntries(
        Object.entries(state.internalTools).map(([id, t]) => [id, isToolEnabledState(t)])
      );

      const serversToSave = servers
        ? Object.fromEntries(
            state.mcpServers.map((server) => [
              server.id,
              {
                ...server,
                config: {
                  ...server.config,
                  enabled: servers[server.id] === true,
                },
              },
            ])
          )
        : toMCPServerSettingsMap(state.mcpServers);

      await Promise.all([
        services.updateToolSettings({ tools: toolsToSave }),
        services.updateMCPServerSettings({ servers: serversToSave }),
      ]);
      set({ saving: false });
    } catch (error) {
      set({
        saving: false,
        lastError: toServiceError(error).message,
      });
    }
  },

  resetToDefaults: async () => {
    settingsMutationVersion += 1;
    set({ isLoading: true, lastError: null });
    try {
      await Promise.all([
        services.updateToolSettings({ tools: {} }),
        services.updateMCPServerSettings({ servers: {} }),
      ]);
      set({
        internalTools: {},
        chatToolStates: {},
        legacyChatDisabledIds: [],
        mcpServers: [],
        isLoading: false,
      });
    } catch (error) {
      set({
        isLoading: false,
        lastError: toServiceError(error).message,
      });
    }
  },

  // Only an explicit Settings action may clear the old cross-conversation opt-out.
  restoreChatToolDefault: async toolId => {
    await enqueueToolSettingsMutation(async () => {
      const state = get();
      const tool = state.internalTools[toolId];
      if (!tool || !state.legacyChatDisabledIds.includes(toolId) || !isToolEnabledState(tool)) return;
      const ids = getChatToggleGroupIds(tool);
      await patchUserConfigTopLevel('tools', 'modes', (current: ToolsModeConfigDocument['modes']) => {
        const chat = { ...current?.Chat };
        for (const id of ids) delete chat[id];
        return { ...current, Chat: chat };
      });
      settingsMutationVersion += 1;
      await get().loadSettings();
      const error = get().lastError;
      if (error) throw new Error(error);
    });
  },

  toggleChatTool: async (toolId, conversationId) => {
    const state = get();
    const tool = state.internalTools[toolId];
    const settings = state.disabledToolsByConversation;
    if (!conversationId || !settings || !tool || !isVisibleChatTool(tool) || isLockedTool(tool) ||
        !state.isChatToolEnabled(toolId)) return;

    const disabled = new Set(Object.hasOwn(settings, conversationId) ? settings[conversationId] : []);
    const enable = disabled.has(toolId);
    for (const id of getChatToggleGroupIds(tool)) {
      if (enable) disabled.delete(id);
      else disabled.add(id);
    }
    const next = { ...settings, [conversationId]: [...disabled] };
    if (!disabled.size) delete next[conversationId];
    set({ disabledToolsByConversation: next });
    await persistConversationSettings(next);
  },

  clearChatToolSettings: conversationIds => {
    const current = get().disabledToolsByConversation;
    if (!current || !conversationIds.some(id => Object.hasOwn(current, id))) return;
    const next = { ...current };
    conversationIds.forEach(id => { delete next[id]; });
    set({ disabledToolsByConversation: next });
    void persistConversationSettings(next);
  },

  isChatToolEnabled: (toolId, conversationId) => {
    const state = get();
    const tool = state.internalTools[toolId];
    if (!tool || !isChatEligibleTool(tool)) return false;
    const globallyEnabled = isToolEnabledState(tool);
    if (!globallyEnabled) return false;
    if (isLockedTool(tool)) return true;
    if (state.chatToolStates[toolId] === false) return false;
    const settings = state.disabledToolsByConversation;
    return !conversationId || !settings || !Object.hasOwn(settings, conversationId) || !settings[conversationId].includes(toolId);
  },

  getChatModeTools: () => {
    const tools = Object.values(get().internalTools);
    return tools.filter((tool) => isVisibleChatTool(tool));
  },

  getEnabledChatTools: (conversationId: string) => {
    const state = get();
    return state.getChatModeTools().filter((tool) => state.isChatToolEnabled(tool.id, conversationId));
  },

  getEnabledChatToolIds: (conversationId: string) => {
    const state = get();
    return Object.values(state.internalTools)
      .filter((tool) => isChatEligibleTool(tool) && state.isChatToolEnabled(tool.id, conversationId))
      .map((tool) => tool.id);
  },

  getEnabledMCPTools: () => {
    const tools = get().mcpServers.flatMap((server) => {
      if (!isMCPServerEnabled(server) || server.status !== 'online') {
        return [];
      }
      return normalizeMCPServerTools(server).filter((tool) => tool.enabled !== false);
    });
    assertUniqueMCPToolIds(tools);
    return tools;
  },

  getEnabledMCPToolIds: () => {
    return get().getEnabledMCPTools().map((tool) => tool.id);
  },

  getMCPToolById: (toolId: string) => {
    if (!isMCPToolId(toolId)) return null;
    assertUniqueMCPToolIds(get().mcpServers.flatMap((server) => normalizeMCPServerTools(server)));
    for (const server of get().mcpServers) {
      const tool = normalizeMCPServerTools(server).find((candidate) => candidate.id === toolId);
      if (tool) {
        return { server, tool };
      }
    }
    return null;
  },

  callMCPTool: async (toolId: string, args: Record<string, unknown>) => {
    const resolved = get().getMCPToolById(toolId);
    if (!resolved) {
      return `MCP tool ${toolId} is not configured.`;
    }
    if (!isMCPServerEnabled(resolved.server)) {
      return `MCP server ${resolved.server.name} is disabled.`;
    }
    if (resolved.server.status !== 'online') {
      return `MCP server ${resolved.server.name} is ${resolved.server.status}. Refresh tools before calling ${resolved.tool.name}.`;
    }

    try {
      const result = await callScopedMcpTool(toolId, args, [resolved.server]);
      return typeof result === 'string' ? result : result.result;
    } catch (error) {
      const normalizedError = toServiceError(error);
      const message = normalizedError.message;
      if (!MCP_SERVER_DEGRADING_ERROR_CODES.has(normalizedError.code)) {
        const nextServers = get().mcpServers.map((server) =>
          server.id === resolved.server.id
            ? { ...server, lastErrorCode: normalizedError.code, lastError: message }
            : server
        );
        await services.updateMCPServerSettings({ servers: toMCPServerSettingsMap(nextServers) }).catch(
          () => undefined
        );
        set({ mcpServers: nextServers, lastError: message });
        const reported = new Error(
          `Error executing MCP tool ${resolved.tool.name} on ${resolved.server.name}: ${message}`
        ) as Error & { code: string };
        reported.code = normalizedError.code;
        throw reported;
      }
      const nextServers = get().mcpServers.map((server) =>
        server.id === resolved.server.id
          ? {
              ...server,
              status: 'degraded' as const,
              lastErrorCode: normalizedError.code,
              lastError: message,
            }
          : server
      );
      await services.updateMCPServerSettings({ servers: toMCPServerSettingsMap(nextServers) }).catch(
        () => undefined
      );
      set({ mcpServers: nextServers, lastError: message });
      const transportError = new Error(
        `Error executing MCP tool ${resolved.tool.name} on ${resolved.server.name}: ${message}`
      ) as Error & { code: string };
      transportError.code = normalizedError.code;
      throw transportError;
    }
  },

  isToolEnabled: (toolId: string) => {
    const tool = get().internalTools[toolId];
    if (!tool) return false;
    return isToolEnabledState(tool);
  },
}));
