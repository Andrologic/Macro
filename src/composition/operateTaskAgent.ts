import type { LocalTaskControls } from '../services/operateAgent/local';
import type { Model } from '../services/operateAgent/turn';
import { operateRunKey } from '../services/operateInboxModel';
import { useArchitectLaunchStore } from '../stores/useArchitectLaunchStore';
import { controlOperateRun, terminateOperateRun } from '../stores/useOperateInboxStore';
import { useProviderStore } from '../stores/useProviderStore';

export const localTaskControls: LocalTaskControls = {
  prepare(version) {
    const store = useArchitectLaunchStore.getState();
    if (store.window) return 'changed';
    store.open(version);
    return 'prepared';
  },
  stop(target) {
    const key = operateRunKey({ scope: target.scope, location: { kind: 'local' } });
    return terminateOperateRun({ ...target, key, canTerminate: true });
  },
  control: controlOperateRun,
};

export async function selectedTaskModel(): Promise<Model> {
  const state = useProviderStore.getState();
  const { selectedProviderId: providerId, selectedModelId: modelId } = state;
  const config = state.providerConfigs.find(item => item.id === providerId && item.isEnabled);
  if (!providerId || !modelId || !config || !state.modelsByProvider[providerId]?.some(item => item.id === modelId && item.isEnabled !== false))
    throw new Error('task_model_unavailable');
  const apiKey = await state.resolveProviderApiKey(providerId);
  return { providerId, modelId, providerType: config.providerType, baseUrl: config.baseUrl, apiKey };
}
