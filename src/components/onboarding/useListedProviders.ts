import { useMemo } from 'react';
import { isLinkedProviderType, providerHasUsableCredentials } from '../../services/providerCredentials';
import { useProviderStore } from '../../stores/useProviderStore';
import type { ProviderConfig } from '../../types';

// The settings hold the complete list: the setup only shows the usual choices.
const LISTED_PROVIDERS = 5;

/** The providers the setup lists, in order; the rows and the connections diagram both read this. */
export const listProviders = (configs: ProviderConfig[]): ProviderConfig[] =>
  configs
    .filter((provider) => !provider.isLocal)
    .sort((a, b) => Number(isLinkedProviderType(b.providerType)) - Number(isLinkedProviderType(a.providerType)))
    .filter((provider, index) => index < LISTED_PROVIDERS || providerHasUsableCredentials(provider));

export const useListedProviders = () => {
  const configs = useProviderStore((state) => state.providerConfigs);
  return useMemo(() => listProviders(configs), [configs]);
};
