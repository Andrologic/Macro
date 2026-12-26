import { createStore } from 'zustand/vanilla';
import type { RunInspection030 } from './runtimeProjection030';
import type { RuntimeActivation030 } from '../../types/generated/ipc';
import { MAX_AGSDL_PROJECTION_BYTES, readDocument } from './document';
import { deliverExecution030 } from '../tauriIpc';
import { runCaptureKey030 } from './runGraphProjection030';

type DeliveryMode = 'queue' | 'steer';
type MessageComposerSnapshot030 = { draft: string; mode: DeliveryMode; busy: boolean; error: boolean };

/** A conversation owns its draft and delivery even while its view is unmounted. */
export function createMessageComposerState030() {
  const state = createStore<MessageComposerSnapshot030>(() => ({
    draft: '', mode: 'steer', busy: false, error: false,
  }));
  let pending: { key: string; id: string } | undefined;
  return {
    state,
    setDraft: (draft: string) => state.setState({ draft }),
    setMode: (mode: DeliveryMode) => state.setState({ mode }),
    begin: (key: string) => {
      if (state.getState().busy) return undefined;
      if (pending?.key !== key) pending = { key, id: crypto.randomUUID() };
      state.setState({ busy: true, error: false });
      return pending.id;
    },
    resolve: (sent: string) => {
      pending = undefined;
      state.setState(({ draft }) => ({ busy: false, error: false, draft: draft === sent ? '' : draft }));
    },
    reject: () => state.setState({ busy: false, error: true }),
  };
}

export type MessageComposerState030 = ReturnType<typeof createMessageComposerState030>;

/** Messages always target the retained capture, independently of editor changes. */
export function messageTargets030(run: RunInspection030, instanceId?: string): string[] {
  const document = readDocument(run.capture.authoredSource, MAX_AGSDL_PROJECTION_BYTES);
  const agents = Object.keys(document.agents ?? {});
  if (instanceId === undefined) return document.flow ? [] : agents;
  const instance = run.state.instances.find(item => item.id === instanceId);
  if (!instance || instance.discarded || !agents.includes(instance.agent)) return [];
  const hold = instance.currentActivationId && run.state.operatorWorks?.[instance.currentActivationId]?.kind;
  if (hold === 'holding' || (document.flow && hold !== 'held')) return [];
  if (instance.selectorKind === 'shared' || (instance.selectorKind === 'named' && instance.selectorName)) return [instance.agent];
  return [];
}
export function runMessages030(run: RunInspection030, instanceId?: string, includeEmptyActivations = false): RuntimeActivation030[] {
  const occurrences = run.state.occurrences;
  if (occurrences.kind !== 'ready' || occurrences.revision !== run.state.revision) return [];
  const captureKey = runCaptureKey030(run.state.scope);
  const rows = occurrences.value.filter(row => runCaptureKey030(row.scope) === captureKey).map(row => row.activation);
  const scoped = instanceId === undefined ? rows : rows.filter(row => row.instanceId === instanceId);
  return scoped.filter(row => includeEmptyActivations || row.message || (instanceId !== undefined && row.workText))
    .sort((a, b) => {
      if (!a.message) return b.message ? 1 : 0;
      if (!b.message) return -1;
      const difference = BigInt(a.message.sequence) - BigInt(b.message.sequence);
      return difference < 0n ? -1 : difference > 0n ? 1 : 0;
    });
}
export function messagePrompt030(raw: string): string {
  try { const value: unknown = JSON.parse(raw); return typeof value === 'object' && value !== null && 'prompt' in value && typeof value.prompt === 'string' ? value.prompt : raw; }
  catch { return raw; }
}
export async function sendRunMessage030(run: RunInspection030, agentName: string, delivery: DeliveryMode, prompt: string, instanceId?: string, deliveryId: string = crypto.randomUUID()): Promise<void> {
  if (run.state.verdict !== null || run.state.stopping || run.state.paused || run.state.ownerStatus !== 'live' || !messageTargets030(run, instanceId).includes(agentName) || !prompt.trim()) throw new Error('Message target unavailable');
  const instance = instanceId === undefined ? undefined : run.state.instances.find(item => item.id === instanceId);
  await deliverExecution030({ scope: run.state.scope, deliveryId, agentName, instance: instance?.selectorKind === 'named' ? instance.selectorName : null, delivery, messageJson: JSON.stringify({ prompt }) });
}
