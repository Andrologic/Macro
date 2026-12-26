import { useEffect, useMemo, useRef, useState } from 'react';
import type { RunInspectionAccess030 } from '../../services/agsdl/runtimeProjection030';

interface RefreshOptions {
  passive?: boolean;
  selectInitial?: boolean;
}

/** Mount, focus and timer reads can join a slow refresh. A manual or post-write request must observe
 * facts read after that request, so keep one follow-up for those callers. */
export function useRunRefresh030(access: RunInspectionAccess030) {
  const [errors, setErrors] = useState<ReadonlySet<string | null>>(new Set());
  const current = useRef(access);
  useEffect(() => {
    if (current.current !== access) {
      current.current = access;
      setErrors(new Set());
    }
  }, [access]);

  const actions = useMemo(() => {
    const pendingRuns = new Set<string>();
    let refreshing: Set<string> | undefined;
    let followup: { ids: Set<string>; selectInitial: boolean } | undefined;

    // null identifies a history error. A combined read also supersedes any
    // earlier direct read errors, with per-run failures now in the snapshot.
    async function read(key: string | null, operation: () => Promise<void>, superseded: readonly string[] = []) {
      try {
        await operation();
        if (current.current !== access) return;
        setErrors(previous => {
          if (!previous.has(key) && !superseded.some(id => previous.has(id))) return previous;
          const next = new Set(previous);
          next.delete(key);
          superseded.forEach(id => next.delete(id));
          return next;
        });
      } catch {
        if (current.current === access) setErrors(previous => new Set(previous).add(key));
      }
    }

    async function readRun(id: string) {
      if (pendingRuns.has(id)) return;
      pendingRuns.add(id);
      await read(id, () => access.refreshRun(id));
      pendingRuns.delete(id);
    }

    async function refresh(ids: readonly string[], { passive = false, selectInitial = false }: RefreshOptions = {}) {
      const active = refreshing;
      if (active) {
        if (passive && ids.every(id => active.has(id))) return;
        followup ??= { ids: new Set(), selectInitial: false };
        for (const id of ids) followup.ids.add(id);
        followup.selectInitial ||= selectInitial;
        return;
      }
      refreshing = new Set(ids);
      const targets = [...refreshing];
      if (access.refreshHistoryAndRuns) {
        await read(null, () => access.refreshHistoryAndRuns!(targets, { selectInitial }), targets);
      } else {
        await Promise.all([read(null, () => access.refreshHistory()),
          ...targets.map(id => read(id, () => access.refreshRun(id)))]);
      }
      refreshing = undefined;
      if (followup) {
        const next = followup;
        followup = undefined;
        void refresh([...next.ids], { selectInitial: next.selectInitial });
      }
    }
    return { refresh, readRun };
  }, [access]);
  return { ...actions, errors };
}
