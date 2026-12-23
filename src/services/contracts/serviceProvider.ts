import type { MCPCallToolResponseDto } from '../ipc/mcp.types';
import type { OmitFields } from '../ipc/compatibility.types';
import type {
  SkillScriptWorkspaceDto,
  McpCatalogDto,
  McpProtocolEra,
  McpRuntimeKey,
  McpInteractionRequest,
  McpInteractionResponse,
  McpRuntimeSelector,
  McpRuntimeServerSnapshot,
  McpRuntimeSnapshotDto,
  McpRuntimeStatus,
} from '../../types/generated/ipc';
import type {
  AppBootstrapDto,
  ChatCompletionRequestDto,
  ChatCompletionResponseDto,
  DebugResetProjectReportDto,
  ConversationsDto,
  MCPServerSettingsDto,
  MessagesDto,
  ModelsDto,
  ProjectDto,
  ProvidersDto,
  SkillDetailDto,
  SkillListDto,
  SkillResourceReadDto,
  ToolSettingsDto,
} from './dtos';
import type {
  MCPTool,
  ProjectGitFlowSettings,
  ProjectGitSetupCommitResult,
  ProjectGroup,
  SkillManifest,
  SkillLocationOpenRequest,
  SkillProjectRoot,
  SkillScriptRunRequest,
  SkillScriptRunResult,
  SkillTemplateCreateRequest,
  SkillTemplateCreateResult,
} from '../../types';

// ============ Persistent MCP runtime contracts ============
// Contracts for the persistent MCP runtime
// (docs/mcp-dual-era-implementation-plan.md, sections 4.2, 7 and 8).

export type { MCPProtocolMode } from '../../types';
export type MCPProtocolEra = McpProtocolEra;
export type MCPRuntimeStatus = McpRuntimeStatus;

/**
 * Runtime identity used by frontend calls. The backend owns the resolved
 * server definition per config generation, so callers never transmit a full
 * server definition.
 */
export interface MCPRuntimeKey extends OmitFields<McpRuntimeKey, 'projectId' | 'projectIds'> {
  /** `null`/`undefined` targets the global scope; otherwise a project scope. */
  projectId?: McpRuntimeKey['projectId'] | null;
  /** Sorted effective multi-project scope. Mutually exclusive with projectId. */
  projectIds?: McpRuntimeKey['projectIds'];
}

export type MCPRuntimeSelector = McpRuntimeSelector;
export type { McpInteractionRequest, McpInteractionResponse };

// Frontend snapshots allow omitted nullable metadata and the adapted runtime key.
export interface MCPRuntimeServerSnapshot extends OmitFields<
  McpRuntimeServerSnapshot,
  | 'key'
  | 'requestedProtocolMode'
  | 'negotiatedEra'
  | 'negotiatedProtocolVersion'
  | 'protocolDecisionReason'
  | 'lastErrorCode'
  | 'lastError'
> {
  key: MCPRuntimeKey;
  requestedProtocolMode?: McpRuntimeServerSnapshot['requestedProtocolMode'] | null;
  negotiatedEra?: McpRuntimeServerSnapshot['negotiatedEra'] | null;
  negotiatedProtocolVersion?: McpRuntimeServerSnapshot['negotiatedProtocolVersion'] | null;
  protocolDecisionReason?: McpRuntimeServerSnapshot['protocolDecisionReason'] | null;
  lastErrorCode?: McpRuntimeServerSnapshot['lastErrorCode'] | null;
  lastError?: McpRuntimeServerSnapshot['lastError'] | null;
}

export interface MCPRuntimeSnapshotDto extends OmitFields<McpRuntimeSnapshotDto, 'servers'> {
  servers: MCPRuntimeServerSnapshot[];
}

export interface MCPCatalogDto extends OmitFields<McpCatalogDto, 'key' | 'tools' | 'refreshedAt'> {
  key: MCPRuntimeKey;
  tools: MCPTool[];
  refreshedAt?: McpCatalogDto['refreshedAt'] | null;
}

export type MCPRuntimeEvent =
  | {
      kind: 'status';
      key: MCPRuntimeKey;
      status: MCPRuntimeStatus;
      detail?: string | null;
      occurredAt: string;
    }
  | {
      kind: 'catalog';
      key: MCPRuntimeKey;
      catalog: MCPCatalogDto;
      occurredAt: string;
    };

