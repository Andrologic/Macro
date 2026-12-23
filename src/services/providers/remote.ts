import type {
  ChatCompletionRequestDto,
  ChatCompletionResponseDto,
  ConversationsDto,
  MCPServerSettingsDto,
  MessagesDto,
  ModelsDto,
  ProvidersDto,
  SkillDetailDto,
  SkillListDto,
  SkillResourceReadDto,
  ToolSettingsDto,
} from '../contracts/dtos';
import type {
  SkillScriptRunResult,
} from '../../types';
import type { ServiceProvider } from '../contracts/serviceProvider';
import { BUILT_IN_TOOLS } from '../tools/builtInTools';
import { normalizeArchitectToolId } from '../architectToolNames';
import { getEffectiveConfigDocument, patchUserConfigTopLevel } from '../configDocuments';
import {
  buildMCPServerSettingsPayload,
  buildToolSettingsPayload,
  normalizeMCPServerSettingsInput,
  PersistedMCPServer,
  toPersistedMCPServers,
  toRuntimeMCPServers,
  writeStoredMCPServers,
  writeStoredToolEnablement,
} from './clientSettingsStorage';
import {
  ensureRemoteConfig,
  getWorkspaceBasePath,
  remoteRequest,
  remoteUnsupported,
  resolveRemoteConfig,
} from './remoteHttp';
import { REMOTE_UNSUPPORTED_IN_REMOTE_MODE } from '../serviceRuntime';

export { resolveRemoteConfig };

const LEGACY_TOOL_ID_MAP: Record<string, string> = {
  'file-read': 'read_file',
};

const normalizeToolEnablement = (settings: Record<string, boolean>): Record<string, boolean> =>
  Object.fromEntries(
    Object.entries(settings)
      .filter(([, value]) => typeof value === 'boolean')
      .map(([id, enabled]) => [normalizeArchitectToolId(LEGACY_TOOL_ID_MAP[id] || id), enabled]),
  );

type ToolsConfigDocument = {
  builtIn?: Record<string, boolean>;
  mcpServers?: Record<string, PersistedMCPServer>;
};

const buildRemoteToolSettingsPayload = (
  enabledSettings: Record<string, boolean>,
): ToolSettingsDto => {
  const enabledTools = normalizeToolEnablement(enabledSettings);
  const tools = Object.fromEntries(BUILT_IN_TOOLS.map((tool) => {
    const enabled = enabledTools[tool.id] !== false;
    return [tool.id, {
      ...tool,
      status: enabled ? 'enabled' : 'disabled',
      config: { ...tool.config, enabled },
    }];
  }));
  return { tools: tools as unknown as Record<string, boolean> };
};

export const listConversations = async (): Promise<ConversationsDto> =>
  remoteUnsupported('listConversations');

export const listMessages = async (_conversationId?: string): Promise<MessagesDto> =>
  remoteUnsupported('listMessages');

export const listProviders = async (): Promise<ProvidersDto> => remoteUnsupported('listProviders');

export const listModels = async (_providerId?: string): Promise<ModelsDto> =>
  remoteUnsupported('listModels');

export const sendChat = async (
  _request: ChatCompletionRequestDto
): Promise<ChatCompletionResponseDto> => remoteUnsupported('sendChat');

export const getToolSettings = async (): Promise<ToolSettingsDto> => {
  if (!resolveRemoteConfig()) return buildToolSettingsPayload();
  const config = await getEffectiveConfigDocument<ToolsConfigDocument>('tools');
  return buildRemoteToolSettingsPayload(config.builtIn ?? {});
};

export const updateToolSettings = async (settings: ToolSettingsDto): Promise<void> => {
  if (resolveRemoteConfig()) {
    await patchUserConfigTopLevel('tools', 'builtIn', normalizeToolEnablement(settings.tools || {}));
    return;
  }
  writeStoredToolEnablement(settings.tools || {});
};

export const getMCPServerSettings = async (): Promise<MCPServerSettingsDto> => {
  if (!resolveRemoteConfig()) return buildMCPServerSettingsPayload();
  const config = await getEffectiveConfigDocument<ToolsConfigDocument>('tools');
  return { servers: toRuntimeMCPServers(config.mcpServers) };
};

export const updateMCPServerSettings = async (settings: MCPServerSettingsDto): Promise<void> => {
  if (resolveRemoteConfig()) {
    await patchUserConfigTopLevel(
      'tools',
      'mcpServers',
      toPersistedMCPServers(normalizeMCPServerSettingsInput(settings)),
    );
    return;
  }
  writeStoredMCPServers(normalizeMCPServerSettingsInput(settings));
};

export const mcpRuntimeGetSnapshot: ServiceProvider['mcpRuntimeGetSnapshot'] = async () =>
  remoteUnsupported('mcpRuntimeGetSnapshot');

