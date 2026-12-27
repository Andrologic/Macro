import { useConnectedWorkspace } from "../connect/ConnectedWorkspace";
import { RemoteArchitectViewer } from "./RemoteArchitectViewer";
import { useEffect, useMemo, useRef, useState } from "react";
import { architectLibrary, type BlueprintDraft, type VersionKey } from "../../services/ipc/architectLibrary";
import { agsdlSessionKey, useAgsdlStore } from "../../stores/useAgsdlStore";
import { useArchitectLibraryStore } from "../../stores/useArchitectLibraryStore";
import { useArchitectDialogStore } from "../../stores/useArchitectDialogStore";
import { deploymentIntent, useArchitectLaunchStore } from "../../stores/useArchitectLaunchStore";
import { useArchitectViewStore, type ArchitectView } from "../../stores/useArchitectViewStore";
import { useAgsdlTranslation } from "../agsdl/useAgsdlTranslation";
import { PanelEmptyState } from "../shared/PanelEmptyState";
import { Dialog } from "../ui/Dialog";
import { Icon, type IconName } from "../ui/Icon";
import { PanelHeaderIconButton } from "../ui/PanelHeaderIconButton";
import { SidebarMenu, type SidebarMenuPosition } from "../ui/SidebarMenu";
import { cn } from "../../utils/cn";
import { ArchitectResourcesInspector } from "./ArchitectResourcesInspector";
import { ArchitectRecoveryCard } from "./ArchitectRecoveryCard";
import { ArchitectViewer } from "./ArchitectViewer";
import { LibraryReadFailure } from "./BlueprintVersionDialogs";
import { useDraftMatchesVersion } from "./useDraftMatchesVersion";

const detailViews = [
  { view: "agents", icon: "cpu" },
  { view: "skills", icon: "sparkles" },
  { view: "tools", icon: "tool" },
  { view: "resources", icon: "file-text" },
  { view: "launch", icon: "settings" },
] as const satisfies readonly { view: ArchitectView; icon: IconName }[];

export function ArchitectBlueprintPanel() {
  const panel = useConnectedWorkspace()?.active;
  if (panel) return panel.design && panel.entry?.mode === "Architect"
    ? <RemoteArchitectViewer key={JSON.stringify([panel.key, panel.entry.entry_id])} design={panel.design} /> : null;
  return <LocalArchitectBlueprintPanel />;
}

function LocalArchitectBlueprintPanel() {
  const { t } = useAgsdlTranslation();
  const { projectId, blueprintId, draft, draftStatus, version, versionNumber } = useArchitectLibraryStore();
  const selectBlueprint = useArchitectLibraryStore(state => state.selectBlueprint);
  const selectVersion = useArchitectLibraryStore(state => state.selectVersion);
  const target = useMemo(() => ({ blueprintId: draft?.id ?? "",
    ...(versionNumber !== null && { number: versionNumber }) }), [draft?.id, versionNumber]);
  const key = agsdlSessionKey(target);
  const session = useAgsdlStore(state => state.sessions[key]);
  const view = useArchitectViewStore(state => state.views[key]) ?? "flow";
  const recovery = versionNumber === null ? draft?.storageState === "recovery"
    : version.status === "ready" && version.value.storageState === "recovery";
  const canShowDetails = !!draft && !recovery &&
    (versionNumber === null ? draftStatus === "idle" : version.status === "ready");

  let body: React.ReactNode;
  if (versionNumber === null && draftStatus === "error" && projectId && blueprintId) body = <LibraryReadFailure retry={() => selectBlueprint(projectId, blueprintId)} />;
  else if (versionNumber === null && draftStatus === "loading") body = <p className="agsdl-empty" role="status">{t("agsdl.loading")}</p>;
  else if (!draft) body = <>
    <header className="architect-panel-heading flex items-center gap-2 px-3">
      <Icon name="workflow" size={15} className="text-primary" />
      <h2 className="text-sm font-semibold">{t("agsdl.architect.views.flow")}</h2>
    </header>
    <div className="min-h-0 flex-1 overflow-y-auto">
      <PanelEmptyState compact icon="workflow" description={t("agsdl.library.viewerEmpty")} />
    </div>
  </>;
  else if (versionNumber !== null && version.status === "error") body = <LibraryReadFailure retry={() => selectVersion(versionNumber)} />;
  else if (versionNumber !== null && version.status !== "ready") body = <p className="agsdl-empty" role="status">{t("agsdl.loading")}</p>;
  else if (recovery) {
    const record = versionNumber === null ? draft : version.status === "ready" ? version.value : undefined;
    body = <ArchitectRecoveryCard name={draft.name} number={versionNumber}
      diagnostics={session?.project?.view.diagnostics ?? record?.project?.diagnostics ?? []}
      technical={record?.diagnostics} />;
  } else {
    const closeDetails = () => useArchitectViewStore.getState().setView(key, "flow");
    body = <>
      <ArchitectViewer key={key} target={target} />
      {view !== "flow" && <Dialog title={t(`agsdl.architect.views.${view}`)} onClose={closeDetails} closeOnBackdropClick
        panelClassName={cn("flex max-h-[min(76vh,640px)] min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl",
          view === "resources" ? "w-[min(92vw,840px)] has-[[data-empty-resources]]:w-[min(92vw,420px)]" : "w-[min(92vw,560px)]")}>
        <header className="architect-panel-heading flex items-center justify-between gap-2 px-3">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <strong className="text-sm">{t(`agsdl.architect.views.${view}`)}</strong>
            {view === "launch" && <span className="text-[11px] text-muted-foreground">{versionNumber === null
              ? t(draft.archived ? "agsdl.library.archivedReadOnly" : "agsdl.library.draft")
              : t("agsdl.library.version", { number: versionNumber })}</span>}
          </div>
          <PanelHeaderIconButton icon="x" label={t("agsdl.close")} onClick={closeDetails} />
        </header>
        {view === "resources" ? <ArchitectResourcesInspector target={target} /> : <ArchitectViewer target={target} view={view} />}
      </Dialog>}
    </>;
  }

  return <aside className="flex h-full min-h-0 min-w-0 flex-col border-l border-border bg-card" data-tour-id="architect-agsdl-panel">
    {draft && <ArchitectPanelHeader key={draft.id} draft={draft} versionNumber={versionNumber} canShowDetails={canShowDetails} />}
    {body}
  </aside>;
}

