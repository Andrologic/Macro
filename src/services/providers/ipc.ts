import type {
  ConversationsDto,
  MessagesDto,
  ProvidersDto,
  ModelsDto,
  ToolSettingsDto,
  MCPServerSettingsDto,
  ChatCompletionRequestDto,
  ChatCompletionResponseDto,
} from '../contracts/dtos';
import type { ServiceProvider } from '../contracts/serviceProvider';
import type {
  AIModel,
  AIProvider,
  ChatMessage,
  Conversation,
  ReasoningEffort,
} from '../../types';
import * as tauriIpc from '../tauriIpc';
import { BUILT_IN_TOOLS } from '../tools/builtInTools';
import { normalizeArchitectToolId } from '../architectToolNames';
import { sendChatCompletion } from './chatCompletions';
import { parseToolTracesJson } from '../toolTraceState';
import { mapDbMessageToChatMessage, parseDbContextRefs } from '../chatDbMappers';
import {
  normalizeMCPServerSettingsInput,
  PersistedMCPServer,
  toPersistedMCPServers,
  toRuntimeMCPServers,
} from './clientSettingsStorage';
import { secureMCPServerSecrets } from '../mcp/secureSecrets';
import { getEffectiveConfigDocument, patchUserConfigTopLevel } from '../configDocuments';

const LEGACY_TOOL_ID_MAP: Record<string, string> = {
  'file-read': 'read_file',
};

const normalizeToolSettings = (settings: Record<string, boolean>): Record<string, boolean> => {
  return Object.fromEntries(
    Object.entries(settings)
      .filter(([, value]) => typeof value === 'boolean')
      .map(([id, enabled]) => [normalizeArchitectToolId(LEGACY_TOOL_ID_MAP[id] || id), enabled])
  );
};

type ToolsConfigDocument = {
  builtIn?: Record<string, boolean>;
  mcpServers?: Record<string, PersistedMCPServer>;
};

const toConversationDto = (conversation: tauriIpc.DbConversation): Conversation => ({
  id: conversation.id,
  title: conversation.title,
  description: conversation.description ?? undefined,
  scope_mode: conversation.scope_mode,
  task_id: conversation.task_id,
  group_id: conversation.group_id,
  project_id: conversation.project_id,
  last_message: conversation.last_message ?? '',
  message_count: conversation.message_count,
  updated_at: conversation.updated_at,
  is_unread: false,
});

const toMessageDto = (message: tauriIpc.DbMessage): ChatMessage => message.portable_history
  ? mapDbMessageToChatMessage(message, new Map())
  : ({
  id: message.id,
  task_id: '',
  conversation_id: message.conversation_id,
  role: message.role === 'user' ? 'user' : 'assistant',
  content: message.content,
  timestamp: message.created_at,
  tool_traces: parseToolTracesJson(message.tool_traces_json),
  hidden_context: message.hidden_context ?? undefined,
  provider_input_items: tauriIpc.parseProviderInputItemsJson(message.provider_input_items_json),
  provider_turn_state: tauriIpc.parseProviderTurnStateJson(message.provider_turn_state_json),
  context_refs: parseDbContextRefs(message.context_refs_json),
});

const toProviderDto = (provider: tauriIpc.DbProviderConfig): AIProvider => ({
  id: provider.id,
  name: provider.name,
  status: provider.is_enabled ? 'online' : 'offline',
  baseUrl: provider.base_url,
  isLocal: provider.is_local,
  isEnabled: provider.is_enabled,
});

const toModelDto = (model: tauriIpc.DbAiModel): AIModel => ({
  id: model.model_id,
  name: model.name,
  provider_id: model.provider_id,
  description: model.description ?? undefined,
  reasoningEfforts: (model.reasoning_efforts as ReasoningEffort[] | null) ?? undefined,
  defaultReasoningEffort:
    (model.default_reasoning_effort as ReasoningEffort | null) ?? undefined,
  owned_by: model.owned_by ?? undefined,
  pricing: {
    prompt: model.pricing_prompt ?? undefined,
    completion: model.pricing_completion ?? undefined,
    request: model.pricing_request ?? undefined,
  },
  isEnabled: model.is_enabled,
  isManual: model.is_manual,
  contextWindowTokens: model.context_window_tokens ?? undefined,
  inputLimitTokens: model.input_limit_tokens ?? undefined,
  outputLimitTokens: model.output_limit_tokens ?? undefined,
  contextWindowSource:
    (model.context_window_source as AIModel['contextWindowSource'] | null) ??
    (model.context_window_tokens
      ? model.is_manual
        ? 'user_override'
        : 'model_metadata'
      : undefined),
  contextLimitsUpdatedAt: model.context_limits_updated_at ?? undefined,
  first_seen_at: model.first_seen_at,
  last_seen_at: model.last_seen_at,
  db_id: model.id,
});

export const listConversations = async (): Promise<ConversationsDto> => {
  const conversations = await tauriIpc.listConversations();
  return { conversations: conversations.map(toConversationDto) };
};

export const listMessages = async (conversationId?: string): Promise<MessagesDto> => {
  const messages = conversationId
    ? await tauriIpc.listMessages(conversationId)
    : (
      await Promise.all(
        (await tauriIpc.listConversations()).map(async (conversation) => tauriIpc.listMessages(conversation.id))
      )
    ).flat();

  const sortedMessages = messages.sort((a, b) => {
    const byCreatedAt =
      new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
    return byCreatedAt || a.id.localeCompare(b.id);
  });
  return { messages: sortedMessages.map(toMessageDto) };
};

export const listProviders = async (): Promise<ProvidersDto> => {
  const providers = await tauriIpc.listProviderConfigs();
  return { providers: providers.map(toProviderDto) };
};

