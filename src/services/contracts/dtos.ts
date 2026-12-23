import type {
  ProjectGroup,
  ProjectRegistry,
  Conversation,
  ChatMessage,
  AIProvider,
  AIModel,
  Project,
  MCPServer,
  SkillManifest,
} from '../../types';

export interface AppBootstrapDto {
  standaloneProjects?: ProjectRegistry['standaloneProjects'];
  projectGroups: ProjectGroup[];
  runtimeCapabilities?: Record<string, boolean>;
  capabilities?: Record<string, boolean>;
}

export interface ConversationsDto {
  conversations: Conversation[];
}

export interface MessagesDto {
  messages: ChatMessage[];
}

export interface ProvidersDto {
  providers: AIProvider[];
}

export interface ModelsDto {
  models: AIModel[];
}

export interface ProjectDto {
  project: Project;
}

export interface DebugResetProjectReportDto {
  projectId: string;
  projectName: string;
  removedRegistryEntry: boolean;
  removedTaskWorktrees: number;
  removedMetadataWorktree: boolean;
  removedMacroBranch: boolean;
  warnings: string[];
}

export interface FileContentDto {
  content: string;
  language: string;
  revision?: string;
}

export interface ToolSettingsDto {
  tools: Record<string, boolean>;
}

export interface MCPServerSettingsDto {
  servers: Record<string, MCPServer | boolean | Record<string, unknown>>;
}

export interface SkillListDto {
  skills: SkillManifest[];
}

export interface SkillDetailDto {
  skill: SkillManifest;
  body: string;
}

export interface SkillResourceReadDto {
  skillId: string;
  path: string;
  content: string;
}

export interface ChatCompletionRequestDto {
  providerId: string;
  modelId: string;
  messages: Array<Pick<ChatMessage, 'role' | 'content'>>;
}

export interface ChatCompletionResponseDto {
  message: Pick<ChatMessage, 'role' | 'content'>;
}
