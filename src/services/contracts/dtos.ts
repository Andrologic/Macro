import type {
  Conversation,
  ChatMessage,
  AIProvider,
  AIModel,
  MCPServer,
  SkillManifest,
} from '../../types';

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
  sourceErrors?: Partial<Record<string, string>>;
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
