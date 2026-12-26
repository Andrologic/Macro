import { getDesktopPlatform } from '../../../utils/desktopPlatform';

export type SkillRoot = { sourceType?: 'local'; path: string; enabled?: boolean; priority?: number };
export type SkillDestination = { scope: 'user' | 'project'; path: string };
export type SkillsConfig = {
  conventionalRoots?: Partial<Record<'agents' | 'codex' | 'opencode' | 'claude', boolean>>;
  roots?: Record<string, SkillRoot>;
  installDestinations?: Record<string, SkillDestination>;
  defaultGlobalDestination?: string | null;
  defaultProjectDestination?: string | null;
};

export type SkillFolder =
  | { kind: 'roots'; id: string; path: string; priority: number; suggestedId?: string }
  | { kind: 'installDestinations'; id: string; path: string };

// Keep in sync with global_skill_search_roots in the desktop backend.
export const skillSourcePaths = {
  agents: ['~/.agents/skills'],
  codex: ['~/.codex/skills'],
  opencode: ['~/.config/opencode/skills', '~/.config/opencode/skill', '~/.opencode/skills', '~/.opencode/skill'],
  claude: ['~/.claude/skills'],
};

export const reservedSkillSource = (id: string) =>
  Object.hasOwn(skillSourcePaths, id) || /^opencode-(config-)?skills?$/.test(id);

export const normalizeSkillFolder = (path: string) =>
  path.startsWith('~/') ? '${home}/' + path.slice(2) : path;

export const validUserSkillFolder = (path: string, windows = getDesktopPlatform() === 'windows') => {
  const normalized = normalizeSkillFolder(path.trim());
  if (!normalized || normalized.includes('\0')) return false;
  if (/^\$\{(home|configDir)\}(?:[/\\]|$)/.test(normalized)) {
    return !normalized.slice(1).includes('${');
  }
  if (normalized.includes('${')) return false;
  return windows ? /^(?:[a-z]:[/\\]|[/\\]{2}[^/\\]+[/\\][^/\\]+)/i.test(normalized) : normalized.startsWith('/');
};

export const userDestinations = (config: SkillsConfig) =>
  Object.entries(config.installDestinations ?? {}).filter(([, value]) => value.scope === 'user');

export const displaySkillFolder = (path: string) =>
  path.startsWith('${home}/') ? '~/' + path.slice('${home}/'.length) : path;

export const isBuiltInDestination = (id: string) => id === 'global-default' || id === 'project-default';
