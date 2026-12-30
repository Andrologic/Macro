import { readDocument } from './agsdl/document';
import { readExecutionSnapshot030 } from './tauriIpc';
import { workflowRunAccessSnapshot030 } from './workflowRunAccess';

/** Presentation only. The shutdown port determines which runs need consent. */
function cachedTitle(id: string): string | undefined {
  for (const registration of workflowRunAccessSnapshot030()) {
    if (registration.location?.kind === 'remote') continue;
    const run = registration.archiveRuns?.get(id);
    const label = run?.runName?.trim() || run?.systemLabel.trim();
    if (label) return label;
  }
}

async function readCaptureTitle(id: string): Promise<string | undefined> {
  try {
    // An execution can be absent from the current workspace or predate the library.
    const snapshot = await readExecutionSnapshot030(id);
    const { title } = readDocument(snapshot.authoredSource);
    return typeof title === 'string' ? title.trim() || undefined : undefined;
  } catch {
    // Keep the run visible by ID even if its original document is unavailable.
    return undefined;
  }
}

const MAX_CONCURRENT_READS = 3;

export function loadRestartExecutionTitles(
  ids: readonly string[],
  publish: (titles: ReadonlyMap<string, string>) => void,
): () => void {
  const titles = new Map<string, string>();
  const pending: string[] = [];
  for (const id of ids) {
    const title = cachedTitle(id);
    if (title) titles.set(id, title);
    else pending.push(id);
  }
  publish(new Map(titles));

  // Share the queue so one slow capture only occupies its own slot.
  let cancelled = false;
  const queue = pending.values();
  async function readNext() {
    for (const id of queue) {
      const title = await readCaptureTitle(id);
      if (cancelled) return;
      if (title) {
        titles.set(id, title);
        publish(new Map(titles));
      }
    }
  }
  for (let i = 0; i < Math.min(MAX_CONCURRENT_READS, pending.length); i++) {
    void readNext();
  }
  return () => { cancelled = true; };
}