function useOriginIsRepair(origin: VersionKey | null) {
  const [repair, setRepair] = useState(false);
  useEffect(() => {
    setRepair(false);
    if (!origin) return;
    let active = true;
    architectLibrary.listVersions(origin.blueprintId)
      .then(found => { if (active) setRepair(found.some(entry => entry.number === origin.number && entry.storageState === "recovery")); })
      .catch(() => {});
    return () => { active = false; };
  }, [origin]);
  return repair;
}

function ArchitectPanelHeader({ draft, versionNumber, canShowDetails }: {
  draft: BlueprintDraft; versionNumber: number | null; canShowDetails: boolean;
}) {
  const { t, i18n } = useAgsdlTranslation();
  const key = agsdlSessionKey(versionNumber === null ? { blueprintId: draft.id } : { blueprintId: draft.id, number: versionNumber });
  const session = useAgsdlStore(state => state.sessions[key]);
  const version = useArchitectLibraryStore(state => state.version);
  const versions = useArchitectLibraryStore(state => state.versions);
  const refreshVersions = useArchitectLibraryStore(state => state.refreshVersions);
  const projectBlueprints = useArchitectLibraryStore(state => state.projectBlueprints);
  const selectVersion = useArchitectLibraryStore(state => state.selectVersion);
  const unchangedSince = useDraftMatchesVersion(versionNumber === null ? draft.id : "");
  const [menu, setMenu] = useState<{ position: SidebarMenuPosition; kind: "actions" | "versions" }>();
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const versionsTrigger = useRef<HTMLButtonElement>(null);
  const [expandedNote, setExpandedNote] = useState<number>();
  const noteOpen = versionNumber !== null && expandedNote === versionNumber;
  const repairOrigin = useOriginIsRepair(draft.origin);
  const record = version.status === "ready" ? version.value : undefined;
  const note = versionNumber !== null ? record?.note : undefined;
  const dateFormat = useMemo(() => new Intl.DateTimeFormat(i18n.language, { day: "numeric", month: "short" }), [i18n.language]);
  const formatDate = (date?: string | null) =>
    date && !Number.isNaN(Date.parse(date)) ? dateFormat.format(new Date(date)) : undefined;
  const createdAt = formatDate(record?.createdAt);
  const originName = draft.origin ? Object.values(projectBlueprints).flatMap(read => read.status === "ready" ? read.value : [])
    .find(blueprint => blueprint.id === draft.origin!.blueprintId)?.name : undefined;
  const state = versionNumber !== null ? undefined
    : draft.archived ? t("agsdl.library.archivedReadOnly")
      : session?.saving ? t("agsdl.architect.header.saving")
        : session?.dirty ? t("agsdl.architect.header.unsaved")
          : unchangedSince !== undefined ? t("agsdl.architect.header.sameAsVersion", { number: unchangedSince }) : t("agsdl.architect.header.saved");
  const launchNumber = versionNumber === null ? unchangedSince
    : record?.blueprintId === draft.id && record.number === versionNumber && record.storageState === "archive" ? versionNumber : undefined;
  const canLaunch = canShowDetails && (versionNumber !== null ? launchNumber !== undefined
    : versions.status === "ready" && !!session && !session.saving && !session.draftConflict && (!draft.archived || launchNumber !== undefined));
  const publication = useArchitectLaunchStore(state => state.publication);
  const saved = canLaunch && launchNumber !== undefined ? { blueprintId: draft.id, number: launchNumber } : null;
  const pending = useArchitectLaunchStore(state => state.publication?.pendingVersion({ blueprintId: draft.id }));
  const deployable = saved ?? (pending !== undefined ? { blueprintId: draft.id, number: pending } : null);
  const showDeploy = canLaunch && publication && (deployable ? publication.canOpen(deployable) : publication.available());
  const [, refreshCapability] = useState(0);
  useEffect(() => {
    if (!publication?.available(pending !== undefined ? "macro-server-receipts-1" : "macro-server-publication-1")) return;
    const { capabilities } = publication.transport;
    const delay = Date.parse(capabilities.result.expires_at) - publication.transport.now();
    const timer = window.setTimeout(() => refreshCapability(value => value + 1), delay);
    return () => window.clearTimeout(timer);
  }, [publication, pending]);
  const launch = () => {
    if (launchNumber !== undefined) useArchitectLaunchStore.getState().open({ blueprintId: draft.id, number: launchNumber });
    else useArchitectDialogStore.getState().open({ kind: "saveVersion", blueprintId: draft.id, launch: true });
  };
  const deploy = () => {
    if (!publication || !showDeploy) return;
    const intent = deploymentIntent(publication, draft);
    if (deployable) useArchitectLaunchStore.getState().deploy(deployable, draft.name, intent.isCurrent);
    else useArchitectDialogStore.getState().open({ kind: "saveVersion", blueprintId: draft.id, deploy: intent });
  };
  const launchButton = <button type="button" className="agsdl-action-button is-primary disabled:cursor-not-allowed disabled:opacity-50" disabled={!canLaunch} onClick={launch}>
    <Icon name="play" size={12} />{t(showDeploy ? "agsdl.deploy.localLaunch" : "agsdl.launch.start")}
  </button>;
  return <header className="shrink-0 text-xs">
    <div className="architect-panel-heading flex items-center justify-between gap-2 px-3">
      <div className="flex min-w-0 items-center gap-2">
        <Icon name="workflow" size={15} className="shrink-0 text-primary" />
        <div className="min-w-0">
          <h2 className="truncate text-sm font-semibold" title={draft.name}>{draft.name}</h2>
          <span className="flex min-w-0 items-center gap-1 text-[11px] leading-4 text-muted-foreground" role="status">
            {versionNumber !== null && <Icon name="lock" size={11} className="shrink-0" />}
            <span className="truncate">{versionNumber !== null
              ? [t("agsdl.library.version", { number: versionNumber }), createdAt, t("agsdl.architect.header.readOnly")].filter(Boolean).join(" · ")
              : state}</span>
          </span>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {!showDeploy && launchButton}
        <PanelHeaderIconButton ref={versionsTrigger} icon="history" label={t("agsdl.library.versions")} aria-haspopup="menu" aria-expanded={menu?.kind === "versions"}
          onClick={event => {
            const rect = event.currentTarget.getBoundingClientRect();
            setMenu(menu?.kind === "versions" ? undefined : { kind: "versions", position: { left: rect.right, top: rect.bottom + 4, alignRight: true } });
          }} />
        {canShowDetails && <PanelHeaderIconButton ref={menuTrigger} icon="more-horizontal" label={t("agsdl.architect.header.more")} aria-haspopup="menu" aria-expanded={menu?.kind === "actions"}
          onClick={event => {
            const rect = event.currentTarget.getBoundingClientRect();
            setMenu(menu?.kind === "actions" ? undefined : { kind: "actions", position: { left: rect.right, top: rect.bottom + 4, alignRight: true } });
          }} />}
      </div>
    </div>
    {showDeploy && <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-3 py-1.5">
      <button type="button" className="agsdl-action-button min-w-0 [overflow-wrap:anywhere]" onClick={deploy}>
        {t(pending !== undefined ? "agsdl.deploy.check" : !saved ? "agsdl.deploy.saveAndDeploy"
          : publication.transport.describe(saved).target ? "agsdl.deploy.update" : "agsdl.deploy.action")}
      </button>
      {launchButton}
      <span className="min-w-0 text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
        {t("agsdl.deploy.destination", { server: publication.transport.server })}
      </span>
    </div>}
    {(versionNumber !== null || draft.origin) && <div className="space-y-1.5 border-b border-border px-3 py-2">
      {versionNumber !== null && <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <button type="button" className="agsdl-link flex items-center gap-1" onClick={() => void selectVersion(null)}>
          <Icon name="chevron-left" size={11} />{t(draft.archived ? "agsdl.library.backToArchive" : "agsdl.library.backToDraft")}
        </button>
      </div>}
      {versionNumber !== null && note && <div className="space-y-1">
        <p className={cn("m-0 whitespace-pre-wrap break-words text-muted-foreground", !noteOpen && "line-clamp-2")}>{note}</p>
        {versionNumber !== null && (note.length > 140 || note.includes("\n")) && <button type="button" className="agsdl-link text-[11px]" aria-expanded={noteOpen} onClick={() => setExpandedNote(noteOpen ? undefined : versionNumber)}>
          {t(noteOpen ? "agsdl.architect.header.less" : "agsdl.architect.header.showMore")}</button>}
      </div>}
      {draft.origin && <p className="m-0 break-words text-muted-foreground">{repairOrigin ? t("agsdl.architect.header.repairOrigin")
        : originName ? t("agsdl.architect.header.origin", { number: draft.origin.number, blueprint: originName })
          : t("agsdl.architect.header.originUnknown", { number: draft.origin.number })}</p>}
    </div>}
    {menu && <SidebarMenu key={menu.kind} position={menu.position} triggerRef={menu.kind === "versions" ? versionsTrigger : menuTrigger} onClose={() => setMenu(undefined)}
      aria-label={t(menu.kind === "versions" ? "agsdl.library.versions" : "agsdl.architect.header.more")} className="w-56">
      {menu.kind === "versions" ? <>
        <VersionOption label={t(draft.archived ? "agsdl.library.archivedReadOnly" : "agsdl.library.draft")}
          icon={draft.archived ? "archive" : "edit"} selected={versionNumber === null}
          onClick={() => { setMenu(undefined); void selectVersion(null); }} />
        {versions.status === "error" && <button type="button" role="menuitem" className={panelMenuItem} onClick={() => void refreshVersions()}>
          {t("agsdl.retry")}
        </button>}
        {versions.status === "loading" && <p role="status" className="px-2 py-1.5 text-muted-foreground">{t("agsdl.loading")}</p>}
        {versions.status === "ready" && (versions.value.length === 0
          ? <p className="px-2 py-1.5 text-muted-foreground">{t("agsdl.library.noVersions")}</p>
          : [...versions.value].sort((a, b) => b.number - a.number).map(item =>
            <div key={item.number} className="flex items-center">
              <div className="min-w-0 flex-1"><VersionOption label={t("agsdl.library.version", { number: item.number })}
                icon={item.storageState === "recovery" ? "triangle-alert" : "lock"} date={formatDate(item.createdAt)}
                note={item.storageState === "recovery" ? t("agsdl.library.needsRepair") : item.note}
                selected={versionNumber === item.number}
                onClick={() => { setMenu(undefined); void selectVersion(item.number); }} /></div>
              <PanelHeaderIconButton role="menuitem" icon="copy" label={t("agsdl.architect.adapt.title", { number: item.number })}
                onClick={() => { setMenu(undefined); useArchitectDialogStore.getState().open({ kind: "adapt", name: draft.name,
                  projectId: draft.projectId, repair: item.storageState === "recovery", source: { kind: "version", key: { blueprintId: draft.id, number: item.number } } }); }} />
            </div>))}
      </> : detailViews.map(({ view, icon }) => <button key={view} role="menuitem" type="button" className={panelMenuItem}
          onClick={() => { setMenu(undefined); useArchitectViewStore.getState().setView(key, view); }}>
          <Icon name={icon} size={14} className={panelMenuIcon} />
          <span className="min-w-0 truncate">{t(`agsdl.architect.views.${view}`)}</span>
        </button>)}
    </SidebarMenu>}
  </header>;
}

const panelMenuItem = "flex min-h-7 w-full items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-accent";
const panelMenuIcon = "shrink-0 text-muted-foreground";

function VersionOption({ label, icon, date, note, selected, onClick }: {
  label: string; icon: IconName; date?: string; note?: string | null; selected: boolean; onClick: () => void;
}) {
  return <button type="button" role="menuitemradio" aria-checked={selected} className={panelMenuItem} onClick={onClick} title={note ?? undefined}>
    <Icon name={icon} size={14} className={panelMenuIcon} />
    <span className="min-w-0 flex-1">
      <span className="flex items-baseline gap-2">
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {date && <span className="shrink-0 text-[11px] text-muted-foreground">{date}</span>}
      </span>
      {note && <span className="block truncate text-[11px] text-muted-foreground">{note}</span>}
    </span>
    <span className="w-3 shrink-0">{selected && <Icon name="check" size={12} className="text-primary" />}</span>
  </button>;
}
