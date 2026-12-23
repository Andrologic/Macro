import type { AppMode } from "../types";
import {
  INTERNAL_AGENT_PROFILE_PROMPT_KEYS,
  getDefaultPromptForPreferenceKey,
  type PromptBackedInternalAgentProfile,
  type PromptPreferenceKey,
} from "./preferences";
import { getArchitectChatActionToolIds } from "./architectToolSurface";

export type InternalAgentProfile =
  | "plan_explorer"
  | "goal_auditor";

interface ResolveInternalAgentProfileParams {
  mode: AppMode;
  overrideProfile?: InternalAgentProfile | null;
}

const PLAN_EXPLORER_TOOL_IDS = new Set([
  "read_file",
  "web_fetch",
  "list",
  "read",
  "glob",
  "grep",
  "ast_grep",
  "git_status",
  "git_log",
  "git_branch_list",
  "git_diff",
  "git_get_tree",
  ...getArchitectChatActionToolIds(),
]);

const GOAL_AUDITOR_TOOL_IDS = new Set([
  "list",
  "read",
  "glob",
  "grep",
  "ast_grep",
  "git_status",
  "git_log",
  "git_branch_list",
  "git_diff",
  "git_get_tree",
]);

const PROFILE_TOOL_ALLOWLISTS: Partial<Record<InternalAgentProfile, Set<string>>> = {
  plan_explorer: PLAN_EXPLORER_TOOL_IDS,
  goal_auditor: GOAL_AUDITOR_TOOL_IDS,
};

export const resolveInternalAgentProfile = (
  params: ResolveInternalAgentProfileParams
): InternalAgentProfile | null => {
  if (params.overrideProfile) {
    return params.overrideProfile;
  }

  if (params.mode === "Architect") {
    return "plan_explorer";
  }

  return null;
};

export const filterToolIdsForInternalAgentProfile = (
  allowedToolIds: string[],
  profile: InternalAgentProfile | null | undefined
): string[] => {
  if (!profile) {
    return Array.from(new Set(allowedToolIds));
  }

  const allowlist = PROFILE_TOOL_ALLOWLISTS[profile];
  if (!allowlist) {
    return [];
  }

  return Array.from(
    new Set(allowedToolIds.filter((toolId) => allowlist.has(toolId)))
  );
};

export const buildInternalAgentProfileSystemPrompt = (
  profile: InternalAgentProfile | null | undefined
): string | null => {
  const promptKey = getInternalAgentProfilePromptPreferenceKey(profile);
  return promptKey ? getDefaultPromptForPreferenceKey(promptKey) : null;
};

export const getInternalAgentProfilePromptPreferenceKey = (
  profile: InternalAgentProfile | null | undefined
): PromptPreferenceKey | null => {
  if (!profile) {
    return null;
  }

  return INTERNAL_AGENT_PROFILE_PROMPT_KEYS[
    profile as PromptBackedInternalAgentProfile
  ];
};
