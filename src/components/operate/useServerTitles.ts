import { useEffect, useMemo } from 'react';
import { sameServerBinding } from '../../services/operateServerSelection';
import { latestServerReads, type OperateServerInbox, type ServerTitle } from '../../services/operateServerInbox';
import { useArchitectLaunchStore } from '../../stores/useArchitectLaunchStore';
import { useArchitectLibraryStore } from '../../stores/useArchitectLibraryStore';

// The inventory label can be a machine identifier. Offer a local name only
// when this library has a verified deployment mapping for the same space.
export function useServerTitles(inbox?: OperateServerInbox): ServerTitle | undefined {
  const publication = useArchitectLaunchStore(state => state.publication);
  const catalog = useArchitectLibraryStore(state => state.projects);
  const projects = useArchitectLibraryStore(state => state.projectBlueprints);
  const draft = useArchitectLibraryStore(state => state.draft);
  const titles = useMemo(() => {
    const names = new Map<string, string>();
    for (const project of Object.values(projects)) {
      if (project.status === 'ready') for (const item of project.value) names.set(item.id, item.name);
    }
    if (draft) names.set(draft.id, draft.name);
    return names;
  }, [projects, draft]);
  const scope = publication?.inventoryBinding();
  const blueprintId = publication?.transport.blueprintId;
  const missing = !!(scope && blueprintId && inbox && [...latestServerReads(inbox)].some(([binding, { snapshot }]) =>
    sameServerBinding(binding, scope) && snapshot.rights.state === 'granted'
      && snapshot.rights.permissions.includes('deployments.read') && snapshot.deployments.some(item => {
        const id = blueprintId(item.deployment_id);
        return id && !titles.has(id);
      })));
  useEffect(() => {
    // At startup Operate can be the first workspace. Read only the library
    // listings, never a document or a saved selection. Both panels share them.
    if (!missing) return;
    const library = useArchitectLibraryStore.getState();
    if (library.projects.status === 'idle') void library.refreshProjects();
    if (library.projects.status === 'ready') {
      for (const project of library.projects.value) {
        if (!library.projectBlueprints[project.id]) void library.refreshProjectBlueprints(project.id);
      }
    }
  }, [missing, catalog]);
  if (!scope || !blueprintId) return;
  return (binding, deploymentId) => {
    if (!sameServerBinding(binding, scope)) return;
    const id = blueprintId(deploymentId);
    return id ? titles.get(id) : undefined;
  };
}
