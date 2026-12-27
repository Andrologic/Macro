import { architectDraft, architectSendRevision, projectArchitectDesign } from './architectDesign';
import { desktopWorkspaceNavigation } from './desktopWorkspaceNavigation';
import { secretForms } from './secretForms';
export { secretForms } from './secretForms';
import { desktopConversationReflections } from './desktopConversationReflections';
import { desktopAttachmentFiles } from './desktopAttachmentFiles';
import { desktopMachineResources } from './desktopMachineResources';
import { desktopTransferModels, desktopConversationInteractions } from './desktopConversationInteractions';
import type { DesktopStorePorts } from './desktopStorePorts';
import { desktopTaskCompletionSource } from './desktopTaskCompletionSource';
import { pilotContentPolicy, dbGetAppSetting, dbCompareAndSwapAppSetting } from '../tauriIpc';
import { ContentHost, CONTENT_BUDGET } from './contentHost';
import { ConversationManager } from './conversationManager';
import { ConversationCaptures } from './conversationCaptures';
import { conversationCaptureStorage, desktopConversationCaptureSource, desktopConversationManagementSource } from './conversationCaptureSource';
import type { TextPolicy } from './conversationText';
import type { PilotKernel } from './kernel';

export interface DesktopContentOptions {
  configurationId: string; accountId: string; instanceId: string;
  signal: AbortSignal; kernel: PilotKernel; ports: DesktopStorePorts; transportSecrets(): Promise<string[]>;
}
export function createDesktopContentHost(options: DesktopContentOptions): ContentHost {
  const { configurationId, instanceId, accountId, signal } = options;
  const workspaceId = `workspace:${configurationId}`;
  let policy: TextPolicy = { revision: 'visible-1', secrets: [] };
  const key = `macroPilot:content-host:v2:${JSON.stringify([configurationId, instanceId, accountId])}`;
  const conversations = new ConversationCaptures({ instanceId, workspaceId, source: desktopConversationCaptureSource(options.ports),
      storage: conversationCaptureStorage(configurationId, instanceId), policy: () => policy, quotaBytes: CONTENT_BUDGET.conversations });
  const taskKey = `${key}:task-completion:1`;
  const managerKey = `${key}:conversation-management:1`;
  const managementSource = desktopConversationManagementSource(options.ports);
  const managementCaptures = new ConversationCaptures({ instanceId, workspaceId, source: managementSource,
    storage: conversationCaptureStorage(`${configurationId}:conversations-1`, instanceId), policy: () => policy, quotaBytes: 8 * 1024 * 1024 });
  const conversationManagement = new ConversationManager({ instanceId,
    architectRevision: async (id, revision) => architectSendRevision(await architectDraft(id, undefined, signal), revision),
    source: managementSource, captures: managementCaptures,
    storage: { load: async () => (await dbGetAppSetting(managerKey))?.value_json ?? null,
      compareAndSwap: async (previous, next) => (await dbCompareAndSwapAppSetting({ key: managerKey, expectedValueJson: previous, valueJson: next })).applied } });
  return new ContentHost({ accountId, instanceId, signal, conversations, conversationManagement,
    workspace: desktopWorkspaceNavigation(),
    architect: async (entry, policy, signal) => {
      const draft = await architectDraft(entry, undefined, signal);
      const design = projectArchitectDesign(entry, draft, policy);
      const id = entry.conversation_id;
      if (id && draft.conversationId === id && !entry.archived && !draft.archived && draft.storageState !== 'recovery') {
        const card = await conversationManagement.architectCard(id, policy);
        if (card) design.conversation = { id, revision: await architectSendRevision(draft, card.revision), attention: card.attention };
      }
      return design;
    },
    models: policy => desktopTransferModels(options.ports, policy),
    files: desktopAttachmentFiles({ instanceId, ports: options.ports, conversations: managementCaptures, signal, validateSendTarget: (ref, revision) => conversationManagement.validateSendTarget(ref, revision, policy) }),
    reflections: desktopConversationReflections({ instanceId,ports: options.ports,signal }),
    machines: desktopMachineResources(),
    interactions: { source: desktopConversationInteractions(instanceId, managementCaptures, options.ports, signal), storage: {
      load: async () => (await dbGetAppSetting(`${key}:interactions:1`))?.value_json ?? null,
      compareAndSwap: async (previous, next) => (await dbCompareAndSwapAppSetting({ key: `${key}:interactions:1`, expectedValueJson: previous, valueJson: next })).applied,
    } },
    taskCompletion: { source: desktopTaskCompletionSource(instanceId, conversations), storage: {
      load: async () => (await dbGetAppSetting(taskKey))?.value_json ?? null,
      compareAndSwap: async (previous, next) => (await dbCompareAndSwapAppSetting({ key: taskKey, expectedValueJson: previous, valueJson: next })).applied,
    } },
    storage: { load: async () => (await dbGetAppSetting(key))?.value_json ?? null,
      compareAndSwap: async (previous, next) => (await dbCompareAndSwapAppSetting({ key, expectedValueJson: previous, valueJson: next })).applied },
    policy: async () => {
      // The native boundary also rejects unsupported platforms before the
      // first v2 producer poll can advertise the complete content extension.
      const values = await pilotContentPolicy();
      policy = { revision: 'visible-1', secrets: secretForms([...values, ...await options.transportSecrets()]) };
      return policy;
    },
  });
}
