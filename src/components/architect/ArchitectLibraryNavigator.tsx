import { useConnectedWorkspace, RemoteCatalogActions, useProtectedText, type WorkspaceRow } from '../connect/ConnectedWorkspace';
import { matchesLocalSearchQuery } from '../../services/localModeSearch';
import { useEffect, useRef, useState } from "react";
import type { BlueprintSummary } from "../../services/ipc/architectLibrary";
import { agsdlSessionKey, useAgsdlStore } from "../../stores/useAgsdlStore";
import { useArchitectDialogStore } from "../../stores/useArchitectDialogStore";
import { useArchitectLibraryStore } from "../../stores/useArchitectLibraryStore";
import { agsdlErrorText } from "../agsdl/errorText";
import { useAgsdlTranslation } from "../agsdl/useAgsdlTranslation";
import { Skeleton } from "../shared/Skeleton";
import { PanelEmptyState } from "../shared/PanelEmptyState";
import { Icon } from "../ui/Icon";
import { PanelHeaderIconButton } from "../ui/PanelHeaderIconButton";
import { SearchBar } from "../ui/SearchBar";
import { SidebarMenu, isSidebarTextInput, sidebarMenuPosition, type SidebarMenuPosition } from "../ui/SidebarMenu";
import { cn } from "../../utils/cn";
import { ArchitectLibraryDialogs } from "./ArchitectLibraryDialogs";
import { useArchitectLaunchStore } from "../../stores/useArchitectLaunchStore";
import { canImportResources, useResourcePicker } from "./useResourcePicker";
import { chooseImport, downloadOriginal } from "./architectLibraryActions";
import {
  archivedEntries, blueprintMenu, createMenu, importMenu, libraryEntries, projectMenu, type MenuAction,
} from "./architectLibraryNavigatorModel";
import { BlueprintNameDialog, LibraryReadFailure, architectLibraryLabel } from "./BlueprintVersionDialogs";
import "../agsdl/agsdl.css";

type MenuTarget =
  | { kind: "create" }
  | { kind: "import"; projectId: string }
  | { kind: "project"; projectId: string }
  | { kind: "blueprint"; blueprint: BlueprintSummary };

const EXPANDED_KEY = "macro_architect_library_expanded_v1";
const readExpanded = (): Record<string, boolean> => {
  try { return JSON.parse(localStorage.getItem(EXPANDED_KEY) || "{}") ?? {}; } catch { return {}; }
};
const rowButton = "flex min-h-8 min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/70 disabled:cursor-default disabled:opacity-60";
const moreButton = "flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground opacity-0 hover:bg-background hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 group-hover/row:opacity-100 group-focus-within/row:opacity-100 disabled:pointer-events-none";
const menuItem = "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-accent";

