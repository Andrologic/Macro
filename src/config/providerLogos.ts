import { MACRO_AI_PROVIDER_ICON_PATH } from './macroAi';

// Monochrome marks from lobe-icons (MIT, public/licenses/lobe-icons-LICENSE.txt).
const logos = new Map([
  ['macro-ai', MACRO_AI_PROVIDER_ICON_PATH],
  ['chatgpt', '/providers/openai.svg'],
  ['anthropic', '/providers/claude.svg'],
  ['copilot', '/providers/githubcopilot.svg'],
  ['openai', '/providers/openai.svg'],
  ['openrouter', '/providers/openrouter.svg'],
  ['zai', '/providers/zai.svg'],
  ['minimax', '/providers/minimax.svg'],
  ['opencode-go', '/providers/opencode.svg'],
]);

export const providerLogo = (id: string) => logos.get(id);
