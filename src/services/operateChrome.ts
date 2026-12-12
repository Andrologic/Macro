import {
  controlOperateChrome, listenToOperateChrome, pairOperateChrome,
  type ChromeControl, type ChromeLinkEvent,
} from './tauriIpc';

export type ChromeState =
  | { phase: 'idle' | 'starting' | 'closed' | 'failed' }
  | { phase: 'waiting'; code: string }
  | { phase: 'proposed'; origin: string }
  | { phase: 'connected'; origin: string; selection?: Extract<ChromeLinkEvent, { kind: 'selection' }> };

/** A new event name per attempt keeps delayed replies from previous Chrome
 * profiles, tasks, tabs and StrictMode mounts out of the next conversation. */
export function linkOperateChrome(task: string, label: string, update: (state: ChromeState) => void) {
  const scope = { task, label, id: crypto.randomUUID() };
  let closed = false;
  let state: ChromeState = { phase: 'starting' };
  let unlisten: (() => void) | undefined;
  let pairing = false;
  const set = (next: ChromeState) => {
    if (!closed) update(state = next);
  };
  const disconnect = () => {
    if (closed) return;
    closed = true;
    void Promise.resolve(unlisten?.()).catch(() => undefined);
    if (pairing) void controlOperateChrome(scope, 'disconnect').catch(() => undefined);
  };
  const fail = () => { set({ phase: 'failed' }); disconnect(); };
  const start = async () => {
    set({ phase: 'starting' });
    unlisten = await listenToOperateChrome(scope.id, event => {
      if (closed) return;
      if (event.kind === 'closed') { set({ phase: 'closed' }); disconnect(); }
      else if (event.kind === 'proposed') set({ phase: 'proposed', origin: event.origin });
      else if (event.kind === 'connected' && state.phase === 'proposed') set({ phase: 'connected', origin: state.origin });
      else if (event.kind === 'selection' && state.phase === 'connected') set({ ...state, selection: event });
    });
    if (closed) { await unlisten(); return; }
    pairing = true;
    const code = await pairOperateChrome(scope);
    if (closed) await controlOperateChrome(scope, 'disconnect');
    else if (state.phase === 'starting') set({ phase: 'waiting', code });
  };
  void start().catch(fail);
  return {
    disconnect,
    control(action: Exclude<ChromeControl, 'disconnect'>) {
      if (!closed) void controlOperateChrome(scope, action).catch(fail);
    },
    discard() {
      if (state.phase === 'connected') set({ phase: 'connected', origin: state.origin });
    },
  };
}
