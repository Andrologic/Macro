/** mcp IPC wrappers and frontend adapters. */

import { Channel, invoke as invokeNative } from "@tauri-apps/api/core";
import type {
  McpInteractionRequest,
  McpInteractionResponse,
} from "../../types/generated/ipc";
import type {
  MCPCatalogDto,
  MCPRuntimeKey,
  MCPRuntimeSelector,
  MCPRuntimeServerSnapshot,
  MCPRuntimeSnapshotDto,
} from "../contracts/serviceProvider";
import { invoke, isBrowserRuntimeBridgeEnabled } from "../tauriRuntimeBridge";
import type {
  MCPCallToolResponseDto,
} from "./mcp.types";

export async function mcpStoreEnvSecret(params: {
  serverId: string;
  key: string;
  value: string;
}): Promise<string> {
  return invoke<string>("mcp_store_env_secret", {
    serverId: params.serverId,
    key: params.key,
    value: params.value,
  });
}

export async function mcpDeleteEnvSecret(params: {
  serverId: string;
  key: string;
}): Promise<void> {
  return invoke("mcp_delete_env_secret", {
    serverId: params.serverId,
    key: params.key,
  });
}

export async function mcpStoreOAuthClientSecret(params: {
  serverId: string;
  value: string;
}): Promise<string> {
  return invoke<string>('mcp_store_oauth_client_secret', params);
}

export async function mcpDeleteOAuthClientSecret(serverId: string): Promise<void> {
  return invoke('mcp_delete_oauth_client_secret', { serverId });
}

export async function mcpOAuthAuthorize(selector: MCPRuntimeSelector): Promise<void> {
  return invoke('mcp_oauth_authorize', { selector });
}

export async function mcpOAuthLogout(selector: MCPRuntimeSelector): Promise<void> {
  return invoke('mcp_oauth_logout', { selector });
}

// Tauri commands for the persistent MCP runtime. The event channel remains
// reserved for status/catalog push notifications added with the UI migration.

export const MCP_RUNTIME_EVENT_NAME = "mcp:runtime";

export async function mcpRuntimeGetSnapshot(): Promise<MCPRuntimeSnapshotDto> {
  return invoke<MCPRuntimeSnapshotDto>("mcp_runtime_get_snapshot");
}

export async function mcpRuntimeConnect(
  selector: MCPRuntimeSelector,
): Promise<MCPRuntimeServerSnapshot> {
  return invoke<MCPRuntimeServerSnapshot>("mcp_runtime_connect", { selector });
}

export async function mcpRuntimeDisconnect(key: MCPRuntimeKey): Promise<void> {
  return invoke("mcp_runtime_disconnect", { key });
}

export async function mcpRuntimeRefreshCatalog(
  key: MCPRuntimeKey,
): Promise<MCPCatalogDto> {
  return invoke<MCPCatalogDto>("mcp_runtime_refresh_catalog", { key });
}

export async function mcpRuntimeCallTool(params: {
  chatAdmission?: import('./chatAdmission').ChatToolAdmission;
  key: MCPRuntimeKey;
  toolName: string;
  arguments: Record<string, unknown>;
  operationId: string;
}): Promise<MCPCallToolResponseDto> {
  return invoke<MCPCallToolResponseDto>("mcp_runtime_call_tool", {
    key: params.key,
    toolName: params.toolName,
    arguments: params.arguments,
    operationId: params.operationId,
    ...(params.chatAdmission ? { chatAdmission: { ...params.chatAdmission, requestId: params.operationId } } : {}),
  });
}

/** Opens the explicit interaction host port. Closing its lease rejects pending requests. */
export async function mcpRuntimeOpenInteractionPort(
  onRequest: (request: McpInteractionRequest) => void,
): Promise<string> {
  if (isBrowserRuntimeBridgeEnabled()) {
    const { openBrowserRuntimeMcpInteractionPort } = await import('../browserRuntimeTransport');
    return openBrowserRuntimeMcpInteractionPort(onRequest);
  }
  const channel = new Channel<McpInteractionRequest>();
  channel.onmessage = onRequest;
  return invoke<string>("mcp_runtime_open_interaction_port", { channel });
}

