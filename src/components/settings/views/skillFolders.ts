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
  | { kind: 'roots'; id: string; path: string; priority: number }
  | { kind: 'installDestinations'; id: string; path: string; scope: 'user' | 'project' };

export const displaySkillFolder = (path: string) =>
  path.startsWith('${home}/') ? '~/' + path.slice('${home}/'.length) : path;

export const isBuiltInDestination = (id: string) => id === 'global-default' || id === 'project-default';
