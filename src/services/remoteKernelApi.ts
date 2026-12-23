import type { AppMode } from '../types';
import { isRemoteServiceRuntime } from './serviceRuntime';
import { remoteRequest, resolveRemoteConfig } from './providers/remoteHttp';

interface RemoteToolModePolicy {
  allowed_tool_ids: string[];
  enforce_macro_only_writes: boolean;
  capabilities?: string[];
}

const invalidResponse = (endpoint: string, response: unknown): never => {
  throw {
    code: 'REMOTE_INVALID_RESPONSE',
    message: `Remote ${endpoint} response did not match its contract`,
    details: response,
  };
};

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string');

export const canUseRemoteKernel = (): boolean => {
  try {
    return isRemoteServiceRuntime() && resolveRemoteConfig() !== null;
  } catch {
    return false;
  }
};

export const getRemoteToolModePolicy = async (
  mode: AppMode,
  projectId?: string,
  signal?: AbortSignal,
): Promise<RemoteToolModePolicy> => {
  const query = [
    `mode=${encodeURIComponent(mode)}`,
    ...(projectId ? [`projectId=${encodeURIComponent(projectId)}`] : []),
  ].join('&');
  const response = await remoteRequest<unknown>(`/tools/mode-policy?${query}`, {
    method: 'GET',
    signal,
  });
  if (!response || typeof response !== 'object') {
    return invalidResponse('mode policy', response);
  }
  const value = response as Record<string, unknown>;
  if (
    !isStringArray(value.allowed_tool_ids) ||
    typeof value.enforce_macro_only_writes !== 'boolean' ||
    (value.capabilities !== undefined && !isStringArray(value.capabilities))
  ) {
    return invalidResponse('mode policy', response);
  }
  return {
    allowed_tool_ids: value.allowed_tool_ids,
    enforce_macro_only_writes: value.enforce_macro_only_writes,
    ...(value.capabilities === undefined ? {} : { capabilities: value.capabilities }),
  };
};