export interface ServiceProvider {
  getAppBootstrap: () => Promise<AppBootstrapDto>;
  listConversations: () => Promise<ConversationsDto>;
  listMessages: (conversationId?: string) => Promise<MessagesDto>;
  listProviders: () => Promise<ProvidersDto>;
  listModels: (providerId?: string) => Promise<ModelsDto>;
  sendChat: (request: ChatCompletionRequestDto) => Promise<ChatCompletionResponseDto>;
  createProject: (data: {
    name: string;
    description: string;
    groupId: string | null;
    groupName?: string | null;
    path?: string;
    gitFlowSettings?: ProjectGitFlowSettings;
    directEdit?: boolean;
    requestId?: string | null;
  }) => Promise<ProjectDto>;
  createNewProjectRepo: (data: {
    repoName: string;
    parentPath: string;
    folderName: string;
    groupId: string | null;
    groupName?: string | null;
    gitFlowSettings?: ProjectGitFlowSettings;
    requestId?: string | null;
  }) => Promise<ProjectGitSetupCommitResult>;
  cancelProjectOperation: (requestId: string) => Promise<boolean>;
  importGitRepo: (data: {
    gitUrl: string;
    projectName: string;
    branch: string;
    groupId: string | null;
    groupName?: string | null;
    path?: string;
    gitFlowSettings?: ProjectGitFlowSettings;
  }) => Promise<ProjectDto>;
  renameProjectGroup: (data: {
    groupId: string;
    name: string;
  }) => Promise<{ projectGroup: ProjectGroup }>;
  createProjectGroup: (data: {
    name: string;
    projectIds: string[];
  }) => Promise<{ projectGroups: ProjectGroup[] }>;
  moveProjectToGroup: (data: {
    projectId: string;
    groupId: string | null;
  }) => Promise<{ projectGroups: ProjectGroup[] }>;
  renameProject: (data: {
    projectId: string;
    name: string;
  }) => Promise<ProjectDto>;
  archiveProjectGroup: (data: {
    groupId: string;
  }) => Promise<{ projectGroup: ProjectGroup }>;
  archiveProject: (data: {
    projectId: string;
  }) => Promise<ProjectDto>;
  restoreProjectGroup: (data: {
    groupId: string;
  }) => Promise<{ projectGroup: ProjectGroup }>;
  restoreProject: (data: {
    projectId: string;
  }) => Promise<ProjectDto>;
  removeProjectGroup: (data: {
    groupId: string;
  }) => Promise<{ projectGroups: ProjectGroup[] }>;
  removeProject: (data: {
    projectId: string;
  }) => Promise<{ projectGroups: ProjectGroup[] }>;
  debugResetProject: (data: {
    projectId: string;
    force: boolean;
  }) => Promise<DebugResetProjectReportDto>;
  closeProject: (data: {
    projectId: string;
  }) => Promise<{ projectGroups: ProjectGroup[] }>;
  getToolSettings: () => Promise<ToolSettingsDto>;
  updateToolSettings: (settings: ToolSettingsDto) => Promise<void>;
  getMCPServerSettings: () => Promise<MCPServerSettingsDto>;
  updateMCPServerSettings: (settings: MCPServerSettingsDto) => Promise<void>;
  mcpRuntimeGetSnapshot: () => Promise<MCPRuntimeSnapshotDto>;
  mcpRuntimeConnect: (selector: MCPRuntimeSelector) => Promise<MCPRuntimeServerSnapshot>;
  mcpStoreOAuthClientSecret: (data: { serverId: string; value: string }) => Promise<string>;
  mcpDeleteOAuthClientSecret: (serverId: string) => Promise<void>;
  mcpOAuthAuthorize: (selector: MCPRuntimeSelector) => Promise<void>;
  mcpOAuthLogout: (selector: MCPRuntimeSelector) => Promise<void>;
  mcpRuntimeDisconnect: (key: MCPRuntimeKey) => Promise<void>;
  mcpRuntimeRefreshCatalog: (key: MCPRuntimeKey) => Promise<MCPCatalogDto>;
  mcpRuntimeCallTool: (data: {
    chatAdmission?: import('../ipc/chatAdmission').ChatToolAdmission;
    key: MCPRuntimeKey;
    toolName: string;
    arguments: Record<string, unknown>;
    operationId: string;
  }) => Promise<MCPCallToolResponseDto>;
  mcpRuntimeCancelOperation: (operationId: string) => Promise<boolean>;
  listSkills: (data?: { projectRoots?: SkillProjectRoot[] }) => Promise<SkillListDto>;
  getSkill: (data: {
    skillId: string;
    projectRoots?: SkillProjectRoot[];
  }) => Promise<SkillDetailDto>;
  installSkillFromLocalPath: (data: { sourcePath: string }) => Promise<SkillManifest>;
  createSkillTemplate: (data: SkillTemplateCreateRequest) => Promise<SkillTemplateCreateResult>;
  openSkillLocation: (data: SkillLocationOpenRequest) => Promise<void>;
  readSkillResource: (data: {
    skillId: string;
    resourcePath: string;
    projectRoots?: SkillProjectRoot[];
  }) => Promise<SkillResourceReadDto>;
  runSkillScript: (
    data: SkillScriptRunRequest & {
      chatAdmission?: import('../ipc/chatAdmission').ChatToolAdmission;
      projectRoots?: SkillProjectRoot[];
      workspacePath?: string | null;
      workspaceRoot?: SkillScriptWorkspaceDto | null;
    }
  ) => Promise<SkillScriptRunResult>;
}
