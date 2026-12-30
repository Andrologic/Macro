import { invoke, isBrowserRuntimeBridgeEnabled } from '../tauriRuntimeBridge';
import { PilotClientError } from '../macroPilot/clientError';

export async function pilotDeviceName(): Promise<string> {
  return invoke('pilot_device_name');
}

export type PilotSecretKind = 'session_token' | 'instance_key' | 'claim_secret' | 'poll_secret' | 'server_device_key' | 'server_binding';
export interface PilotSecretScope {
  configuration_id: string;
  relay_origin: string;
  kind: PilotSecretKind;
  resource_id: string;
}
export type PilotSecretError = 'invalid_scope' | 'invalid_secret' | 'intervention_required' | 'cancelled' | 'vault_unavailable' | 'context_changed' | 'suspended' | 'integrity_failed';
export type PilotVaultStatus = 'ready' | 'intervention_required' | 'cancelled' | 'vault_unavailable' | 'suspended';
export interface PilotVaultContext {
  configuration_id: string;
  relay_origin: string;
  owner_id: string;
}
export interface PilotVaultLease { generation: string; status: PilotVaultStatus }

function requireNativePilotVault(): void {
  if (typeof window === 'undefined' || isBrowserRuntimeBridgeEnabled() ||
      typeof (window as Window & { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__?.invoke !== 'function') {
    throw new PilotClientError('native_desktop_required');
  }
}
export async function pilotVaultActivate(context: PilotVaultContext, generation?: string): Promise<PilotVaultLease> {
  requireNativePilotVault(); return invoke('pilot_vault_activate', { context, generation });
}
export async function pilotVaultInvalidate(generation: string): Promise<PilotVaultLease> {
  requireNativePilotVault(); return invoke('pilot_vault_invalidate', { generation });
}
export async function pilotVaultResume(scopes: PilotSecretScope[], generation: string): Promise<PilotVaultLease> {
  requireNativePilotVault(); return invoke('pilot_vault_resume', { scopes, generation });
}
export async function pilotVaultSubscribe(listener: (state: PilotVaultLease) => void): Promise<() => void> {
  requireNativePilotVault();
  const { listen } = await import('@tauri-apps/api/event');
  return listen<PilotVaultLease>('pilot-vault-state', event => listener(event.payload));
}
export async function pilotSecretRead(scope: PilotSecretScope, generation?: string): Promise<string | null> {
  requireNativePilotVault(); return invoke('pilot_secret_read', { scope, generation });
}
export async function pilotSecretWrite(scope: PilotSecretScope, secret: string, generation?: string): Promise<void> {
  requireNativePilotVault(); return invoke('pilot_secret_write', { scope, secret, generation });
}
export async function pilotSecretDelete(scope: PilotSecretScope, generation?: string): Promise<void> {
  requireNativePilotVault(); return invoke('pilot_secret_delete', { scope, generation });
}
/** Sealing for personal servers. The private key stays native: only the public
 * key, envelopes and opened messages cross this boundary. */
export async function macroServerDeviceKey(scope: PilotSecretScope, generation: string, create: boolean): Promise<string | null> {
  requireNativePilotVault(); return invoke('macro_server_device_key', { scope, generation, create });
}
export interface MacroServerSealInput { recipientPublicKey: string; associatedData: string; message: string }
export async function macroServerSeal(scope: PilotSecretScope, generation: string, input: MacroServerSealInput): Promise<{ encapsulatedKey: string; ciphertext: string }> {
  requireNativePilotVault(); return invoke('macro_server_seal', { scope, generation, input });
}
export interface MacroServerOpenInput { senderPublicKey: string; encapsulatedKey: string; associatedData: string; ciphertext: string }
export async function macroServerOpen(scope: PilotSecretScope, generation: string, input: MacroServerOpenInput): Promise<string> {
  requireNativePilotVault(); return invoke('macro_server_open', { scope, generation, input });
}
export async function pilotContentPolicy(): Promise<string[]> {
  return invoke('pilot_content_policy');
}
export interface PilotToolTraceMetadata {
  message_id: string; trace_index: number; tool_call_id: string; tool_name: string;
  status: 'running' | 'pending_approval' | 'denied' | 'done'; has_detail: boolean; detail_bytes: number;
}
function pilotToolTraceError(error: unknown): never {
  const message = typeof error === 'string' ? error : error && typeof error === 'object' && 'message' in error ? error.message : undefined;
  const codes = ['not_found', 'content_unavailable', 'resource_limit', 'stale_revision'];
  throw new Error(typeof message === 'string' && codes.includes(message) ? message : 'unavailable');
}
export async function pilotToolTracesList(conversationId: string): Promise<{ revision: number; traces: PilotToolTraceMetadata[] }> {
  return invoke<{ revision: number; traces: PilotToolTraceMetadata[] }>('pilot_tool_traces_list', { conversationId }).catch(pilotToolTraceError);
}
export async function pilotToolTraceRead(params: { conversationId: string; messageId: string; traceIndex: number; expectedRevision: number }): Promise<{ revision: number; detail: string }> {
  return invoke<{ revision: number; detail: string }>('pilot_tool_trace_read', params).catch(pilotToolTraceError);
}

/** Identifiers are intent, never authentication facts. Secrets stay native. */
export interface ConnectTransferConnection {
  context: PilotVaultContext;
  generation: string;
  instanceCreationId: string;
  accountId: string;
  deviceId: string;
  instanceId: string;
  capabilities: string[];
}
export interface ConnectTransferSendInput {
  connection: ConnectTransferConnection;
  targetInstanceId: string;
  conversationId: string;
  runtime: string;
  inspectionHandle: string;
  providerId: string;
  modelId: string;
}
export interface ConnectTransferReceiveInput {
  connection: ConnectTransferConnection;
}
export async function connectTransferSend(input: ConnectTransferSendInput): Promise<string> {
  requireNativePilotVault();
  return invoke('connect_transfer_send', { input });
}
export async function connectTransferReceive(input: ConnectTransferReceiveInput): Promise<string> {
  requireNativePilotVault();
  return invoke('connect_transfer_receive', { input });
}

/** Settles source attempts left frozen by an interrupted process or a lost
 * reply; resolves with the conversations reopened. */
export async function connectTransferReconcile(input: ConnectTransferReceiveInput): Promise<string[]> {
  requireNativePilotVault();
  return invoke('connect_transfer_reconcile', { input });
}

export async function connectTransferInterruptIdle(): Promise<void> {
  requireNativePilotVault();
  return invoke('connect_transfer_interrupt_idle');
}
