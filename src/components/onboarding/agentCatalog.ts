import { MACRO_AI_PROVIDER_ICON_PATH, isMacroAiProvider } from '../../config/macroAi';
import { providerHasUsableCredentials } from '../../services/providerCredentials';
import type { ProviderConfig } from '../../types';

export interface AgentIdentity {
  /** Shown instead of the provider name, when people know the AI by another one. */
  name?: string;
  /** Monochrome logo, drawn in white on `tile`. */
  logo?: string;
  tile?: string;
  /** Page where the service gives its API keys. */
  keyUrl?: string;
}

// Logos come from lobe-icons (MIT, see public/licenses/lobe-icons-LICENSE.txt).
// The order is the one of the gallery.
const AGENTS: Record<string, AgentIdentity> = {
  'macro-ai': { logo: MACRO_AI_PROVIDER_ICON_PATH, tile: '#3f3f46' },
  chatgpt: { logo: '/providers/openai.svg', tile: '#0f8f70' },
  anthropic: { name: 'Claude', logo: '/providers/claude.svg', tile: '#d06a48', keyUrl: 'https://platform.claude.com/settings/keys' },
  copilot: { logo: '/providers/githubcopilot.svg', tile: '#7a4fd0' },
  openai: { logo: '/providers/openai.svg', tile: '#18181b', keyUrl: 'https://platform.openai.com/api-keys' },
  openrouter: { logo: '/providers/openrouter.svg', tile: '#5b5fe0', keyUrl: 'https://openrouter.ai/settings/keys' },
  zai: { logo: '/providers/zai.svg', tile: '#2563eb', keyUrl: 'https://z.ai/manage-apikey/apikey-list' },
  minimax: { logo: '/providers/minimax.svg', tile: 'linear-gradient(120deg, #d6246e, #f0553a)', keyUrl: 'https://platform.minimax.io/user-center/basic-information/interface-key' },
  'opencode-go': { logo: '/providers/opencode.svg', tile: '#3f3f46', keyUrl: 'https://opencode.ai/auth' },
};
const ORDER = Object.keys(AGENTS);
// Two rows of four. The settings hold the complete list.
const SHOWN = 8;

export const agentIdentity = (provider: ProviderConfig): Required<Pick<AgentIdentity, 'name'>> & AgentIdentity => {
  const known = AGENTS[provider.id] ?? {};
  // A provider renamed by the user keeps that name.
  return { ...known, name: known.name && provider.name === 'Anthropic' ? known.name : provider.name };
};

/** The usual AIs, plus every connected one. Local servers are set up in the settings: they count as usable before anything runs. */
export const listAgents = (providers: ProviderConfig[]): ProviderConfig[] => {
  const rank = (provider: ProviderConfig) => {
    const index = ORDER.indexOf(provider.id);
    return index < 0 ? ORDER.length : index;
  };
  const candidates = providers
    .filter((item) => !item.isLocal && (!isMacroAiProvider(item.id) || providerHasUsableCredentials(item)))
    .sort((a, b) => rank(a) - rank(b));
  let free = SHOWN - candidates.filter(providerHasUsableCredentials).length;
  return candidates.filter((item) => providerHasUsableCredentials(item) || free-- > 0);
};