export const mcpRuntimeConnect: ServiceProvider['mcpRuntimeConnect'] = async () =>
  remoteUnsupported('mcpRuntimeConnect');

export const mcpStoreOAuthClientSecret: ServiceProvider['mcpStoreOAuthClientSecret'] = async () =>
  remoteUnsupported('mcpStoreOAuthClientSecret');

export const mcpDeleteOAuthClientSecret: ServiceProvider['mcpDeleteOAuthClientSecret'] = async () =>
  remoteUnsupported('mcpDeleteOAuthClientSecret');

export const mcpOAuthAuthorize: ServiceProvider['mcpOAuthAuthorize'] = async () =>
  remoteUnsupported('mcpOAuthAuthorize');

export const mcpOAuthLogout: ServiceProvider['mcpOAuthLogout'] = async () =>
  remoteUnsupported('mcpOAuthLogout');

export const mcpRuntimeDisconnect: ServiceProvider['mcpRuntimeDisconnect'] = async () =>
  remoteUnsupported('mcpRuntimeDisconnect');

export const mcpRuntimeRefreshCatalog: ServiceProvider['mcpRuntimeRefreshCatalog'] = async () =>
  remoteUnsupported('mcpRuntimeRefreshCatalog');

export const mcpRuntimeCallTool: ServiceProvider['mcpRuntimeCallTool'] = async () =>
  remoteUnsupported('mcpRuntimeCallTool');

export const mcpRuntimeCancelOperation: ServiceProvider['mcpRuntimeCancelOperation'] = async () =>
  remoteUnsupported('mcpRuntimeCancelOperation');

const isRemoteUnsupportedStatus = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') return false;
  const details = (error as { details?: unknown }).details;
  if (!details || typeof details !== 'object') return false;
  const status = (details as { status?: unknown }).status;
  return status === 404 || status === 405 || status === 501;
};

const remoteSkillsUnsupported = (feature: string): never => {
  throw {
    code: REMOTE_UNSUPPORTED_IN_REMOTE_MODE,
    message: `The current remote runtime does not support Macro skills (${feature}).`,
    details: { feature },
  };
};

const remoteSkillRequest = async <T>(
  feature: string,
  path: string,
  body: Record<string, unknown>,
): Promise<T> => {
  try {
    return await remoteRequest<T>(path, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  } catch (error) {
    if (isRemoteUnsupportedStatus(error)) {
      return remoteSkillsUnsupported(feature);
    }
    throw error;
  }
};

export const listSkills: ServiceProvider['listSkills'] = async (data) => {
  const config = ensureRemoteConfig();
  return remoteSkillRequest<SkillListDto>(
    'listSkills',
    `${getWorkspaceBasePath(config)}/skills/list`,
    { projectRoots: data?.projectRoots ?? [] },
  );
};

export const getSkill: ServiceProvider['getSkill'] = async (data) => {
  const config = ensureRemoteConfig();
  return remoteSkillRequest<SkillDetailDto>(
    'getSkill',
    `${getWorkspaceBasePath(config)}/skills/get`,
    {
      skillId: data.skillId,
      projectRoots: data.projectRoots ?? [],
    },
  );
};

export const installSkillFromLocalPath: ServiceProvider['installSkillFromLocalPath'] = async () =>
  remoteUnsupported('installSkillFromLocalPath');

export const createSkillTemplate: ServiceProvider['createSkillTemplate'] = async () =>
  remoteUnsupported('createSkillTemplate');

export const openSkillLocation: ServiceProvider['openSkillLocation'] = async () =>
  remoteUnsupported('openSkillLocation');

export const readSkillResource: ServiceProvider['readSkillResource'] = async (data) => {
  const config = ensureRemoteConfig();
  return remoteSkillRequest<SkillResourceReadDto>(
    'readSkillResource',
    `${getWorkspaceBasePath(config)}/skills/read-resource`,
    {
      skillId: data.skillId,
      resourcePath: data.resourcePath,
      projectRoots: data.projectRoots ?? [],
    },
  );
};

export const runSkillScript: ServiceProvider['runSkillScript'] = async (data) => {
  if (data.chatAdmission) throw new Error('Admitted skill scripts require the desktop backend.');
  const config = ensureRemoteConfig();
  return remoteSkillRequest<SkillScriptRunResult>(
    'runSkillScript',
    `${getWorkspaceBasePath(config)}/skills/run-script`,
    {
      skillId: data.skillId,
      scriptPath: data.scriptPath,
      args: data.args ?? [],
      timeoutMs: data.timeoutMs ?? null,
      allowWorkspace: data.allowWorkspace === true,
      workspacePath: data.workspacePath ?? null,
      workspaceRoot: data.workspaceRoot ?? null,
      projectRoots: data.projectRoots ?? [],
    },
  );
};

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
