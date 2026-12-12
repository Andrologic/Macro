import { useState } from 'react';
import { pruneOperateExpansion } from './operateColumnModel';

export const OPERATE_EXPANSION_STORAGE_KEY = 'macro.operate.expanded';
const DEFAULT_EXPANDED: readonly string[] = ['section:active'];

// A per-machine comfort setting: never required, so every access tolerates a blocked store.
function readExpanded(): readonly string[] | null {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(OPERATE_EXPANSION_STORAGE_KEY) ?? 'null');
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : null;
  } catch {
    return null;
  }
}
function writeExpanded(ids: readonly string[]) {
  try { window.localStorage.setItem(OPERATE_EXPANSION_STORAGE_KEY, JSON.stringify(ids)); } catch { /* not remembered */ }
}

/**
 * Which sections and runs are unfolded. Ids are `section:<name>` and
 * `run:<runKey>`; runs that disappeared are forgotten when the list is saved.
 */
export function useOperateExpansion(knownRunKeys: ReadonlySet<string>, prioritizeAttention: boolean) {
  const [saved, setExpanded] = useState(readExpanded);
  const expanded = saved ?? (prioritizeAttention ? [] : DEFAULT_EXPANDED);
  const toggle = (id: string) => {
    const next = expanded.includes(id) ? expanded.filter(item => item !== id) : [...expanded, id];
    setExpanded(next);
    // While runs are still loading nothing is known yet: keep every remembered id.
    writeExpanded(knownRunKeys.size ? pruneOperateExpansion(next, knownRunKeys) : next);
  };
  return { isExpanded: (id: string) => expanded.includes(id), toggle };
}
