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
  observed?: Map<string, number | undefined>;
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

    function queued(request: Request): Request {
      const snapshot = access.getSnapshot();
      return { ...request, observed: new Map([...request.ids].map(id => {
        const read = snapshot.runs[id];
        return [id, read && retainedRunValue030(read)?.observation?.order];
      })) };
    }

    async function run(request: Request, passive: boolean) {
      active = request;
      const targets = [...request.ids];
      const { selectInitial } = request;
      const barrier = passive && access.pendingProjectionBarrier?.(targets, selectInitial);
      if (barrier) {
        // Do not put an obsolete target into the shared service queue.
        // Navigation can still replace it and unmount can drop it.
        active = { ids: new Set(), selectInitial: false, history: false };
        pending = queued(request);
        await barrier.catch(() => undefined);
      } else if (access.refreshHistoryAndRuns) {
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
      if (nextPassive && next.observed && next.ids.size && !next.selectInitial) {
        // A concurrent catalogue poll may have projected the new selection.
        const current = access.getSnapshot();
        if (current.history.kind === 'ready' && current.retainedAdmission.kind === 'available' &&
          [...next.ids].every(id => {
            const read = current.runs[id];
            const order = read?.kind === 'ready' ? read.value.observation?.order : undefined;
            return order !== undefined && order !== next.observed?.get(id);
          })) return;
      }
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
        pending = covered ? undefined : queued(request);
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
