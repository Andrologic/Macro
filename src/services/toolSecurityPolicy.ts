import { relativePathWithinRoot } from "./workspacePathIdentity";
import type {
  AppMode,
  ConversationApprovalGrant,
  ProjectMount,
  ToolRiskLevel,
  ToolSecurityActionGroup,
  ToolSecurityDecision,
} from "../types";
import { isMCPToolId, parseMCPToolId } from "./mcpToolNames";
import { getToolModePolicy } from "./toolModePolicy";

type RememberStrategy = "tool" | "web_domain" | "terminal_prefix";

type DestructiveStrategy = "never" | "always";

type ToolSecurityDefinition = {
  actionGroup: ToolSecurityActionGroup;
  rememberStrategy: RememberStrategy;
  destructiveStrategy: DestructiveStrategy;
  summary: string;
  attachmentOnly?: boolean;
  alwaysAsk?: boolean;
};

export const TOOL_RISK_LEVELS = [
  "strict",
  "balanced",
  "automatic",
  "yolo",
] as const satisfies readonly ToolRiskLevel[];

export const DEFAULT_TOOL_RISK_LEVEL: ToolRiskLevel = "balanced";

export const TOOL_LEVEL_REMEMBER_KEY_TOOL_IDS = new Set<string>([
  "question",
  "config_list",
  "config_get",
  "config_validate",
  "config_patch",
  "skill_activate",
  "skill_read_resource",
  "skill_run_script",
  "read_file",
  "agsdl_update",
  "agsdl_save_version",
]);

const TOOL_SECURITY_DEFINITIONS: Record<string, ToolSecurityDefinition> = {
  agsdl_get: { actionGroup: "observe", rememberStrategy: "tool", destructiveStrategy: "never", summary: "Read the blueprint" },
  agsdl_save_version: { actionGroup: "change", rememberStrategy: "tool", destructiveStrategy: "never", summary: "Save a numbered blueprint version" },
  agsdl_download: { actionGroup: "observe", rememberStrategy: "tool", destructiveStrategy: "never", summary: "Offer a blueprint version for download" },
  agsdl_update: { actionGroup: "change", rememberStrategy: "tool", destructiveStrategy: "never", summary: "Edit the blueprint" },
  config_list: {
    actionGroup: "observe",
    rememberStrategy: "tool",
    destructiveStrategy: "never",
    summary: "List Macro configuration",
  },
  config_get: {
    actionGroup: "observe",
    rememberStrategy: "tool",
    destructiveStrategy: "never",
    summary: "Read Macro configuration",
  },
  config_validate: {
    actionGroup: "observe",
    rememberStrategy: "tool",
    destructiveStrategy: "never",
    summary: "Validate Macro configuration",
  },
  config_patch: {
    actionGroup: "change",
    rememberStrategy: "tool",
    destructiveStrategy: "never",
    summary: "Edit Macro configuration",
  },
  question: {
    actionGroup: "observe",
    rememberStrategy: "tool",
    destructiveStrategy: "never",
    summary: "Ask a blocking question",
  },
  read_file: {
    actionGroup: "observe",
    rememberStrategy: "tool",
    destructiveStrategy: "never",
    summary: "Read an attached file",
    attachmentOnly: true,
  },
  skill_activate: {
    actionGroup: "observe",
    rememberStrategy: "tool",
    destructiveStrategy: "never",
    summary: "Load skill instructions",
  },
  skill_read_resource: {
    actionGroup: "observe",
    rememberStrategy: "tool",
    destructiveStrategy: "never",
    summary: "Read a skill resource",
  },
  skill_run_script: {
    actionGroup: "escape",
    rememberStrategy: "tool",
    destructiveStrategy: "always",
    summary: "Run a skill script",
  },
  web_fetch: {
    actionGroup: "escape",
    rememberStrategy: "web_domain",
    destructiveStrategy: "never",
    summary: "Fetch a web page",
  },
  terminal_create_session: {
    actionGroup: "observe",
    rememberStrategy: "terminal_prefix",
    destructiveStrategy: "never",
    summary: "Open a terminal session",
  },
  terminal_run: {
    actionGroup: "escape",
    rememberStrategy: "terminal_prefix",
    destructiveStrategy: "always",
    summary: "Run a terminal command",
    alwaysAsk: true,
  },
  terminal_read: {
    actionGroup: "observe",
    rememberStrategy: "terminal_prefix",
    destructiveStrategy: "never",
    summary: "Read terminal output",
  },
  terminal_kill: {
    actionGroup: "observe",
    rememberStrategy: "terminal_prefix",
    destructiveStrategy: "never",
    summary: "Stop a terminal session",
  },
};

