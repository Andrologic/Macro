import { readDocument } from './agsdl/document';
import { readExecutionSnapshot030 } from './tauriIpc';
import { workflowRunAccessSnapshot030 } from './workflowRunAccess';

/** Presentation only. The shutdown port determines which runs need consent. */
export async function readRestartExecutionTitle(id: string): Promise<string | undefined> {
  for (const registration of workflowRunAccessSnapshot030()) {
    if (registration.location?.kind === 'remote') continue;
    const run = registration.archiveRuns?.get(id);
    const label = run?.runName?.trim() || run?.systemLabel.trim();
    if (label) return label;
  }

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