function RemoteBlueprint({ row }: { row: WorkspaceRow }) {
  const workspace = useConnectedWorkspace();
  const { entry, panel } = row;
  const guard = useProtectedText(panel);
  const selected = workspace?.active?.key === panel.key && panel.entry?.entry_id === entry.entry_id;
  return <div {...guard}>
    <button type="button" className={cn(rowButton, "w-full rounded-md text-xs", selected
      ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground")}
      disabled={panel.passive || panel.phase !== 'ready'} aria-current={selected ? 'page' : undefined}
      onClick={event => workspace?.selectEntry(row, event.currentTarget)}>
      <Icon name="layout-template" size={12} className={cn("shrink-0", selected ? "text-primary" : "opacity-70")} />
      <span className="truncate">{entry.name}</span>
    </button>
  </div>;
}

function RemoteProject({ rows, searching }: { rows: WorkspaceRow[]; searching: boolean }) {
  const [expanded, setExpanded] = useState(true);
  const { entry, panel } = rows[0];
  const guard = useProtectedText(panel);
  const open = searching || expanded;
  return <section className="mb-1" onContextMenu={event => event.stopPropagation()}>
    <div {...guard}>
      <button type="button" aria-expanded={open} disabled={panel.passive || searching}
        onClick={() => setExpanded(!expanded)} className={cn(rowButton, "w-full rounded-md font-medium hover:bg-accent/60")}>
        <Icon name={open ? "chevron-down" : "chevron-right"} size={12} className="shrink-0 text-muted-foreground" />
        <Icon name={open ? "folder-open" : "folder"} size={12} className="shrink-0 opacity-70" />
        <span className="truncate">{entry.project}</span>
        <span className="ml-auto max-w-[44%] truncate text-[10px] font-normal text-muted-foreground">{panel.label}</span>
      </button>
    </div>
    {open && <div className="ml-7 space-y-0.5 py-0.5">{rows.map(row => <RemoteBlueprint key={row.id} row={row} />)}</div>}
  </section>;
}

export default function ArchitectLibraryNavigator() {
  const { t } = useAgsdlTranslation();
  const workspace = useConnectedWorkspace();
  const library = useArchitectLibraryStore();
  const { projectId, projects, blueprintId, draft, versionNumber, version, projectBlueprints } = library;
  const documentTarget = { blueprintId: draft?.id ?? "", ...(versionNumber !== null && { number: versionNumber }) };
  const session = useAgsdlStore(state => state.sessions[agsdlSessionKey(documentTarget)]);
  const selectedDocument = versionNumber === null ? draft : version.status === "ready" ? version.value : null;
  const recovery = selectedDocument?.storageState === "recovery";
  const missingMigrationFiles = (session?.project?.saved ?? selectedDocument?.project)?.diagnostics.some(issue => issue.code === "MIGRATION_RESOURCE");
  const importBusy = useRef(false);
  const [expanded, setExpanded] = useState(readExpanded);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [creation, setCreation] = useState<{ kind: "project" } | { kind: "blueprint"; projectId: string }>();
  const [renaming, setRenaming] = useState<BlueprintSummary>();
  const [menu, setMenu] = useState<{ target: MenuTarget; position: SidebarMenuPosition }>();
  const [error, setError] = useState("");

  useEffect(() => {
    const state = useArchitectLibraryStore.getState();
    void state.refreshProjects();
    void state.refreshBlueprints();
  }, []);
  useEffect(() => { if (projects.status === "ready") void useArchitectLibraryStore.getState().refreshAllBlueprints(); }, [projects]);

  const remember = (next: Record<string, boolean>) => {
    setExpanded(next);
    try { localStorage.setItem(EXPANDED_KEY, JSON.stringify(next)); } catch { /* A comfort setting. */ }
  };
  const isOpen = (key: string, fallback: boolean) => expanded[key] ?? fallback;
  const toggle = (key: string, fallback: boolean) => remember({ ...expanded, [key]: !isOpen(key, fallback) });

  const projectList = projects.status === "ready" ? projects.value : [];
  const readyBlueprints = (id: string) => {
    const read = projectBlueprints[id];
    return read?.status === "ready" ? read.value : undefined;
  };
  const blueprintsOf = (id: string) => readyBlueprints(id) ?? [];
  const searching = query.trim().length > 0;
  const groups = new Map<string, WorkspaceRow[]>();
  const remoteArchives = new Map<string, WorkspaceRow[]>();
  let remoteArchiveCount = 0;
  for (const row of workspace?.entries ?? []) {
    const { entry, panel } = row;
    if (entry.mode !== 'Architect' || !matchesLocalSearchQuery(query, [entry.name, entry.project, panel.label])) continue;
    if (entry.archived) remoteArchiveCount++;
    const group = entry.archived ? remoteArchives : groups;
    const key = JSON.stringify([panel.instanceId, entry.project_key]);
    const rows = group.get(key);
    if (rows) rows.push(row); else group.set(key, [row]);
  }
  const entries = libraryEntries(projectList, readyBlueprints, query);
  const archived = archivedEntries(projectList, blueprintsOf, query);
  const loading = projects.status === "loading" || projects.status === "idle";
  // Reveal the containing project when a system opens.
  useEffect(() => {
    if (projectId) setExpanded(current => ({ ...current, [`p:${projectId}`]: true }));
  }, [projectId, blueprintId]);

  const guarded = async (work: () => Promise<void>) => {
    setError("");
    try { await work(); } catch (failure) { setError(agsdlErrorText(failure, t)); }
  };
  const resources = useResourcePicker(guarded);
  const startImport = (directory: boolean, destination: string | undefined) => {
    const target = destination ?? projectId ?? projectList[0]?.id;
    if (!target || importBusy.current) return;
    importBusy.current = true;
    void guarded(() => chooseImport(directory, target)).finally(() => { importBusy.current = false; });
  };
  const openBlueprint = (blueprint: BlueprintSummary) =>
    guarded(() => library.selectBlueprint(blueprint.projectId, blueprint.id));
  const manageDocument = (action: string, blueprint: BlueprintSummary) => {
    if (draft?.id !== blueprint.id || !selectedDocument) return;
    const open = useArchitectDialogStore.getState().open;
    const key = versionNumber === null ? null : { blueprintId: draft.id, number: versionNumber };
    if (action === "launch" && key && selectedDocument.storageState === "archive") {
      useArchitectLaunchStore.getState().open(key);
    } else if (action === "addResources" && session) {
      resources.open(draft.id, session.version);
    } else if (action === "adapt" || action === "adaptRepair") {
      open({ kind: "adapt", name: draft.name, projectId: draft.projectId, repair: recovery,
        source: key ? { kind: "version", key } : { kind: "recoveryDraft", blueprintId: draft.id } });
    } else if (action === "downloadOriginal") {
      void downloadOriginal({ blueprintId: draft.id, revision: session?.persistedRevision ?? selectedDocument.revision, number: versionNumber, name: draft.name });
    } else if (action === "delete" && key) {
      open({ kind: "deleteVersion", key });
    } else if (versionNumber === null && session?.draftConflict) {
      const target = { blueprintId: draft.id };
      const store = useAgsdlStore.getState();
      const saved = session.draftConflict.saved;
      if (action === "readSavedDraft") void guarded(() => store.refreshDraftConflict(target));
      if (saved && (action === "useSavedDraft" || action === "replaceSavedDraft"))
        void guarded(() => store.resolveDraftConflict(target, session.version, saved.revision, action === "useSavedDraft" ? "saved" : "local"));
    }
  };
  const run = (action: MenuAction, target: MenuTarget) => {
    setMenu(undefined);
    workspace?.local();
    switch (action.id) {
      case "newProject": setCreation({ kind: "project" }); break;
      case "newBlueprint": {
        const id = target.kind === "project" ? target.projectId : projectId ?? projectList[0]?.id;
        if (id) setCreation({ kind: "blueprint", projectId: id });
        break;
      }
      case "importFile": case "importFolder":
        startImport(action.id === "importFolder", target.kind === "project" || target.kind === "import" ? target.projectId : undefined);
        break;
      case "rename": if (target.kind === "blueprint") setRenaming(target.blueprint); break;
      default: if (target.kind === "blueprint") manageDocument(action.id, target.blueprint);
    }
  };
  const systemActions = (blueprint: BlueprintSummary) => {
    const actions = blueprintMenu(blueprint);
    if (draft?.id !== blueprint.id || !selectedDocument) return actions;
    if (versionNumber === null && library.draftStatus === "idle" && !recovery &&
        canImportResources(session))
      actions.push({ id: "addResources", icon: "upload", labelKey: "agsdl.architect.resources.add" });
    if (versionNumber !== null && selectedDocument.storageState === "archive")
      actions.push({ id: "launch", icon: "play", labelKey: "agsdl.launch.prepareVersion" });
    if (recovery || versionNumber !== null)
      actions.push({ id: recovery ? "adaptRepair" : "adapt", icon: "copy" });
    if (recovery || missingMigrationFiles) actions.push({ id: "downloadOriginal", icon: "download" });
    if (versionNumber !== null) actions.push({ id: "delete", icon: "trash", danger: true });
    const conflict = versionNumber === null && !session?.saving ? session?.draftConflict : null;
    if (conflict) {
      if (!conflict.saved) actions.push({ id: "readSavedDraft", icon: "refresh-cw", labelKey: "agsdl.library.readSavedDraft" });
      else {
        actions.push({ id: "useSavedDraft", icon: "file", labelKey: "agsdl.library.useSavedDraft" });
        if (session?.dirty && !conflict.saved.archived)
          actions.push({ id: "replaceSavedDraft", icon: "save", labelKey: "agsdl.library.replaceSavedDraft" });
      }
    }
    return actions;
  };
  const menuActions = (target: MenuTarget): MenuAction[] => target.kind === "create" ? createMenu(projectList.length > 0)
    : target.kind === "import" ? importMenu() : target.kind === "project" ? projectMenu() : systemActions(target.blueprint);
  const menuLabel = (target: MenuTarget) => target.kind === "blueprint" ? target.blueprint.name
    : target.kind === "project" ? projectList.find(item => item.id === target.projectId)?.name ?? "" : t("agsdl.library.title");
  const openMenu = (target: MenuTarget, position: SidebarMenuPosition) => setMenu({ target, position });
  const rowMenu = (target: MenuTarget) => ({
    onContextMenu: (event: React.MouseEvent<HTMLElement>) => {
      if (isSidebarTextInput(event.target) || !menuActions(target).length) return;
      event.preventDefault(); event.stopPropagation();
      if (target.kind === "blueprint") {
        const rect = event.currentTarget.getBoundingClientRect();
        const sidebar = event.currentTarget.closest('aside')?.getBoundingClientRect();
        openMenu(target, { left: (sidebar?.right ?? rect.right) + 4, top: rect.top });
      } else openMenu(target, sidebarMenuPosition(event));
    },
  });
  const moreFor = (target: MenuTarget, label: string) => menuActions(target).length > 0 && <button type="button" className={moreButton}
    aria-haspopup="menu" title={label} aria-label={label}
    onClick={event => {
      const rect = event.currentTarget.getBoundingClientRect();
      openMenu(target, target.kind === "blueprint" ? { left: rect.right, top: rect.bottom + 4, alignBottom: true, alignRight: true } : { left: rect.right - 208, top: rect.bottom + 4 });
    }}>
    <Icon name="more-horizontal" size={12} />
  </button>;

  const blueprintRow = (blueprint: BlueprintSummary, projectLabel?: string) => {
    const selected = !workspace?.active && blueprintId === blueprint.id;
    const target: MenuTarget = { kind: "blueprint", blueprint };
    const label = architectLibraryLabel(blueprint, blueprintsOf(blueprint.projectId));
    return <li key={blueprint.id}>
      <div className={cn("group/row flex min-w-0 items-center rounded-md pr-1 transition-colors",
        selected ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground")} {...rowMenu(target)}>
        <button type="button" className={rowButton} aria-current={selected ? "page" : undefined}
          title={label} onClick={() => {
            workspace?.local();
            if (blueprintId !== blueprint.id || !library.draft) void openBlueprint(blueprint);
          }}>
          <Icon name="layout-template" size={12} className={cn("shrink-0", selected ? "text-primary" : "opacity-70")} />
          <span className="min-w-0 flex-1">
            <span className={cn("block truncate text-xs", selected && "font-medium")}>{label}</span>
            {projectLabel && <span className="block truncate text-[10px] text-muted-foreground/75">{projectLabel}</span>}
          </span>
        </button>
        {moreFor(target, t("agsdl.architect.tree.blueprintActions", { name: label }))}
      </div>
    </li>;
  };

  const empty = projects.status === "ready" && !projectList.length && !workspace?.entries.length;
  const archiveCount = archived.length + remoteArchiveCount;
  const nothingFound = !empty && projects.status === "ready" && searching && !entries.length && !archiveCount && !groups.size;
  return <nav className="flex h-full min-h-0 flex-col border-r border-border bg-background text-xs" aria-label={t("agsdl.library.title")} data-tour-id="architect-project-navigator"
    onContextMenu={event => { if (isSidebarTextInput(event.target)) return; event.preventDefault(); openMenu({ kind: "create" }, sidebarMenuPosition(event)); }}>
    {resources.input}
    {menu && <SidebarMenu position={menu.position} onClose={() => setMenu(undefined)} aria-label={menuLabel(menu.target)} className="w-56">
      {menu.target.kind === "blueprint" && <div className="mb-1 border-b border-border px-2 py-1.5 text-xs">
        <div className="truncate font-semibold" title={menu.target.blueprint.name}>{menu.target.blueprint.name}</div>
        {menu.target.blueprint.id === draft?.id && versionNumber !== null && <div className="text-muted-foreground">
          {t("agsdl.library.version", { number: versionNumber })}
        </div>}
      </div>}
      {menuActions(menu.target).map(action => <button key={action.id} role="menuitem" type="button"
        className={cn(menuItem, action.danger && "text-red-400 hover:bg-red-500/10")} onClick={() => run(action, menu.target)}>
        <Icon name={action.icon} size={11} className="shrink-0" />{t(action.labelKey ?? `agsdl.architect.menu.${action.id}`)}
      </button>)}
    </SidebarMenu>}
    <header className="architect-panel-heading flex items-center justify-between gap-2 px-3">
      {!empty && searchOpen
        ? <SearchBar value={query} onChange={setQuery} placeholder={t("agsdl.architect.tree.search")} className="h-8 min-w-0 flex-1 rounded-md py-1 focus-within:border-border focus-within:ring-0" showClear={false} inputAutoFocus />
        : <div className="flex min-w-0 items-center gap-2"><Icon name="folder-tree" size={15} className="shrink-0 text-primary" />
          <h2 className="truncate text-sm font-semibold text-foreground">{t("agsdl.architect.tree.title")}</h2></div>}
      {!empty && <div className="flex shrink-0 items-center gap-1">
        <PanelHeaderIconButton icon={searchOpen ? "x" : "search"} label={searchOpen ? t("agsdl.close") : t("agsdl.architect.tree.search")} pressed={searchOpen}
          className={searchOpen ? "h-8 w-8" : undefined} onClick={() => { if (searchOpen) setQuery(""); setSearchOpen(open => !open); }} />
        {!searchOpen && <>
          {projectList.length > 0 && (
            <PanelHeaderIconButton icon="upload" label={t("agsdl.architect.tree.import")} aria-haspopup="menu"
              onClick={event => { const rect = event.currentTarget.getBoundingClientRect(); openMenu({ kind: "import", projectId: projectId ?? projectList[0]?.id ?? "" }, { left: rect.right - 224, top: rect.bottom + 4 }); }} />
          )}
          <PanelHeaderIconButton icon="plus" label={t("agsdl.architect.tree.new")} aria-haspopup="menu"
            onClick={event => { const rect = event.currentTarget.getBoundingClientRect(); openMenu({ kind: "create" }, { left: rect.right - 224, top: rect.bottom + 4 }); }} />
        </>}
      </div>}
    </header>
    <div className={cn("min-h-0 flex-1 overflow-y-auto", !empty && !nothingFound && "px-2 pb-4 pt-2.5")}>
      {error && <div role="alert" className="mx-1 mb-2 rounded-md bg-red-500/10 px-2 py-1.5 text-[11px] text-red-400">{error}</div>}
      {projects.status === "error" && <LibraryReadFailure retry={library.refreshProjects} />}
      {loading && projects.status !== "error" && <div role="status" className="space-y-1.5">
        <span className="sr-only">{t("agsdl.library.loading")}</span><Skeleton className="h-8" /><Skeleton className="h-8" /><Skeleton className="h-8" /></div>}
      {empty && <div className="flex justify-center p-3">
        <button type="button" className="inline-flex min-h-7 items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/70"
          onClick={() => setCreation({ kind: "project" })}>
          <Icon name="plus" size={12} />{t("agsdl.library.newProject")}
        </button>
      </div>}
      {nothingFound && <PanelEmptyState compact icon="search" description={t("agsdl.architect.tree.noResults")} />}
      {entries.map(({ project, blueprints, matched }) => {
        const open = matched || (searching && projectBlueprints[project.id]?.status !== "ready") || isOpen(`p:${project.id}`, false);
        const target: MenuTarget = { kind: "project", projectId: project.id };
        const read = projectBlueprints[project.id];
        return <section key={project.id} aria-label={project.name} className="mb-1">
          <div className="group/row flex min-h-8 items-center rounded-md pr-1 hover:bg-accent/60" {...rowMenu(target)}>
            <button type="button" className={cn(rowButton, "font-medium text-foreground")} aria-expanded={open} onClick={() => toggle(`p:${project.id}`, false)} title={project.name}>
              <Icon name={open ? "chevron-down" : "chevron-right"} size={12} className="shrink-0 text-muted-foreground" />
              <Icon name={open ? "folder-open" : "folder"} size={12} className="shrink-0 opacity-70" />
              <span className="truncate text-xs">{project.name}</span>
            </button>
            {moreFor(target, t("agsdl.architect.tree.projectActions", { name: project.name }))}
          </div>
          {open && <div className="ml-7 space-y-0.5 py-0.5">
            {read?.status === "error" && <LibraryReadFailure retry={() => library.refreshProjectBlueprints(project.id)} />}
            {(!read || read.status === "idle" || read.status === "loading") && <Skeleton className="mx-2 h-6" />}
            {read?.status === "ready" && !blueprints.length && !searching && <div className="mb-2 mr-1 mt-1">
              <button type="button" className="flex min-h-8 w-full items-center gap-1.5 rounded-md border border-dashed border-border px-2 py-1 text-left text-[11px] text-muted-foreground transition-colors hover:border-primary/40 hover:bg-primary/5 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/70"
                onClick={() => setCreation({ kind: "blueprint", projectId: project.id })}>
                <Icon name="plus" size={12} className="shrink-0" />{t("agsdl.library.newBlueprint")}
              </button>
            </div>}
            <ul className="space-y-0.5">{blueprints.map(blueprint => blueprintRow(blueprint))}</ul>
          </div>}
        </section>;
      })}
      {Array.from(groups, ([key, rows]) => <RemoteProject key={key} rows={rows} searching={searching} />)}
      {archiveCount > 0 && <section aria-label={t("agsdl.library.archives")} className="mt-2 border-t border-border pt-2">
        <h3 className="m-0"><button type="button" aria-expanded={archivedOpen || searching} onClick={() => setArchivedOpen(open => !open)}
          className="flex h-7 w-full items-center gap-1.5 rounded px-1.5 text-left text-[11px] font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/70">
          <Icon name={archivedOpen || searching ? "chevron-down" : "chevron-right"} size={12} />
          {t("agsdl.architect.tree.archived", { count: archiveCount })}</button></h3>
        {(archivedOpen || searching) && <ul>{archived.map(({ project, blueprint }) => blueprintRow(blueprint, project.name))}
          {Array.from(remoteArchives, ([key, rows]) => <li key={key}><RemoteProject rows={rows} searching={searching} /></li>)}</ul>}
      </section>}
      <RemoteCatalogActions />
    </div>
    {creation?.kind === "project" && <BlueprintNameDialog title={t("agsdl.library.newProject")} onSave={library.createProject} onClose={() => setCreation(undefined)} />}
    {creation?.kind === "blueprint" && <BlueprintNameDialog title={t("agsdl.library.newBlueprint")} onSave={name => library.createBlueprint(creation.projectId, name)} onClose={() => setCreation(undefined)} />}
    {renaming && <BlueprintNameDialog title={t("agsdl.library.renameSystem")} actionLabel={t("agsdl.library.saveName")}
      initialName={renaming.name} onSave={name => library.renameBlueprint(renaming, name)} onClose={() => setRenaming(undefined)} />}
    <ArchitectLibraryDialogs />
  </nav>;
}