export interface EvaluateToolSecurityOptions {
  mode: AppMode;
  riskLevel: ToolRiskLevel;
  workspacePath?: string | null;
  defaultWorkspacePath?: string | null;
  projectMounts?: ProjectMount[];
  grants?: ConversationApprovalGrant[];
}

export interface NormalizedToolSecurityCall {
  toolId: string;
  actionGroup: ToolSecurityActionGroup;
  summary: string;
  detail?: string;
  rememberKey: string;
  isDestructive: boolean;
  isExternalToWorkspace: boolean;
  canApproveForConversation: boolean;
}

export interface ToolSecurityEvaluation {
  decision: ToolSecurityDecision;
  denialReason?: string;
  normalizedCall: NormalizedToolSecurityCall;
}

const cleanString = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const isAbsolutePath = (value: string): boolean =>
  /^[a-zA-Z]:[\\/]/.test(value) ||
  value.replace(/\\/g, "/").startsWith("/") ||
  /^\\\\wsl(?:\.localhost|\$)\\/i.test(value);

const isRelativePathOutsideWorkspace = (value: string): boolean => {
  const normalized = value.replace(/\\/g, "/").trim();
  if (!normalized) return false;

  const segments: string[] = [];
  for (const segment of normalized.split("/")) {
    if (!segment || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (segments.length === 0) {
        return true;
      }
      segments.pop();
      continue;
    }
    segments.push(segment);
  }

  return false;
};

const isPathWithinRoot = (targetPath: string, workspaceRoot: string): boolean =>
  relativePathWithinRoot(targetPath, workspaceRoot) !== null;

const getWorkspaceRoots = (
  options: EvaluateToolSecurityOptions,
): string[] => {
  const roots = [
    cleanString(options.workspacePath),
    cleanString(options.defaultWorkspacePath),
    ...(options.projectMounts ?? []).map((mount) => cleanString(mount.workspacePath)),
  ].filter((value): value is string => Boolean(value));

  return [...new Set(roots)];
};

const getStringArray = (value: unknown): string[] =>
  Array.isArray(value)
    ? value
        .map((item) => cleanString(item))
        .filter((item): item is string => Boolean(item))
    : [];

const getTerminalRememberPrefix = (command: string | null): string | null => {
  if (!command) return null;

  const tokens = command
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);

  if (tokens.length === 0) return null;
  if (tokens.length === 1) return tokens[0] ?? null;
  return `${tokens[0]} ${tokens[1]}`;
};

const extractDomain = (urlValue: string | null): string | null => {
  if (!urlValue) return null;

  try {
    return new URL(urlValue).hostname || null;
  } catch {
    return null;
  }
};

const getPathCandidates = (args: Record<string, unknown>): string[] => {
  const candidates = [
    cleanString(args.path),
    cleanString(args.repo_path),
    cleanString(args.cwd),
    ...getStringArray(args.paths),
  ].filter((value): value is string => Boolean(value));

  return [...new Set(candidates)];
};

const getPrimaryDetail = (
  toolId: string,
  args: Record<string, unknown>,
  pathCandidates: string[],
): string | undefined => {
  if (toolId === "terminal_run") {
    return cleanString(args.command) ?? undefined;
  }
  if (toolId === "terminal_create_session") {
    return cleanString(args.cwd) ?? undefined;
  }
  if (toolId === "terminal_read" || toolId === "terminal_kill") {
    return cleanString(args.session_id) ?? undefined;
  }
  if (toolId === "web_fetch") {
    return cleanString(args.url) ?? undefined;
  }
  if (toolId === "read_file") {
    return cleanString(args.file) ?? undefined;
  }
  if (toolId === "skill_activate") {
    return cleanString(args.skill_id) ?? undefined;
  }
  if (toolId === "skill_read_resource") {
    return cleanString(args.path) ?? cleanString(args.skill_id) ?? undefined;
  }
  if (toolId === "skill_run_script") {
    return cleanString(args.script_path) ?? cleanString(args.skill_id) ?? undefined;
  }
  if (pathCandidates.length === 1) {
    return pathCandidates[0];
  }
  if (pathCandidates.length > 1) {
    return `${pathCandidates.length} paths`;
  }
  return undefined;
};

