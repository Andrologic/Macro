import { architectLibrary } from '../ipc/architectLibrary';
import { architectLaunch } from '../ipc/architectLaunch';
import { listExecutionRuns030 } from '../ipc/agsdlExecution030';
import { operateRunStatus } from '../operateInboxModel';
import { controlledText } from './conversationText';
import { workspaceKey, workspaceLimit, type WorkspaceSource } from './workspaceNavigation';
import type { ContentWorkspaceEntry } from './contentProtocol';

type Sources = Pick<typeof architectLibrary, 'listProjects' | 'listBlueprints'> &
  Pick<typeof architectLaunch, 'runRecords'> & { runs: typeof listExecutionRuns030 };

export function desktopWorkspaceNavigation(sources: Sources = {
  listProjects: architectLibrary.listProjects, listBlueprints: architectLibrary.listBlueprints,
  runRecords: architectLaunch.runRecords, runs: listExecutionRuns030,
}): WorkspaceSource {
  return async (mode, policy, signal) => {
    const label = (value: string, limit = 160) => {
      const safe = controlledText(value, policy);
      return safe.content_state === 'complete' ? Array.from(safe.text.trim().replace(/\s+/gu, ' ')).slice(0, limit).join('') || '…' : '…';
    };
    const rows: ContentWorkspaceEntry[] = [];
    if (mode === 'Architect') {
      const projects = await sources.listProjects();
      if (projects.length > workspaceLimit) throw new Error('resource_limit');
      for (const project of projects) {
        signal.throwIfAborted();
        const key = await workspaceKey(project.id);
        const blueprints = await sources.listBlueprints(project.id);
        if (blueprints.length + rows.length > workspaceLimit) throw new Error('resource_limit');
        for (const blueprint of blueprints) {
          if (blueprint.projectId !== project.id) throw new Error('content_unavailable');
          const id = blueprint.conversationId;
          rows.push({ mode, entry_id: await workspaceKey(project.id, blueprint.id), name: label(blueprint.name),
            project_key: key, project: label(project.name, 120), archived: blueprint.archived,
            conversation_id: id && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id) && label(id) === id ? id : null });
        }
      }
      return rows.sort((a,b) => a.project.localeCompare(b.project) || a.name.localeCompare(b.name) || a.entry_id.localeCompare(b.entry_id));
    }

    // Only archive launches have a library identity. Former code tasks are not runs.
    const records = await sources.runRecords();
    if (records.length > workspaceLimit) throw new Error('resource_limit');
    const grouped = new Map<string, typeof records>();
    for (const record of records) {
      const { projectId, planId, branch } = record.owner;
      const key = JSON.stringify([projectId, planId, branch]);
      const group = grouped.get(key);
      if (group) group.push(record); else grouped.set(key, [record]);
    }
    const timestamp = (ms: number | null) => ms === null ? null : new Date(ms).toISOString();
    let remaining = workspaceLimit;
    for (const group of grouped.values()) {
      const owner = group[0].owner;
      const matches = new Map(group.map(record => [record.systemStartId, record]));
      let after: string | null = null;
      const seen = new Set<string>();
      do {
        signal.throwIfAborted();
        const page = await sources.runs({ owner, after, limit: 100 });
        remaining -= page.runs.length;
        if (remaining < 0) throw new Error('resource_limit');
        for (const run of page.runs) {
          const record = matches.get(run.systemStartId);
          if (!record) continue;
          const actual = run.source.owner;
          if (actual.projectId !== owner.projectId || actual.planId !== owner.planId || actual.branch !== owner.branch) throw new Error('content_unavailable');
          const verdict = run.interruptedAt != null ? 'interrupted' : run.verdict;
          if (verdict !== null && verdict !== 'succeeded' && verdict !== 'cancelled' && verdict !== 'failed' && verdict !== 'interrupted') throw new Error('content_unavailable');
          rows.push({ mode, entry_id: await workspaceKey(owner, run.systemStartId), project_key: await workspaceKey(record.projectId),
            project: label(record.projectName, 120), name: label(record.runName || record.systemLabel), system: label(record.systemLabel),
            version: record.version.number, thread_count: run.inbox.threads.length,
            status: operateRunStatus(verdict, run.physicalPending, run.stopping, run.inbox.stoppedByUser, run.paused),
            started_at: timestamp(run.inbox.startedAtMs), finished_at: timestamp(run.inbox.finishedAtMs) });
        }
        after = page.nextCursor;
        if (after !== null) {
          if (!after || !page.runs.length || seen.has(after)) throw new Error('content_unavailable');
          seen.add(after);
        }
      } while (after !== null);
    }
    return rows.sort((a,b) => a.mode === 'Operate' && b.mode === 'Operate'
      ? (b.started_at ?? '').localeCompare(a.started_at ?? '') || a.entry_id.localeCompare(b.entry_id) : 0);
  };
}
