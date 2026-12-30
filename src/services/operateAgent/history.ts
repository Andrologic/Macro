import type { RevocationStorage } from '../operateRevocationJournal';

export interface Exchange {
  question: string;
  answer: string;
  runId?: string;
}

export interface History {
  turns: Exchange[];
  draft: string;
}

// Serialize writes, including the final draft on navigation. A stale second
// window must reload, never overwrite a newer conversation or resubmit a turn.
const pending = new Map<string, Promise<void>>();
export function taskHistory(storage: RevocationStorage, scope: string) {
  const key = 'operate:agent:v1:' + scope;
  let previous: string | null = null;
  let loaded = false;
  return {
    async read(): Promise<History> {
      await pending.get(key);
      previous = (await storage.dbGetAppSetting(key))?.value_json ?? null;
      const data = previous === null ? { scope, turns: [], draft: '' } : JSON.parse(previous);
      if (data.scope !== scope || typeof data.draft !== 'string' || !Array.isArray(data.turns)
        || data.turns.some((t: Exchange) => typeof t?.question !== 'string' || typeof t.answer !== 'string'
          || (t.runId !== undefined && typeof t.runId !== 'string'))) throw new Error('invalid_task_conversation');
      loaded = true;
      return { turns: data.turns, draft: data.draft };
    },
    async save({ turns, draft }: History) {
      if (!loaded) throw new Error('task_conversation_unavailable');
      const valueJson = JSON.stringify({ scope, turns, draft });
      const write = (pending.get(key) ?? Promise.resolve()).then(async () => {
        if (previous === valueJson || (previous === null && !turns.length && !draft)) return;
        const result = await storage.dbCompareAndSwapAppSetting({ key, expectedValueJson: previous, valueJson });
        if (!result.applied) throw new Error('task_conversation_conflict');
        previous = valueJson;
      });
      pending.set(key, write);
      try { await write; }
      finally { if (pending.get(key) === write) pending.delete(key); }
    },
  };
}
