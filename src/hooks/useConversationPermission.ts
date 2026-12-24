import { useEffect, useState } from 'react';
import { InvalidConversationPermissionError, readConversationPermission, subscribeConversationPermission } from '../services/conversationPermission';
import { isTauriAvailable } from '../services/tauriIpc';
import { DEFAULT_TOOL_RISK_LEVEL } from '../services/toolSecurityPolicy';
import { selectEffectiveConfigDocument, useConfigStore } from '../stores/useConfigStore';
import type { ToolRiskLevel } from '../types';

export function useConversationPermission(id: string | null) {
  const defaultLevel = useConfigStore(state =>
    selectEffectiveConfigDocument<{ riskLevel?: ToolRiskLevel }>(state.snapshot, 'tools')?.riskLevel
    ?? DEFAULT_TOOL_RISK_LEVEL);
  const [choice, setChoice] = useState<{ id: string; value?: ToolRiskLevel | null; invalid?: boolean }>();
  const [revision, retry] = useState(0);
  useEffect(() => {
    if (!id || !isTauriAvailable()) return;
    let current = true;
    const unsubscribe = subscribeConversationPermission((changed, value) => {
      if (changed !== id) return;
      current = false;
      setChoice({ id, value });
    });
    void readConversationPermission(id).then(
      value => { if (current) setChoice({ id, value }); },
      error => { if (current) setChoice({ id, invalid: error instanceof InvalidConversationPermissionError }); },
    );
    return () => { current = false; unsubscribe(); };
  }, [id, revision]);
  const selected = id && isTauriAvailable() ? choice?.id === id ? choice.value : undefined : null;
  return {
    selected, defaultLevel, level: selected ?? defaultLevel,
    invalid: choice?.id === id && choice?.invalid === true,
    failed: !!id && choice?.id === id && choice.value === undefined,
    retry: () => retry(value => value + 1),
  };
}
