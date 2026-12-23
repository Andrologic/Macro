import type { handleConfigVirtualScopeToolCall } from "./configVirtualScope";
import type { handleSkillToolCall } from "./skills/chatIntegration";
import type { callScopedMcpTool, resolveScopedMcpRuntime } from "./scopedMcpRuntime";
import type { ChatQueries } from "../domains/contracts";
import type {
  AppMode, ConversationApprovalGrant,
  ConversationRuntimeState, ChatMessage, MCPServer, MCPTool, PendingToolApproval, ToolRiskLevel, ToolTrace,
} from "../types";
import type { Citation } from "../types/citation";
import type { ProjectExecutionContext } from "./projectExecutionContext";
import type { ToolCallResolution } from "./streamingChat";
import type { TerminalSessionDto } from "./tauriIpc";

export type PendingToolApprovalResolution =
  | { kind: "allow_once" }
  | { kind: "allow_conversation" }
  | { kind: "expired" }
  | { kind: "deny"; reason?: string };

type ConversationTool = (conversationId: string, args: Record<string, unknown>) => Promise<string>;

/** Capabilities owned by chat and adjacent domains. No store snapshots cross this boundary. */
export interface ChatToolExecutionPorts {
  runtime: Pick<ChatQueries, "messages"> & {
    read(conversationId: string): ConversationRuntimeState;
    updateTrace(messageId: string, callId: string, status: ToolTrace["status"], fallback?: Pick<ToolTrace, "tool_name" | "detail">): void;
    persistPartial(message: ChatMessage): Promise<void>;
  };
  approvals: {
    /** Live epoch, shared with reset/hydration and the existing approval actions. */
    readonly epoch: number;
    resolvers: Map<string, (resolution: PendingToolApprovalResolution) => void>;
    settlements?: Map<string, Promise<PendingToolApprovalResolution>>;
    beforeEffects?: Map<string, () => Promise<void>>;
    mutationVersions: Map<string, number>;
    challenges: Set<string>;
    serialize<T>(conversationId: string, run: () => Promise<T>): Promise<T>;
    pending(conversationId: string): PendingToolApproval | undefined;
    /** With expected, replace only if the same pending object is still published. */
    publish(conversationId: string, value: PendingToolApproval | null, expected?: PendingToolApproval): void;
    grants(conversationId: string): ConversationApprovalGrant[];
    writeGrants(conversationId: string, grants: ConversationApprovalGrant[]): void;
  };
  policy: {
    resolveMcpRuntime: typeof resolveScopedMcpRuntime;
    isSourceToolEnabled(name: string, mode: AppMode, conversationId: string): Promise<boolean>;
    executionContext(conversationId: string): ProjectExecutionContext;
    loadRiskLevel(): Promise<ToolRiskLevel>;
    mcpRuntime(): { servers: MCPServer[]; tools: MCPTool[] };
  };
  sources: {
    readFile: ConversationTool;
    addCitation(citation: Omit<Citation, "id" | "timestamp">): string;
  };
  handlers: {
    configVirtualScope: typeof handleConfigVirtualScopeToolCall;
    skill: typeof handleSkillToolCall;
    mcp: typeof callScopedMcpTool;
    architect(params: {
      conversationId: string;
      toolName: "agsdl_get" | "agsdl_update" | "agsdl_save_version" | "agsdl_download";
      assistantMessageId?: string;
      toolCallId?: string;
      args: Record<string, unknown>;
      isCurrent: () => boolean;
    }): Promise<ToolCallResolution | string | void>;
  };
  terminal: {
    cachedSession(id: string): TerminalSessionDto | undefined;
    createSession(params: { chatAdmission?: import('./ipc/chatAdmission').ChatToolAdmission; cwd?: string | null }): Promise<TerminalSessionDto>;
    readSession(id: string): Promise<TerminalSessionDto>;
    runCommand(params: { chatAdmission?: import('./ipc/chatAdmission').ChatToolAdmission; sessionId: string; command: string; timeoutMs?: number | null; executionId?: string | null }): Promise<TerminalSessionDto>;
    killSession(id: string, executionId?: string | null, chatAdmission?: import('./ipc/chatAdmission').ChatToolAdmission): Promise<TerminalSessionDto>;
  };
  workspace: {
    executor(): Promise<Pick<typeof import("./workspaceToolExecutor"),
      "resolveMutatingToolApprovalScope" | "resolveExplicitMutatingToolProjectTargets" | "executeWorkspaceTool">>;
  };
}
