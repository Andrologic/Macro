import type { OperateBrowserSession } from './operateBrowserSession';
import { finishPreviewRecording, recordPreview } from './tauriIpc';

export type RecordingState =
  | { phase: 'recording'; elapsedMs: number }
  | { phase: 'encoding' }
  | { phase: 'review'; src: string; id: string };

/** A single IPC request at a time, including when Stop races a pending frame.
 * Masking the page cancels a live recording. Its own review dialog can safely
 * cover the page after the last frame has been encoded. */
export function startPreviewRecording(
  session: OperateBrowserSession,
  url: string,
  update: (state: RecordingState) => void,
  ended: (failure: boolean) => void,
) {
  const scope = { label: session.label, url, id: crypto.randomUUID() };
  const signal = session.previewSignal;
  let active = true;
  let started = false;
  let pending = false;
  let finishing = false;
  let src: string | undefined;
  let timer: ReturnType<typeof setTimeout>;
  const discard = () => { void recordPreview(scope, 'discard').catch(() => undefined); };
  const dispose = () => {
    if (!active) return;
    active = false;
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    if (src) URL.revokeObjectURL(src);
    if (started) discard();
  };
  const abort = () => { dispose(); ended(false); };
  const failed = () => {
    if (active) { dispose(); ended(true); }
  };
  const encode = async () => {
    try {
      const result = await finishPreviewRecording(scope);
      if (!active) { discard(); return; }
      signal.removeEventListener('abort', abort);
      const data = Array.isArray(result) ? Uint8Array.from(result) : result;
      src = URL.createObjectURL(new Blob([data], { type: 'image/png' }));
      update({ phase: 'review', src, id: scope.id });
    } catch { failed(); }
  };
  const finish = () => {
    if (!active || finishing || !started) return;
    clearTimeout(timer);
    finishing = true;
    update({ phase: 'encoding' });
    if (!pending) void encode();
  };
  const sample = async (action: 'start' | 'sample') => {
    const before = performance.now();
    started = pending = true;
    try {
      const progress = await recordPreview(scope, action);
      pending = false;
      if (!active) {
        if (action === 'start') discard();
        return;
      }
      if (!progress) throw new Error('Recording unavailable');
      if (finishing) return void encode();
      if (progress.done) return finish();
      update({ phase: 'recording', elapsedMs: progress.elapsedMs });
      timer = setTimeout(() => void sample('sample'), Math.max(0, 250 - (performance.now() - before)));
    } catch { failed(); }
  };
  signal.addEventListener('abort', abort, { once: true });
  // Let the toolbar settle before measuring the first frame.
  timer = setTimeout(() => void sample('start'), 100);
  return { dispose, finish };
}
