import type { ServiceProvider } from './contracts/serviceProvider';
import {
  getServiceRuntime,
  setRemoteRuntimeCapabilityOverrides as applyRemoteRuntimeCapabilityOverrides,
  type ServiceProviderName,
} from './serviceRuntime';

export {
  createRemoteUnsupportedInRemoteModeError,
  REMOTE_UNSUPPORTED_IN_REMOTE_MODE,
  getServiceRuntime,
  getServiceRuntimeCapabilities,
  isRemoteServiceRuntime,
  resolveServiceRuntime,
  resolveServiceRuntimeCapabilities,
  clearRemoteRuntimeCapabilityOverrides,
  setRemoteRuntimeCapabilityOverrides,
} from './serviceRuntime';
export type {
  DataProvider,
  ResolvedServiceRuntime,
  ServiceProviderName,
  ServiceRuntimeCapabilities,
  ServiceTransport,
} from './serviceRuntime';

type ServiceProviderModule = {
  provider: ServiceProvider;
};

let providerPromise: Promise<ServiceProvider> | null = null;

const loadServiceProviderModule = async (
  targetProvider: ServiceProviderName
): Promise<ServiceProviderModule> => {
  if (targetProvider === 'remote') {
    return import('./providers/remote');
  }

  return import('./providers/ipc');
};

const getServiceProvider = async (): Promise<ServiceProvider> => {
  if (!providerPromise) {
    const runtime = getServiceRuntime();
    providerPromise = loadServiceProviderModule(runtime.effectiveProvider).then(
      (module) => module.provider
    );
  }

  return providerPromise;
};

const callProviderMethod = async <MethodName extends keyof ServiceProvider>(
  methodName: MethodName,
  ...args: Parameters<ServiceProvider[MethodName]>
): Promise<Awaited<ReturnType<ServiceProvider[MethodName]>>> => {
  const provider = await getServiceProvider();
  const method = provider[methodName] as (
    ...methodArgs: Parameters<ServiceProvider[MethodName]>
  ) => ReturnType<ServiceProvider[MethodName]>;
  const result = await method(...args);
  return result as Awaited<ReturnType<ServiceProvider[MethodName]>>;
};

