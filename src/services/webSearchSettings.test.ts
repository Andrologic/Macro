import { afterEach, expect, it, spyOn } from 'bun:test';
import * as configDocuments from './configDocuments';
import * as tauriIpc from './tauriIpc';
import {
  getWebSearchSettings,
  refreshWebSearchSettings,
  resetWebSearchSettingsCacheForTests,
} from './webSearchSettings';

const spies: { mockRestore(): void }[] = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  resetWebSearchSettingsCacheForTests();
});

function vault(statuses: Record<'tavily' | 'brave', boolean | 'locked'>) {
  spies.push(
    spyOn(configDocuments, 'getEffectiveConfigDocument').mockResolvedValue({
      webSearch: { enabled: true, provider: 'tavily' },
    } as never),
    spyOn(tauriIpc, 'isTauriAvailable').mockReturnValue(true),
    spyOn(tauriIpc, 'webSearchGetSecretStatus').mockImplementation(async provider => {
      const status = statuses[provider];
      if (status === 'locked') throw new Error('Secret store is unavailable.');
      return { provider, hasSecret: status, secretRef: `macro-secret://web-search/${provider}` };
    }),
  );
}

it('stops trusting a key the vault can no longer read', async () => {
  vault({ tavily: true, brave: true });
  await refreshWebSearchSettings();
  expect(getWebSearchSettings()).toMatchObject({ hasTavilySecret: true, hasBraveSecret: true });

  for (const spy of spies.splice(0)) spy.mockRestore();
  vault({ tavily: 'locked', brave: true });
  await refreshWebSearchSettings();
  expect(getWebSearchSettings()).toMatchObject({ hasTavilySecret: false, hasBraveSecret: true });
});
