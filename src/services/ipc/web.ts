import type { ChatToolAdmission } from './chatAdmission';
/** web IPC wrappers and frontend adapters. */

import { invoke } from "../tauriRuntimeBridge";
import type { NativeWebFetchResource } from "./web.types";

export async function webFetchExecute(input: {
  url: string;
  resourceKind: "page" | "favicon";
  executionId?: string | null;
  chatAdmission?: ChatToolAdmission;
}): Promise<NativeWebFetchResource> {
  return invoke<NativeWebFetchResource>("web_fetch_execute", {
    url: input.url,
    resourceKind: input.resourceKind,
    executionId: input.executionId ?? null,
    ...(input.chatAdmission ? { chatAdmission: { ...input.chatAdmission, requestId: input.executionId ?? crypto.randomUUID() } } : {}),
  });
}

export async function cancelWebFetchExecution(executionId: string): Promise<boolean> {
  return invoke<boolean>("web_fetch_cancel_execution", { executionId });
}
