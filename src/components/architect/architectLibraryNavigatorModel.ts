import type { ArchitectProject, BlueprintSummary } from "../../services/ipc/architectLibrary";
import type { IconName } from "../ui/Icon";

export interface LibraryEntry {
  project: ArchitectProject;
  /** Blueprints still being designed. Archived ones live in their own group. */
  blueprints: BlueprintSummary[];
  /** The project matches the search, or one of its blueprints does: show it open. */
  matched: boolean;
}

const normalize = (value: string) => value.trim().toLocaleLowerCase();

/** Search looks at project and blueprint names, never at notes. A project match keeps all its blueprints. */
export function libraryEntries(
  projects: readonly ArchitectProject[],
  blueprintsOf: (projectId: string) => readonly BlueprintSummary[] | undefined,
  query: string,
): LibraryEntry[] {
  const needle = normalize(query);
  return projects.flatMap((project): LibraryEntry[] => {
    const list = blueprintsOf(project.id);
    // Keep unread projects visible so search can show loading and retry states.
    if (!list) return [{ project, blueprints: [], matched: false }];
    const all = list.filter(blueprint => !blueprint.archived);
    if (!needle) return [{ project, blueprints: all, matched: false }];
    if (normalize(project.name).includes(needle)) return [{ project, blueprints: all, matched: true }];
    const blueprints = all.filter(blueprint => normalize(blueprint.name).includes(needle));
    return blueprints.length ? [{ project, blueprints, matched: true }] : [];
  });
}

export function archivedEntries(
  projects: readonly ArchitectProject[],
  blueprintsOf: (projectId: string) => readonly BlueprintSummary[],
  query: string,
) {
  const needle = normalize(query);
  return projects.flatMap(project => blueprintsOf(project.id)
    .filter(blueprint => blueprint.archived && (!needle || normalize(blueprint.name).includes(needle) || normalize(project.name).includes(needle)))
    .map(blueprint => ({ project, blueprint })));
}

export interface MenuAction { id: string; icon: IconName; labelKey?: string; danger?: boolean }

export const projectMenu = (): MenuAction[] => [
  { id: "newBlueprint", icon: "plus" },
  { id: "importFile", icon: "upload" },
  { id: "importFolder", icon: "folder-open" },
];

export const createMenu = (hasProject: boolean): MenuAction[] => [
  { id: "newProject", icon: "folder" },
  ...(hasProject ? [{ id: "newBlueprint", icon: "layout-template" as const }] : []),
];

export const importMenu = (): MenuAction[] => [
  { id: "importFile", icon: "file-text" },
  { id: "importFolder", icon: "folder-open" },
];

/** A blueprint's draft is where work happens. Archived and recovery drafts offer nothing to do from the tree. */
export function blueprintMenu(blueprint: Pick<BlueprintSummary, "archived">): MenuAction[] {
  return blueprint.archived ? [] : [{ id: "rename", icon: "edit" }];
}