export async function mcpRuntimeCloseInteractionPort(leaseId: string): Promise<void> {
  if (isBrowserRuntimeBridgeEnabled()) {
    const { closeBrowserRuntimeMcpInteractionPort } = await import('../browserRuntimeTransport');
    return closeBrowserRuntimeMcpInteractionPort(leaseId);
  }
  return invoke("mcp_runtime_close_interaction_port", { leaseId });
}

/** Lists opaque pending IDs for the active form host lease. */
export async function mcpRuntimeListPendingInteractions(leaseId: string): Promise<string[]> {
  return invoke<string[]>("mcp_runtime_list_pending_interactions", { leaseId });
}

export async function mcpRuntimeRespondToInteraction(
  leaseId: string,
  response: McpInteractionResponse,
): Promise<void> {
  return invoke("mcp_runtime_respond_to_interaction", { leaseId, response });
}

export async function mcpRuntimeCancelOperation(
  operationId: string,
): Promise<boolean> {
  return invoke<boolean>("mcp_runtime_cancel_operation", { operationId });
}

export type PrivateCallOutcome =
  | { kind: "completed"; choice: number | null }
  | { kind: "toolError" | "declined" | "expired" | "uncertain" };

export interface PrivateResultSelection {
  field: string;
  choices: string[];
}

export interface PrivateCallPrompt {
  id: string;
  destination: string;
  toolName: string;
  /** Header that carries the value; `authorization` means a Bearer token. */
  headerName: string;
}

export interface PrivateSecretField {
  name: string;
  secret: boolean;
}

export type PrivateDelivery = { kind: "bearer" } | { kind: "header"; name: string };

export async function mcpPrivateCall(params: {
  selector: MCPRuntimeSelector;
  toolName: string;
  arguments: Record<string, unknown>;
  resultSelection?: PrivateResultSelection;
  fields: PrivateSecretField[];
  delivery: PrivateDelivery;
  chatAdmission?: import("./chatAdmission").ChatToolAdmission;
}, receive: (prompt: PrivateCallPrompt) => void): Promise<PrivateCallOutcome> {
  const channel = new Channel<PrivateCallPrompt>();
  channel.onmessage = receive;
  return invokeNative("mcp_private_call", {
    ...params,
    ...(params.chatAdmission ? {
      chatAdmission: { ...params.chatAdmission, requestId: crypto.randomUUID() },
    } : {}),
    channel,
  });
}

/** Where one value is saved, as Rust resolved it from the configuration. */
/** Characters a saved value may hold, decided by how it is later sent. */
export type SecretValueRule = "text" | "header";

export type SecretStoreTarget = { field: string; rule: SecretValueRule; replaces: boolean } & (
  | { kind: "mcpEnv"; serverId: string; serverName: string | null; key: string; header: boolean }
  | { kind: "mcpOauthClient"; serverId: string; serverName: string | null }
);

export interface SecretStorePrompt {
  id: string;
  targets: SecretStoreTarget[];
}

/** The references a `store` destination accepts now, as Rust checks them before writing. */
export function secretRequestStorableRefs(conversationId?: string): Promise<string[]> {
  return invokeNative("secret_request_storable_refs", conversationId ? { conversationId } : {});
}

/** Saves the values typed in the private card under references the configuration declares. */
export async function secretRequestStore(params: {
  fields: PrivateSecretField[];
  /** One reference per field, in field order. */
  secretRefs: string[];
  chatAdmission?: import("./chatAdmission").ChatToolAdmission;
}, receive: (prompt: SecretStorePrompt) => void): Promise<PrivateCallOutcome> {
  const channel = new Channel<SecretStorePrompt>();
  channel.onmessage = receive;
  return invokeNative("secret_request_store", {
    ...params,
    ...(params.chatAdmission ? {
      chatAdmission: { ...params.chatAdmission, requestId: crypto.randomUUID() },
    } : {}),
    channel,
  });
}

export async function mcpPrivateReply(id: string, values: Record<string, string> | null): Promise<void> {
  // Values travel only over the desktop IPC, including in development.
  return invokeNative("mcp_private_reply", { id, values });
}
