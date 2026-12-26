/** workspaceTools IPC wrappers and frontend adapters. */

import type { AppMode } from "../../types";
import { invoke } from "../tauriRuntimeBridge";
import type { ToolModePolicyDto } from "./workspaceTools.types";

export async function getToolModePolicy(
  mode: AppMode,
): Promise<ToolModePolicyDto> {
  return invoke<ToolModePolicyDto>("tool_get_mode_policy", { mode });
}