export const listModels = async (providerId?: string): Promise<ModelsDto> => {
  const providers = await tauriIpc.listProviderConfigs();
  const resolvedProviderId = providerId || providers.find((provider) => provider.is_enabled)?.id || providers[0]?.id;
  if (!resolvedProviderId) {
    return { models: [] };
  }
  const models = await tauriIpc.listProviderModels(resolvedProviderId);
  return { models: models.map(toModelDto) };
};

export const sendChat = async (
  request: ChatCompletionRequestDto
): Promise<ChatCompletionResponseDto> => sendChatCompletion(request);

export const getToolSettings = async (): Promise<ToolSettingsDto> => {
  const config = await getEffectiveConfigDocument<ToolsConfigDocument>('tools');
  const enabledMap = normalizeToolSettings(config.builtIn ?? {});
  const tools = Object.fromEntries(
    BUILT_IN_TOOLS.map((tool) => {
      const enabled = enabledMap[tool.id] ?? tool.config?.enabled !== false;
      return [
        tool.id,
        {
          ...tool,
          status: enabled ? 'enabled' : 'disabled',
          config: {
            ...tool.config,
            enabled,
          },
        },
      ];
    })
  );

  return { tools: tools as unknown as Record<string, boolean> };
};

export const updateToolSettings = async (settings: ToolSettingsDto): Promise<void> => {
  await patchUserConfigTopLevel(
    'tools',
    'builtIn',
    normalizeToolSettings(settings.tools || {}),
  );
};

export const getMCPServerSettings = async (): Promise<MCPServerSettingsDto> => {
  const config = await getEffectiveConfigDocument<ToolsConfigDocument>('tools');
  return { servers: toRuntimeMCPServers(config.mcpServers) };
};

export const updateMCPServerSettings = async (settings: MCPServerSettingsDto): Promise<void> => {
  const securedServers = await secureMCPServerSecrets(
    normalizeMCPServerSettingsInput(settings),
    tauriIpc.mcpStoreEnvSecret
  );
  await patchUserConfigTopLevel('tools', 'mcpServers', toPersistedMCPServers(securedServers));
};

export const mcpRuntimeGetSnapshot: ServiceProvider['mcpRuntimeGetSnapshot'] = async () =>
  tauriIpc.mcpRuntimeGetSnapshot();

export const mcpRuntimeConnect: ServiceProvider['mcpRuntimeConnect'] = async (selector) =>
  tauriIpc.mcpRuntimeConnect(selector);

export const mcpStoreOAuthClientSecret: ServiceProvider['mcpStoreOAuthClientSecret'] = async (
  data
) => tauriIpc.mcpStoreOAuthClientSecret(data);

export const mcpDeleteOAuthClientSecret: ServiceProvider['mcpDeleteOAuthClientSecret'] = async (
  serverId
) => tauriIpc.mcpDeleteOAuthClientSecret(serverId);

export const mcpOAuthAuthorize: ServiceProvider['mcpOAuthAuthorize'] = async (selector) =>
  tauriIpc.mcpOAuthAuthorize(selector);

export const mcpOAuthLogout: ServiceProvider['mcpOAuthLogout'] = async (selector) =>
  tauriIpc.mcpOAuthLogout(selector);

export const mcpRuntimeDisconnect: ServiceProvider['mcpRuntimeDisconnect'] = async (key) => {
  await tauriIpc.mcpRuntimeDisconnect(key);
};

export const mcpRuntimeRefreshCatalog: ServiceProvider['mcpRuntimeRefreshCatalog'] = async (key) =>
  tauriIpc.mcpRuntimeRefreshCatalog(key);

export const mcpRuntimeCallTool: ServiceProvider['mcpRuntimeCallTool'] = async (data) =>
  tauriIpc.mcpRuntimeCallTool(data);

export const mcpRuntimeCancelOperation: ServiceProvider['mcpRuntimeCancelOperation'] = async (
  operationId,
) => tauriIpc.mcpRuntimeCancelOperation(operationId);

export const listSkills: ServiceProvider['listSkills'] = async (data) =>
  tauriIpc.skillsList({ projectRoots: data?.projectRoots ?? [] });

export const getSkill: ServiceProvider['getSkill'] = async (data) =>
  tauriIpc.skillsGet(data);

export const installSkillFromLocalPath: ServiceProvider['installSkillFromLocalPath'] = async (data) =>
  tauriIpc.skillsInstallFromLocalPath(data);

export const createSkillTemplate: ServiceProvider['createSkillTemplate'] = async (data) =>
  tauriIpc.skillsCreateTemplate(data);

export const openSkillLocation: ServiceProvider['openSkillLocation'] = async (data) =>
  tauriIpc.skillsOpenLocation(data);

export const readSkillResource: ServiceProvider['readSkillResource'] = async (data) =>
  tauriIpc.skillsReadResource(data);

export const runSkillScript: ServiceProvider['runSkillScript'] = async (data) =>
  tauriIpc.skillsRunScript(data);

export const provider: ServiceProvider = {
  listConversations,
  listMessages,
  listProviders,
  listModels,
  sendChat,
  getToolSettings,
  updateToolSettings,
  getMCPServerSettings,
  updateMCPServerSettings,
  mcpRuntimeGetSnapshot,
  mcpRuntimeConnect,
  mcpStoreOAuthClientSecret,
  mcpDeleteOAuthClientSecret,
  mcpOAuthAuthorize,
  mcpOAuthLogout,
  mcpRuntimeDisconnect,
  mcpRuntimeRefreshCatalog,
  mcpRuntimeCallTool,
  mcpRuntimeCancelOperation,
  listSkills,
  getSkill,
  installSkillFromLocalPath,
  createSkillTemplate,
  openSkillLocation,
  readSkillResource,
  runSkillScript,
};
