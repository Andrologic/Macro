import type { ConfigSnapshot } from '../types/generated/config';
import { configurationGetSnapshot } from './configurationClient';
const TASK_PROJECT_COMMANDS_VERSION = 3;

export interface TaskProjectCommandEntry {
  projectId: string | null;
  projectName: string;
  projectPath: string;
  command: string;
  worktreeSetupCommand: string;
  openTerminalOnRun: boolean;
  updatedAt: string;
}

export interface TaskProjectCommandRegistry {
  version: number;
  commandsByProjectPath: Record<string, TaskProjectCommandEntry>;
}

const defaultRegistry = (): TaskProjectCommandRegistry => ({
  version: TASK_PROJECT_COMMANDS_VERSION,
  commandsByProjectPath: {},
});

export const normalizeTaskProjectCommandPath = (value: string): string =>
  value.trim().replace(/\\/g, '/').replace(/\/+$/, '');

const toNowIso = (): string => new Date().toISOString();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const normalizeEntry = (
  key: string,
  value: Partial<TaskProjectCommandEntry> | null | undefined
): TaskProjectCommandEntry | null => {
  const projectPath = normalizeTaskProjectCommandPath(value?.projectPath || key);
  const command = typeof value?.command === 'string' ? value.command.trim() : '';
  const worktreeSetupCommand =
    typeof value?.worktreeSetupCommand === 'string'
      ? value.worktreeSetupCommand.trim()
      : '';
  if (!projectPath || (!command && !worktreeSetupCommand)) {
    return null;
  }

  return {
    projectId: typeof value?.projectId === 'string' ? value.projectId : null,
    projectName: typeof value?.projectName === 'string' ? value.projectName : '',
    projectPath,
    command,
    worktreeSetupCommand,
    openTerminalOnRun:
      typeof value?.openTerminalOnRun === 'boolean' ? value.openTerminalOnRun : true,
    updatedAt: typeof value?.updatedAt === 'string' ? value.updatedAt : toNowIso(),
  };
};

const normalizeRegistry = (value: unknown): TaskProjectCommandRegistry => {
  if (!isRecord(value) || !isRecord(value.commandsByProjectPath)) {
    return defaultRegistry();
  }

  const commandsByProjectPath = Object.entries(value.commandsByProjectPath).reduce<
    Record<string, TaskProjectCommandEntry>
  >((acc, [key, entry]) => {
    const normalized = normalizeEntry(key, isRecord(entry) ? entry : null);
    if (!normalized) {
      return acc;
    }
    acc[normalized.projectPath] = normalized;
    return acc;
  }, {});

  return {
    version: TASK_PROJECT_COMMANDS_VERSION,
    commandsByProjectPath,
  };
};

interface ToolsProjectCommandsDocument extends Record<string, unknown> {
  projectCommands?: Record<string, TaskProjectCommandEntry>;
}

const normalizeProjectIds = (projectIds: readonly string[]): string[] =>
  Array.from(new Set(projectIds.map((projectId) => projectId.trim()).filter(Boolean))).sort();

export const resolveTaskProjectCommandRegistry = (
  snapshot: ConfigSnapshot,
  projectIds: readonly string[],
): TaskProjectCommandRegistry => {
  const commandsByProjectPath: Record<string, TaskProjectCommandEntry> = {};
  for (const projectId of normalizeProjectIds(projectIds)) {
    const projectEffective = snapshot.projectEffective[projectId];
    if (!projectEffective) continue;
    const tools = isRecord(projectEffective.tools) ? projectEffective.tools : {};
    const document = tools as ToolsProjectCommandsDocument;
    const projectRegistry = normalizeRegistry({
      version: TASK_PROJECT_COMMANDS_VERSION,
      commandsByProjectPath: document.projectCommands ?? {},
    });
    for (const [projectPath, command] of Object.entries(projectRegistry.commandsByProjectPath)) {
      if (command.projectId === projectId) commandsByProjectPath[projectPath] = command;
    }
  }
  return { version: TASK_PROJECT_COMMANDS_VERSION, commandsByProjectPath };
};

export const loadTaskProjectCommandRegistry = async (
  projectIds: readonly string[],
  snapshotLoader: (projectIds: string[]) => Promise<ConfigSnapshot> = configurationGetSnapshot,
): Promise<TaskProjectCommandRegistry> => {
  const normalizedProjectIds = normalizeProjectIds(projectIds);
  if (normalizedProjectIds.length === 0) return defaultRegistry();
  const snapshot = await snapshotLoader(normalizedProjectIds);
  return resolveTaskProjectCommandRegistry(snapshot, normalizedProjectIds);
};

export const getTaskProjectCommand = (
  registry: TaskProjectCommandRegistry,
  projectPath: string | null | undefined
): TaskProjectCommandEntry | null => {
  const normalizedPath = normalizeTaskProjectCommandPath(projectPath || '');
  if (!normalizedPath) {
    return null;
  }

  return registry.commandsByProjectPath[normalizedPath] || null;
};
