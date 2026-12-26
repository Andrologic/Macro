import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { retainedRunValue030, type RunInspectionAccess030, type RunMonitorSnapshot030 } from '../../services/agsdl/runtimeProjection030';

interface RefreshOptions {
  passive?: boolean;
  selectInitial?: boolean;
  runsOnly?: boolean;
  pendingOnly?: boolean;
}

interface Request {
  ids: Set<string>;
  selectInitial: boolean;
  history: boolean;
}

// Native publications clone retained inspections, so their observation order,
// not object identity, distinguishes a recovery from an unrelated publication.
function observation(snapshot: RunMonitorSnapshot030, key: string | null) {
  if (key === null) return retainedRunValue030(snapshot.history)?.[0]?.observation?.order ?? snapshot.history;
  const read = snapshot.runs[key];
  return read && (retainedRunValue030(read)?.observation?.order ?? read);
}

type Errors = ReadonlyMap<string | null, ReturnType<typeof observation>>;

export function useRunRefresh030(access: RunInspectionAccess030, snapshot: RunMonitorSnapshot030) {
  const [errors, setErrors] = useState<Errors>(new Map());
  const actions = useMemo(() => {
    let mounted = true;
    let active: Request | undefined;
    let pending: Request | undefined;
    let required: Request | undefined;

    function cancelPassive() { pending = undefined; }
    function attach() {
      mounted = true;
      return () => { mounted = false; cancelPassive(); };
    }

    async function read(keys: (string | null)[], operation: () => Promise<void>) {
      try {
        await operation();
        if (!mounted) return;
        setErrors(previous => {
          if (!keys.some(key => previous.has(key))) return previous;
          const next = new Map(previous);
          keys.forEach(key => next.delete(key));
          return next;
        });
      } catch {
        if (!mounted) return;
        const snapshot = access.getSnapshot();
        setErrors(previous => {
          const next = new Map(previous);
          keys.forEach(key => next.set(key, observation(snapshot, key)));
          return next;
        });
      }
    }

    async function run(request: Request, passive: boolean) {
      active = request;
      const targets = [...request.ids];
      const { selectInitial } = request;
      if (access.refreshHistoryAndRuns) {
        await read(targets.length ? targets : [null],
          () => access.refreshHistoryAndRuns!(targets, { passive, selectInitial }));
      } else {
        await Promise.all([request.history && read([null], () => access.refreshHistory()),
          ...targets.map(id => read([id], () => access.refreshRun(id)))]);
      }
      active = undefined;
      // Only a manual or post-write read must survive navigation and unmount.
      // Merge the still-visible selection at dispatch time, never before.
      const next = required ?? pending;
      if (!next) return;
      if (required && pending) {
        for (const id of pending.ids) required.ids.add(id);
        required.selectInitial ||= pending.selectInitial;
      }
      const nextPassive = !required;
      required = pending = undefined;
      void run(next, nextPassive);
    }

    function refresh(ids: readonly string[], options: RefreshOptions = {}) {
      const { passive = false, selectInitial = false, runsOnly = false, pendingOnly = false } = options;
      if ((passive && !mounted) || (pendingOnly && !pending)) return;
      const request = { ids: new Set(ids), selectInitial, history: !runsOnly || !!access.refreshHistoryAndRuns };
      const current = active;
      if (!current) return run(request, passive);
      if (passive) {
        const covered = (!request.history || current.history) && (!selectInitial || current.selectInitial) &&
          ids.every(id => current.ids.has(id));
        pending = covered ? undefined : request;
      } else {
        if (!required) required = request;
        else {
          for (const id of ids) required.ids.add(id);
          required.selectInitial ||= selectInitial;
        }
      }
    }
    return { refresh, attach, cancelPassive };
  }, [access]);

  useLayoutEffect(() => {
    setErrors(previous => previous.size ? new Map() : previous);
    return actions.attach();
  }, [actions]);

  // Other surfaces can restore this observation without invoking our callbacks.
  useEffect(() => {
    if (!errors.size || snapshot.retainedAdmission.kind !== 'available') return;
    setErrors(previous => {
      const next = new Map(previous);
      for (const [key, failed] of previous) {
        const read = key === null ? snapshot.history : snapshot.runs[key];
        if (read?.kind === 'ready' && observation(snapshot, key) !== failed) next.delete(key);
      }
      return next.size === previous.size ? previous : next;
    });
  }, [errors, snapshot]);
  return { refresh: actions.refresh, cancelPassive: actions.cancelPassive, errors };
}
