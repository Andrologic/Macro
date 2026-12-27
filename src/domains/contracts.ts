import type { LifecycleContext } from '../types/lifecycle';
import type { AIModel, AIProvider, ChatMessage, Conversation } from '../types';

/** Public capabilities, independent from Zustand, transport DTOs and React. */
export interface ChatQueries {
  conversations(): readonly Conversation[];
  messages(conversationId: string): readonly ChatMessage[];
}
export interface ChatCommands {
  selectConversation(conversationId: string): Promise<boolean>;
  stopStreaming(): void;
}
export interface ToolsQueries {
  enabledChatToolIds(conversationId: string): readonly string[];
  enabledMCPToolIds(): readonly string[];
}
export interface ToolsCommands {
  loadSettings(context?: LifecycleContext): Promise<void>;
  callMCPTool(toolId: string, args: Record<string, unknown>): Promise<string>;
}
export interface ProvidersQueries {
  providers(): readonly AIProvider[];
  models(providerId: string): readonly AIModel[];
}
export interface ProvidersCommands {
  loadProviderConfigs(context?: LifecycleContext): Promise<void>;
  selectProvider(providerId: string): void;
  selectModel(modelId: string): void;
}
