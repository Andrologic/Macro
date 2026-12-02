import * as tauriIpc from './tauriIpc';
import { toPlanLocatorKey } from './durableIdentity';

const JOURNAL_KEY = 'pendingArchitectPlanReplicaMutations:v1';
const QUARANTINE_KEY = 'pendingArchitectPlanReplicaMutationsQuarantine:v1';

export const encodeWorkspaceRoots = (roots: string[]): string =>
  roots.length ? JSON.stringify([...new Set(roots)].sort()) : '';

export const decodeWorkspaceRoots = (key: string): string[] => {
  if (!key.startsWith('[')) return key.split('|').filter(Boolean);
  try {
    const roots: unknown = JSON.parse(key);
    return Array.isArray(roots) && roots.every(root => typeof root === 'string' && root.length > 0) ? roots : [];
  } catch { return []; }
};

export interface ArchitectPlanMutationJournalEntry<TPayload = unknown> {
  id: string;
  workspaceKey: string;
  branchName: string;
  planId: string;
  goalArtifactScope?: { conversationId: string; goalId: string };
  operation: 'create' | 'update' | 'archive' | 'restore' | 'delete' | 'repair' | 'bind' | 'activate' | 'chat' | 'auto_heal' | 'orphan_cleanup' | 'artifacts';
  phase: 'prepared' | 'applying' | 'files_applied' | 'committing';
  payload: TPayload;
  createdAt: string;
  updatedAt: string;
  lastError?: string;
}

const isEntry = (value: unknown): value is ArchitectPlanMutationJournalEntry => {
  const entry = value as Partial<ArchitectPlanMutationJournalEntry>;
  return !!entry && typeof entry.id === 'string' && typeof entry.workspaceKey === 'string' && entry.workspaceKey.length > 0 && typeof entry.branchName === 'string' &&
    typeof entry.planId === 'string' &&
    (entry.goalArtifactScope === undefined || (entry.goalArtifactScope !== null &&
      entry.operation === 'artifacts' &&
      typeof entry.goalArtifactScope.conversationId === 'string' &&
      typeof entry.goalArtifactScope.goalId === 'string')) &&
    ['create', 'update', 'archive', 'restore', 'delete', 'repair', 'bind', 'activate', 'chat', 'auto_heal', 'orphan_cleanup', 'artifacts'].includes(entry.operation || '') &&
    ['prepared', 'applying', 'files_applied', 'committing'].includes(entry.phase || '') &&
    typeof entry.createdAt === 'string' && typeof entry.updatedAt === 'string' &&
    entry.payload !== undefined;
};

let tail = Promise.resolve();
const locked = async <T>(callback: () => Promise<T>): Promise<T> => {
  const previous = tail;
  let release!: () => void;
  tail = new Promise<void>((resolve) => { release = resolve; });
  await previous.catch(() => undefined);
  try { return await callback(); } finally { release(); }
};

type JournalTransport = Pick<typeof tauriIpc, 'isTauriAvailable' | 'dbGetAppSetting' | 'dbCompareAndSwapAppSetting'>;
const MAX_CAS_ATTEMPTS = 12;

export interface ArchitectPlanMutationJournalOptions {
  pilotOnly?: boolean;
}

const parseArray = (raw: string | null): unknown[] => {
  if (!raw) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { parsed = raw; }
  return Array.isArray(parsed) ? parsed : [parsed];
};

const updateSetting = async (
  key: string,
  update: (values: unknown[]) => unknown[],
  transport: JournalTransport,
): Promise<unknown[]> => {
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
    const expectedValueJson = (await transport.dbGetAppSetting(key))?.value_json ?? null;
    const next = update(parseArray(expectedValueJson));
    const result = await transport.dbCompareAndSwapAppSetting({
      key,
      expectedValueJson,
      valueJson: JSON.stringify(next),
    });
    if (result.applied) return next;
  }
  throw new Error(`Conflit persistant lors de la mise à jour atomique du réglage ${key}.`);
};

const appendQuarantine = async (entries: unknown[], reason: string, transport: JournalTransport): Promise<void> => {
  if (entries.length === 0) return;
  const quarantinedAt = new Date().toISOString();
  await updateSetting(QUARANTINE_KEY, (existing) => [
    ...existing,
    ...entries.map((entry) => ({ entry, quarantinedAt, reason })),
  ], transport);
};

