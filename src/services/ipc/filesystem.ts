/** filesystem IPC wrappers and frontend adapters. */

import { invoke } from "../tauriRuntimeBridge";
import type { FsFileContentDto } from "./filesystem.types";
import type { WorkspaceScope } from "./workspaceTools.types";

export async function fsReadFileWithOptions(params: {
  path: string;
  allowOutsideWorkspace?: boolean;
  workspaceScope?: WorkspaceScope;
  workspacePath?: string | null;
}): Promise<FsFileContentDto> {
  return invoke<FsFileContentDto>("fs_read_file", {
    path: params.path,
    allowOutsideWorkspace: params.allowOutsideWorkspace ?? null,
    workspaceScope: params.workspaceScope ?? null,
    workspacePath: params.workspacePath ?? null,
  });
}
