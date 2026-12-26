import type { AppMode } from "../types";
import {
  getArchitectChatActionToolIds,
} from "./architectToolSurface";

export interface ToolModePolicy {
  allowedToolIds: string[];
  enforceMacroOnlyWrites: boolean;
}

const SKILL_READ_TOOLS = [
  "skill_activate",
  "skill_read_resource",
] as const;
const SKILL_EXECUTION_TOOLS = ["skill_run_script"] as const;
const CONFIG_TOOLS = [
  "config_list",
  "config_get",
  "config_validate",
  "config_patch",
] as const;
const SHARED_CONTEXT_TOOLS = [
  "question",
  ...CONFIG_TOOLS,
  ...SKILL_READ_TOOLS,
  "read_file",
  "web_fetch",
] as const;

const TERMINAL_TOOLS = [
  "terminal_create_session",
  "terminal_run",
  "terminal_read",
  "terminal_kill",
] as const;
const CHAT_SAFE_TOOLS = [
  "question",
  "request_secret",
  ...CONFIG_TOOLS,
  ...SKILL_READ_TOOLS,
  ...SKILL_EXECUTION_TOOLS,
  "read_file",
  "web_fetch",
  ...TERMINAL_TOOLS,
] as const;
const ARCHITECT_AND_IMPLEMENT_TOOLS = [
  ...SHARED_CONTEXT_TOOLS,
  ...SKILL_EXECUTION_TOOLS,
] as const;

export const getToolModePolicy = (
  mode: AppMode,
): ToolModePolicy => {
  if (mode === "Architect") {
    return {
      allowedToolIds: [
        ...ARCHITECT_AND_IMPLEMENT_TOOLS,
        ...getArchitectChatActionToolIds(),
      ],
      enforceMacroOnlyWrites: true,
    };
  }

  if (mode === "Chat") {
    return {
      allowedToolIds: [...CHAT_SAFE_TOOLS],
      enforceMacroOnlyWrites: false,
    };
  }

  return {
    allowedToolIds: [
      ...ARCHITECT_AND_IMPLEMENT_TOOLS,
      ...TERMINAL_TOOLS,
    ],
    enforceMacroOnlyWrites: false,
  };
};