const loadUnlocked = async (
  transport: JournalTransport,
  options?: ArchitectPlanMutationJournalOptions,
): Promise<ArchitectPlanMutationJournalEntry[]> => {
  if (!transport.isTauriAvailable()) return [];
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
    const expectedValueJson = (await transport.dbGetAppSetting(JOURNAL_KEY))?.value_json ?? null;
    const values = parseArray(expectedValueJson);
    const valid = values.filter(isEntry);
    const invalid = values.filter((entry) => !isEntry(entry));
    if (values.some((value) => {
      if (value === null || typeof value !== 'object') return false;
      const entry = value as { operation?: unknown; id?: unknown; payload?: unknown };
      const artifactIntent = entry.operation === 'artifacts' ||
        (typeof entry.id === 'string' && /^plan:v1:[^:]+:[^:]+:artifacts:/.test(entry.id)) ||
        (entry.payload !== null && typeof entry.payload === 'object' &&
          Object.prototype.hasOwnProperty.call(entry.payload, 'files'));
      return artifactIntent && (!isEntry(value) || value.operation !== 'artifacts');
    })) {
      // Preserve the blocking intent and its before-images even when the envelope
      // cannot be parsed. Quarantine alone would allow partially applied reviews.
      throw new Error('Invalid artifact recovery journal envelope.');
    }
    if (invalid.length === 0) return valid;

    if (options?.pilotOnly) {
      throw new Error('Le journal des mutations de plans contient une entrée invalide.');
    }

    await appendQuarantine(
      invalid,
      'Entrée de transaction de réplication invalide ; aucune mutation n’a été déduite depuis cette entrée.',
      transport,
    );
    const result = await transport.dbCompareAndSwapAppSetting({
      key: JOURNAL_KEY,
      expectedValueJson,
      valueJson: JSON.stringify(valid),
    });
    if (result.applied) return valid;
  }
  throw new Error('Conflit persistant lors de la normalisation du journal des mutations de plans.');
};

export const createArchitectPlanMutationId = (entry: Pick<ArchitectPlanMutationJournalEntry, 'branchName' | 'planId' | 'operation' | 'goalArtifactScope'>): string => {
  const owner = entry.goalArtifactScope
    ? `goal:v1:${encodeURIComponent(entry.branchName)}:${encodeURIComponent(entry.goalArtifactScope.conversationId)}:${encodeURIComponent(entry.goalArtifactScope.goalId)}`
    : toPlanLocatorKey(entry);
  return `${owner}:${entry.operation}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
};

export const loadArchitectPlanMutationJournal = async (
  transport: JournalTransport = tauriIpc,
  options?: ArchitectPlanMutationJournalOptions,
): Promise<ArchitectPlanMutationJournalEntry[]> =>
  locked(() => loadUnlocked(transport, options));

export const upsertArchitectPlanMutationJournal = async (
  entry: ArchitectPlanMutationJournalEntry,
  transport: JournalTransport = tauriIpc,
  options?: ArchitectPlanMutationJournalOptions,
): Promise<void> =>
  locked(async () => {
    if (!transport.isTauriAvailable()) return;
    if (!options?.pilotOnly) await loadUnlocked(transport);
    await updateSetting(JOURNAL_KEY, (values) => [
      ...values.filter((candidate) => !isEntry(candidate) || candidate.id !== entry.id),
      entry,
    ], transport);
  });

export const removeArchitectPlanMutationJournal = async (
  id: string,
  transport: JournalTransport = tauriIpc,
  options?: ArchitectPlanMutationJournalOptions,
): Promise<void> =>
  locked(async () => {
    if (!transport.isTauriAvailable()) return;
    if (!options?.pilotOnly) await loadUnlocked(transport);
    await updateSetting(JOURNAL_KEY, (values) => values.filter((entry) => !isEntry(entry) || entry.id !== id), transport);
  });

export const quarantineArchitectPlanMutationJournal = async (
  entry: ArchitectPlanMutationJournalEntry,
  reason: string,
  transport: JournalTransport = tauriIpc,
): Promise<void> => locked(async () => {
  if (!transport.isTauriAvailable()) return;
  await appendQuarantine([entry], reason, transport);
  await loadUnlocked(transport);
  await updateSetting(JOURNAL_KEY, (values) => values.filter((candidate) => !isEntry(candidate) || candidate.id !== entry.id), transport);
});