const isCallExternalToWorkspace = (
  toolId: string,
  args: Record<string, unknown>,
  options: EvaluateToolSecurityOptions,
): boolean => {
  if (toolId === "terminal_create_session") {
    return false;
  }

  const definition = TOOL_SECURITY_DEFINITIONS[toolId];
  if (definition?.attachmentOnly) {
    return false;
  }

  const pathCandidates = getPathCandidates(args);
  if (pathCandidates.length === 0) {
    return false;
  }

  const workspaceRoots = getWorkspaceRoots(options);

  return pathCandidates.some((candidate) => {
    if (!candidate) return false;
    if (!isAbsolutePath(candidate)) {
      return isRelativePathOutsideWorkspace(candidate);
    }
    if (workspaceRoots.length === 0) {
      return true;
    }
    return !workspaceRoots.some((root) => isPathWithinRoot(candidate, root));
  });
};

export const getRememberKey = (
  toolId: string,
  args: Record<string, unknown>,
): string => {
  const definition = TOOL_SECURITY_DEFINITIONS[toolId];
  if (!definition) {
    return `tool:${toolId}`;
  }

  if (TOOL_LEVEL_REMEMBER_KEY_TOOL_IDS.has(toolId)) {
    return `tool:${toolId}`;
  }

  switch (definition.rememberStrategy) {
    case "tool":
      return `tool:${toolId}`;
    case "web_domain": {
      const domain = extractDomain(cleanString(args.url));
      return domain ? `domain:${domain}` : `tool:${toolId}`;
    }
    case "terminal_prefix": {
      const prefix = getTerminalRememberPrefix(cleanString(args.command));
      return prefix ? `terminal:${prefix}` : `terminal:${toolId}`;
    }
  }
};

const normalizeToolSecurityCall = (
  toolId: string,
  args: Record<string, unknown>,
  options: EvaluateToolSecurityOptions,
): NormalizedToolSecurityCall => {
  const mcpToolIdentity = parseMCPToolId(toolId);
  const definition: ToolSecurityDefinition =
    TOOL_SECURITY_DEFINITIONS[toolId] ??
    (mcpToolIdentity
      ? {
          actionGroup: "escape" as const,
          rememberStrategy: "tool" as const,
          destructiveStrategy: "never" as const,
          summary: `Call MCP tool ${mcpToolIdentity.toolSlug} on ${mcpToolIdentity.serverId}`,
        }
      : {
          actionGroup: "escape" as const,
          rememberStrategy: "tool" as const,
          destructiveStrategy: "never" as const,
          summary: `Use ${toolId}`,
        });

  const pathCandidates = getPathCandidates(args);
  return {
    toolId,
    actionGroup: definition.actionGroup,
    summary: definition.summary,
    detail: getPrimaryDetail(toolId, args, pathCandidates),
    rememberKey: getRememberKey(toolId, args),
    isDestructive: definition.destructiveStrategy === "always",
    isExternalToWorkspace: isCallExternalToWorkspace(toolId, args, options),
    canApproveForConversation: !definition.alwaysAsk,
  };
};

const hasConversationGrant = (
  grants: ConversationApprovalGrant[] | undefined,
  normalizedCall: NormalizedToolSecurityCall,
): boolean =>
  (grants ?? []).some(
    (grant) =>
      grant.toolId === normalizedCall.toolId &&
      grant.rememberKey === normalizedCall.rememberKey,
  );