export const services = {
  getAppBootstrap: async () => {
    const bootstrap = await callProviderMethod('getAppBootstrap');
    applyRemoteRuntimeCapabilityOverrides(
      bootstrap.runtimeCapabilities ?? bootstrap.capabilities ?? null
    );
    return bootstrap;
  },
  listConversations: () => callProviderMethod('listConversations'),
  listMessages: (conversationId?: string) => callProviderMethod('listMessages', conversationId),
  listProviders: () => callProviderMethod('listProviders'),
  listModels: (providerId?: string) => callProviderMethod('listModels', providerId),
  sendChat: (request: Parameters<ServiceProvider['sendChat']>[0]) =>
    callProviderMethod('sendChat', request),
  createProject: (data: Parameters<ServiceProvider['createProject']>[0]) =>
    callProviderMethod('createProject', data),
  importGitRepo: (data: Parameters<ServiceProvider['importGitRepo']>[0]) =>
    callProviderMethod('importGitRepo', data),
  createNewProjectRepo: (
    data: Parameters<ServiceProvider['createNewProjectRepo']>[0]
  ) => callProviderMethod('createNewProjectRepo', data),
  cancelProjectOperation: (requestId: string) =>
    callProviderMethod('cancelProjectOperation', requestId),
  renameProjectGroup: (data: Parameters<ServiceProvider['renameProjectGroup']>[0]) =>
    callProviderMethod('renameProjectGroup', data),
  createProjectGroup: (data: Parameters<ServiceProvider['createProjectGroup']>[0]) =>
    callProviderMethod('createProjectGroup', data),
  moveProjectToGroup: (data: Parameters<ServiceProvider['moveProjectToGroup']>[0]) =>
    callProviderMethod('moveProjectToGroup', data),
  renameProject: (data: Parameters<ServiceProvider['renameProject']>[0]) =>
    callProviderMethod('renameProject', data),
  archiveProjectGroup: (data: Parameters<ServiceProvider['archiveProjectGroup']>[0]) =>
    callProviderMethod('archiveProjectGroup', data),
  archiveProject: (data: Parameters<ServiceProvider['archiveProject']>[0]) =>
    callProviderMethod('archiveProject', data),
  restoreProjectGroup: (data: Parameters<ServiceProvider['restoreProjectGroup']>[0]) =>
    callProviderMethod('restoreProjectGroup', data),
  restoreProject: (data: Parameters<ServiceProvider['restoreProject']>[0]) =>
    callProviderMethod('restoreProject', data),
  removeProjectGroup: (data: Parameters<ServiceProvider['removeProjectGroup']>[0]) =>
    callProviderMethod('removeProjectGroup', data),
  removeProject: (data: Parameters<ServiceProvider['removeProject']>[0]) =>
    callProviderMethod('removeProject', data),
  debugResetProject: (data: Parameters<ServiceProvider['debugResetProject']>[0]) =>
    callProviderMethod('debugResetProject', data),
  closeProject: (data: Parameters<ServiceProvider['closeProject']>[0]) =>
    callProviderMethod('closeProject', data),
  getToolSettings: () => callProviderMethod('getToolSettings'),
  updateToolSettings: (settings: Parameters<ServiceProvider['updateToolSettings']>[0]) =>
    callProviderMethod('updateToolSettings', settings),
  getMCPServerSettings: () => callProviderMethod('getMCPServerSettings'),
  updateMCPServerSettings: (settings: Parameters<ServiceProvider['updateMCPServerSettings']>[0]) =>
    callProviderMethod('updateMCPServerSettings', settings),
  mcpRuntimeGetSnapshot: () => callProviderMethod('mcpRuntimeGetSnapshot'),
  mcpRuntimeConnect: (key: Parameters<ServiceProvider['mcpRuntimeConnect']>[0]) =>
    callProviderMethod('mcpRuntimeConnect', key),
  mcpStoreOAuthClientSecret: (
    data: Parameters<ServiceProvider['mcpStoreOAuthClientSecret']>[0]
  ) => callProviderMethod('mcpStoreOAuthClientSecret', data),
  mcpDeleteOAuthClientSecret: (
    serverId: Parameters<ServiceProvider['mcpDeleteOAuthClientSecret']>[0]
  ) => callProviderMethod('mcpDeleteOAuthClientSecret', serverId),
  mcpOAuthAuthorize: (selector: Parameters<ServiceProvider['mcpOAuthAuthorize']>[0]) =>
    callProviderMethod('mcpOAuthAuthorize', selector),
  mcpOAuthLogout: (selector: Parameters<ServiceProvider['mcpOAuthLogout']>[0]) =>
    callProviderMethod('mcpOAuthLogout', selector),
  mcpRuntimeDisconnect: (key: Parameters<ServiceProvider['mcpRuntimeDisconnect']>[0]) =>
    callProviderMethod('mcpRuntimeDisconnect', key),
  mcpRuntimeRefreshCatalog: (key: Parameters<ServiceProvider['mcpRuntimeRefreshCatalog']>[0]) =>
    callProviderMethod('mcpRuntimeRefreshCatalog', key),
  mcpRuntimeCallTool: (data: Parameters<ServiceProvider['mcpRuntimeCallTool']>[0]) =>
    callProviderMethod('mcpRuntimeCallTool', data),
  mcpRuntimeCancelOperation: (operationId: string) =>
    callProviderMethod('mcpRuntimeCancelOperation', operationId),
  listSkills: (data?: Parameters<ServiceProvider['listSkills']>[0]) =>
    callProviderMethod('listSkills', data),
  getSkill: (data: Parameters<ServiceProvider['getSkill']>[0]) =>
    callProviderMethod('getSkill', data),
  installSkillFromLocalPath: (data: Parameters<ServiceProvider['installSkillFromLocalPath']>[0]) =>
    callProviderMethod('installSkillFromLocalPath', data),
  createSkillTemplate: (data: Parameters<ServiceProvider['createSkillTemplate']>[0]) =>
    callProviderMethod('createSkillTemplate', data),
  openSkillLocation: (data: Parameters<ServiceProvider['openSkillLocation']>[0]) =>
    callProviderMethod('openSkillLocation', data),
  readSkillResource: (data: Parameters<ServiceProvider['readSkillResource']>[0]) =>
    callProviderMethod('readSkillResource', data),
  runSkillScript: (data: Parameters<ServiceProvider['runSkillScript']>[0]) =>
    callProviderMethod('runSkillScript', data),
};

export type Services = typeof services;
