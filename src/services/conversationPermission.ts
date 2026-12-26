import type { ToolRiskLevel } from '../types';
import { dbDeleteAppSetting, dbGetAppSetting, dbSetAppSetting } from './tauriIpc';
import { TOOL_RISK_LEVELS } from './toolSecurityPolicy';

// Matches repository::conversation_permission_key. Absence follows the user default.
const keyFor = (id: string) => `assistantPermission:${id}`;
type Listener = (id: string, value: ToolRiskLevel | null) => void;
const listeners = new Set<Listener>();

export function subscribeConversationPermission(listener: Listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export class InvalidConversationPermissionError extends Error {}

export async function readConversationPermission(id: string): Promise<ToolRiskLevel | null> {
  const setting = await dbGetAppSetting(keyFor(id));
  if (!setting) return null;
  let value: unknown;
  try {
    value = JSON.parse(setting.value_json);
  } catch {
    throw new InvalidConversationPermissionError('Invalid conversation permission');
  }
  if (value === 'balanced') return 'automatic';
  const level = TOOL_RISK_LEVELS.find(item => item === value);
  if (!level) throw new InvalidConversationPermissionError('Invalid conversation permission');
  return level;
}

export async function saveConversationPermission(id: string, level: ToolRiskLevel | null) {
  const key = keyFor(id);
  if (level === null) await dbDeleteAppSetting(key);
  else await dbSetAppSetting({ key, valueJson: JSON.stringify(level) });
  for (const listener of listeners) listener(id, level);
}
