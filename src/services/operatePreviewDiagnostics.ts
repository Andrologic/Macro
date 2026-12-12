import { previewDiagnostics, type PreviewReport } from './tauriIpc';
import type { OperateBrowserSession } from './operateBrowserSession';

/** Pull a bounded summary while the tab is visible. A late start must clean
 * up its own monitor even if the user closed it while IPC was in flight. */
export function watchPreviewDiagnostics(
  session: OperateBrowserSession,
  url: string,
  update: (report: PreviewReport) => void,
  ended: (failed: boolean) => void,
) {
  const id = crypto.randomUUID();
  const signal = session.previewSignal;
  let polling: ReturnType<typeof setTimeout>;
  let active = true;
  let started = false;
  const stop = () => { void previewDiagnostics(session.label, url, id, 'stop').catch(() => undefined); };
  const dispose = () => {
    if (!active) return;
    active = false;
    clearTimeout(polling);
    signal.removeEventListener('abort', abort);
    if (started) stop();
  };
  const abort = () => { dispose(); ended(false); };
  const poll = async (action: 'start' | 'read') => {
    try {
      const report = await previewDiagnostics(session.label, url, id, action);
      if (!active) {
        if (action === 'start') stop();
        return;
      }
      if (!report) throw new Error('Diagnostics stopped');
      update(report);
      polling = setTimeout(() => void poll('read'), 1500);
    } catch {
      if (active) { dispose(); ended(true); }
    }
  };
  signal.addEventListener('abort', abort, { once: true });
  // Avoid instrumenting the document for a mount that is immediately discarded.
  queueMicrotask(() => {
    if (!active) return;
    started = true;
    void poll('start');
  });
  return dispose;
}
