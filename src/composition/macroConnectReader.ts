import type { MacroPilotNativeClient } from '../services/macroPilot/nativeClient';
import { PilotClientError } from '../services/macroPilot/clientError';
import type { ConsumerReaderPorts } from '../services/macroPilot/consumerReader';
import { createMacroConnectConsumer, connectReaderLimits, connectReaderRetry } from './macroConnectConsumer';

/** Recreate the reader even when credentials rotate inside the same session. */
export function macroConnectReaderScope(native: MacroPilotNativeClient): string | null {
  try {
    const { key, credentialGeneration } = native.consumerTransport().context();
    return JSON.stringify([key, credentialGeneration, native.getState().instance?.ref.instance_id]);
  } catch {
    return null;
  }
}

/** Bound to the current workspace session. No producer, singleton, vault or HTTP work at import. */
export function macroConnectReaderPorts(native: MacroPilotNativeClient): ConsumerReaderPorts {
  const transport = native.consumerTransport();
  const opened = transport.context();
  const context = () => { const current = transport.context(); if (current.key !== opened.key || current.credentialGeneration !== opened.credentialGeneration) throw new PilotClientError('context_changed'); return current; };
  return { outbox: transport.chatOutbox?.(opened), createOwner: () => { context(); return createMacroConnectConsumer(native, connectReaderLimits, connectReaderRetry); },
    context, subscribe: transport.subscribe, localInstanceId: native.getState().instance?.ref.instance_id };
}
