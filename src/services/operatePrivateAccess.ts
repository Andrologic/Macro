import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { createStore } from 'zustand/vanilla';
import type { HumanScope030 } from '../types/generated/ipc';

export interface OperatePrivateAccessPrompt extends HumanScope030 {
  id: string;
  step: string[];
  activationId: string;
  serverId: string;
  toolName: string;
  destination: string;
}

export const operatePrivateAccess = createStore<OperatePrivateAccessPrompt[]>(() => []);

export function connectOperatePrivateAccess() {
  if (!isTauri() || (import.meta.env.DEV && !!import.meta.env.VITE_MACRO_DEMO)) return;
  let active = true;
  let generation = 0;
  const refresh = async () => {
    const revision = ++generation;
    try {
      const prompts = await invoke<OperatePrivateAccessPrompt[]>('operate_private_access_list');
      if (active && generation === revision) operatePrivateAccess.setState(prompts, true);
    } catch {
      if (active && generation === revision) operatePrivateAccess.setState([], true);
    }
  };
  const subscription = listen('operate-private-access-changed', refresh);
  void subscription.then(() => { if (active) void refresh(); }).catch(() => {});
  return () => {
    active = false;
    operatePrivateAccess.setState([], true);
    void subscription.then(unlisten => unlisten()).catch(() => {});
  };
}

export function replyToOperatePrivateAccess(id: string, value: string | null): Promise<void> {
  return invoke('operate_private_access_reply', { id, value });
}