const evaluateDecisionForRiskLevel = (
  normalizedCall: NormalizedToolSecurityCall,
  riskLevel: ToolRiskLevel,
): ToolSecurityEvaluation => {
  if (riskLevel === "yolo") {
    return { decision: "allow", normalizedCall };
  }

  if (riskLevel === "strict") {
    if (normalizedCall.actionGroup === "escape" || normalizedCall.isDestructive) {
      return {
        decision: "deny",
        denialReason: `Tool ${normalizedCall.toolId} is blocked by the current Strict security level.`,
        normalizedCall,
      };
    }

    return {
      decision:
        normalizedCall.actionGroup === "observe" ? "allow" : "ask",
      normalizedCall,
    };
  }

  if (normalizedCall.actionGroup === "observe") {
    return { decision: "allow", normalizedCall };
  }

  if (normalizedCall.actionGroup === "change") {
    return {
      decision: normalizedCall.isDestructive ? "ask" : "allow",
      normalizedCall,
    };
  }

  return { decision: "ask", normalizedCall };
};

export const evaluateToolSecurity = (
  toolId: string,
  args: Record<string, unknown>,
  options: EvaluateToolSecurityOptions,
): ToolSecurityEvaluation => {
  const modePolicy = getToolModePolicy(options.mode);
  if (!modePolicy.allowedToolIds.includes(toolId) && !isMCPToolId(toolId)) {
    const normalizedCall = normalizeToolSecurityCall(toolId, args, options);
    return {
      decision: "deny",
      denialReason: `Tool ${toolId} is not available in ${options.mode} mode.`,
      normalizedCall,
    };
  }

  const normalizedCall = normalizeToolSecurityCall(toolId, args, options);
  if (normalizedCall.isExternalToWorkspace) {
    return {
      decision: "deny",
      denialReason: `Tool ${normalizedCall.toolId} cannot access paths outside the current workspace.`,
      normalizedCall,
    };
  }
  if (!normalizedCall.canApproveForConversation) {
    return { decision: "ask", normalizedCall };
  }
  const evaluation = evaluateDecisionForRiskLevel(
    normalizedCall,
    options.riskLevel,
  );

  if (
    evaluation.decision === "ask" &&
    options.riskLevel !== "automatic" &&
    hasConversationGrant(options.grants, normalizedCall)
  ) {
    return {
      decision: "allow",
      normalizedCall,
    };
  }

  return evaluation;
};

export const filterDeniedToolIdsForRiskLevel = (
  toolIds: string[],
  riskLevel: ToolRiskLevel,
  _mode?: AppMode,
): string[] => {
  if (riskLevel !== "strict") {
    return [...new Set(toolIds)];
  }

  return [...new Set(toolIds)].filter((toolId) => {
    if (isMCPToolId(toolId)) {
      return false;
    }
    const definition = TOOL_SECURITY_DEFINITIONS[toolId];
    if (definition?.alwaysAsk) {
      return true;
    }
    return !definition || definition.actionGroup !== "escape";
  });
};

export const buildToolRiskLevelSystemInstruction = (
  riskLevel: ToolRiskLevel,
  mode?: AppMode,
): string => {
  const terminalInstruction =
    mode && getToolModePolicy(mode).allowedToolIds.includes("terminal_run")
      ? " The workspace constraint does not apply to the agent terminal, which is independent from every workspace. Every terminal command requires explicit user approval, and approvals cannot be remembered."
      : "";
  if (riskLevel === "strict") {
    return `Tool risk level is STRICT. Stay inside the current workspace. Observe tools are allowed. Change tools require user approval. Escape tools, destructive actions, web access, and outside-workspace access are blocked except for separately reviewed tools.${terminalInstruction}`;
  }

  if (riskLevel === "yolo") {
    return `Tool risk level is YOLO. Macro will not add extra approval prompts for other tools, but you must still respect tool-native safeguards and stay aligned with the user's request.${terminalInstruction}`;
  }

  if (riskLevel === "automatic") {
    return `Tool risk level is AUTOMATIC. Stay inside the workspace. External actions require independent review. Respect denials and ask the user when consent is unclear.${terminalInstruction}`;
  }

  return `Tool risk level is BALANCED. Stay inside the current workspace. Observe tools are allowed. Most change tools are allowed automatically. Escape tools and destructive actions require user approval.${terminalInstruction}`;
};
