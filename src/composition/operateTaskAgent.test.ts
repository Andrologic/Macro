import { expect, it, mock, spyOn } from 'bun:test';
import { useArchitectLaunchStore } from '../stores/useArchitectLaunchStore';
import { useProviderStore } from '../stores/useProviderStore';
import { localTaskControls, selectedTaskModel } from './operateTaskAgent';

it('keeps an existing Architect launch open when another version is confirmed', () => {
  const previous = useArchitectLaunchStore.getState().window;
  const version = { blueprintId: 'sample', number: 2 };
  try {
    useArchitectLaunchStore.getState().close();
    expect(localTaskControls.prepare(version)).toBe('prepared');
    expect(localTaskControls.prepare({ ...version, number: 3 })).toBe('changed');
    expect(useArchitectLaunchStore.getState().window?.version).toEqual(version);
  } finally {
    useArchitectLaunchStore.setState({ window: previous });
  }
});

it('checks the current selection before requesting provider credentials on each turn', async () => {
  const provider = { id: 'test', name: 'Test', providerType: 'test', baseUrl: 'https://example.invalid',
    isEnabled: true, isLocal: false, hasStoredApiKey: false };
  const model = { id: 'model', name: 'Model', provider_id: provider.id, isEnabled: false };
  const resolveProviderApiKey = mock(async () => undefined);
  const initial = useProviderStore.getState();
  const state = spyOn(useProviderStore, 'getState').mockReturnValue({
    ...initial, providerConfigs: [provider], modelsByProvider: { [provider.id]: [model] },
    selectedProviderId: provider.id, selectedModelId: model.id, resolveProviderApiKey,
  });
  try {
    await expect(selectedTaskModel()).rejects.toThrow('task_model_unavailable');
    expect(resolveProviderApiKey).not.toHaveBeenCalled();
    model.isEnabled = true;
    expect(await selectedTaskModel()).toMatchObject({ providerId: provider.id, modelId: model.id, baseUrl: provider.baseUrl });
    expect(resolveProviderApiKey).toHaveBeenCalledWith(provider.id);
    provider.isEnabled = false;
    await expect(selectedTaskModel()).rejects.toThrow('task_model_unavailable');
    expect(resolveProviderApiKey).toHaveBeenCalledTimes(1);
  } finally {
    state.mockRestore();
  }
});
