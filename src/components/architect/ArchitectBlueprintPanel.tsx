import { useEffect, useMemo, useState } from "react";
import { prepareAgsdlChatContext } from "../../stores/agsdl/chatContext";
import { architectLibrary, type BlueprintDraft, type VersionKey } from "../../services/ipc/architectLibrary";
import { agsdlSessionKey, useAgsdlStore } from "../../stores/useAgsdlStore";
import { useArchitectDialogStore } from "../../stores/useArchitectDialogStore";
import { useArchitectLibraryStore } from "../../stores/useArchitectLibraryStore";
import { useArchitectViewStore, type ArchitectView } from "../../stores/useArchitectViewStore";
import { useAgsdlTranslation } from "../agsdl/useAgsdlTranslation";
import { PanelEmptyState } from "../shared/PanelEmptyState";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { Icon } from "../ui/Icon";
import { PanelHeaderIconButton } from "../ui/PanelHeaderIconButton";
import { SidebarMenu, type SidebarMenuPosition } from "../ui/SidebarMenu";
import { cn } from "../../utils/cn";
import { downloadOriginal } from "./architectLibraryActions";
import { ArchitectFilesInspector } from "./ArchitectFilesInspector";
import { ArchitectRecoveryCard } from "./ArchitectRecoveryCard";
import { ArchitectViewer } from "./ArchitectViewer";
import { LibraryReadFailure } from "./BlueprintVersionDialogs";
import { useDraftMatchesVersion } from "./useDraftMatchesVersion";

const detailViews = ["agents", "skills", "tools", "launch", "files"] as const satisfies readonly ArchitectView[];

export function ArchitectBlueprintPanel() {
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

  let body: React.ReactNode;
  if (draftStatus === "error" && projectId && blueprintId) body = <LibraryReadFailure retry={() => selectBlueprint(projectId, blueprintId)} />;
  else if (draftStatus === "loading") body = <p className="agsdl-empty" role="status">{t("agsdl.loading")}</p>;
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
    body = <ArchitectRecoveryCard blueprintId={draft.id} name={draft.name} projectId={draft.projectId} number={versionNumber}
      revision={record?.revision ?? draft.revision} diagnostics={session?.project?.view.diagnostics ?? record?.project?.diagnostics ?? []}
      technical={record?.diagnostics} />;
  } else {
    const closeDetails = () => useArchitectViewStore.getState().setView(key, "flow");
    const attachContext = versionNumber === null && !draft.archived
      ? (selection: Parameters<typeof prepareAgsdlChatContext>[1]) => prepareAgsdlChatContext(target, selection)
      : undefined;
    body = <>
      <ArchitectPanelHeader key={key} draft={draft} versionNumber={versionNumber} />
      <ArchitectViewer key={key} target={target} onAttachContext={attachContext} />
      {view !== "flow" && <Dialog title={t(`agsdl.architect.views.${view}`)} onClose={closeDetails} closeOnBackdropClick
        panelClassName="flex h-[min(76vh,640px)] w-[min(92vw,760px)] min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl">
        <header className="architect-panel-heading flex items-center justify-between gap-2 px-3">
          <strong className="text-sm">{t(`agsdl.architect.views.${view}`)}</strong>
          <PanelHeaderIconButton icon="x" label={t("agsdl.close")} onClick={closeDetails} />
        </header>
        {view === "files" ? <ArchitectFilesInspector target={target} /> : <ArchitectViewer target={target} view={view}
          onAttachContext={attachContext && (async selection => { await attachContext(selection); closeDetails(); })} />}
      </Dialog>}
    </>;
  }

  return <aside className="flex h-full min-h-0 min-w-0 flex-col border-l border-border bg-card" data-tour-id="architect-agsdl-panel">{body}</aside>;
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

function ArchitectPanelHeader({ draft, versionNumber }: { draft: BlueprintDraft; versionNumber: number | null }) {
  const { t, i18n } = useAgsdlTranslation();
  const key = agsdlSessionKey(versionNumber === null ? { blueprintId: draft.id } : { blueprintId: draft.id, number: versionNumber });
  const session = useAgsdlStore(state => state.sessions[key]);
  const version = useArchitectLibraryStore(state => state.version);
  const projectBlueprints = useArchitectLibraryStore(state => state.projectBlueprints);
  const selectVersion = useArchitectLibraryStore(state => state.selectVersion);
  const open = useArchitectDialogStore(state => state.open);
  const unchangedSince = useDraftMatchesVersion(versionNumber === null ? draft.id : "");
  const [menu, setMenu] = useState<SidebarMenuPosition>();
  const [noteOpen, setNoteOpen] = useState(false);
  const repairOrigin = useOriginIsRepair(draft.origin);
  const record = version.status === "ready" ? version.value : undefined;
  const note = versionNumber !== null ? record?.note : undefined;
  const selected = versionNumber === null ? draft : record;
  const missingMigrationFiles = (session?.project?.saved ?? selected?.project)?.diagnostics.some(issue => issue.code === "MIGRATION_RESOURCE");
  const createdAt = versionNumber !== null && record?.createdAt && !Number.isNaN(Date.parse(record.createdAt))
    ? new Intl.DateTimeFormat(i18n.language, { day: "numeric", month: "short" }).format(new Date(record.createdAt)) : undefined;
  const originName = draft.origin ? Object.values(projectBlueprints).flatMap(read => read.status === "ready" ? read.value : [])
    .find(blueprint => blueprint.id === draft.origin!.blueprintId)?.name : undefined;
  const state = versionNumber !== null ? undefined
    : draft.archived ? t("agsdl.library.archivedReadOnly")
      : session?.saving ? t("agsdl.architect.header.saving")
        : session?.dirty ? t("agsdl.architect.header.unsaved")
          : unchangedSince !== undefined ? t("agsdl.architect.header.sameAsVersion", { number: unchangedSince }) : t("agsdl.architect.header.saved");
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
      <PanelHeaderIconButton icon="more-horizontal" label={t("agsdl.architect.header.more")} aria-haspopup="menu" aria-expanded={!!menu}
        onClick={event => { const rect = event.currentTarget.getBoundingClientRect(); setMenu({ left: rect.right - 224, top: rect.bottom + 4 }); }} />
    </div>
    {(versionNumber !== null || draft.origin || missingMigrationFiles) && <div className="space-y-1.5 border-b border-border px-3 py-2">
      {(versionNumber !== null || missingMigrationFiles) && <div className="flex flex-wrap items-center gap-2">
        {versionNumber !== null && <button type="button" className="agsdl-link flex items-center gap-1 text-[11px]" onClick={() => void selectVersion(null)}>
          <Icon name="chevron-left" size={11} />{t(draft.archived ? "agsdl.library.backToArchive" : "agsdl.library.backToDraft")}</button>}
        {missingMigrationFiles && selected && <Button size="sm" variant="secondary" className="!h-7 !px-2.5 !py-0 text-xs"
          onClick={() => void downloadOriginal({ blueprintId: draft.id, revision: session?.persistedRevision ?? selected.revision, number: versionNumber, name: draft.name })}>
          {t("agsdl.library.downloadOriginal")}</Button>}
        {versionNumber !== null && <Button size="sm" variant="secondary" className="!h-7 !px-2.5 !py-0 text-xs" leftIcon={<Icon name="copy" size={12} />}
          onClick={() => open({ kind: "adapt", source: { kind: "version", key: { blueprintId: draft.id, number: versionNumber } }, name: draft.name, projectId: draft.projectId, repair: false })}>
          {t("agsdl.architect.header.adapt")}</Button>}
      </div>}
      {versionNumber !== null && note && <div className="space-y-1">
        <p className={cn("m-0 whitespace-pre-wrap break-words text-muted-foreground", !noteOpen && "line-clamp-2")}>{note}</p>
        {(note.length > 140 || note.includes("\n")) && <button type="button" className="agsdl-link text-[11px]" aria-expanded={noteOpen} onClick={() => setNoteOpen(open => !open)}>
          {t(noteOpen ? "agsdl.architect.header.less" : "agsdl.architect.header.showMore")}</button>}
      </div>}
      {draft.origin && <p className="m-0 break-words text-muted-foreground">{repairOrigin ? t("agsdl.architect.header.repairOrigin")
        : originName ? t("agsdl.architect.header.origin", { number: draft.origin.number, blueprint: originName })
          : t("agsdl.architect.header.originUnknown", { number: draft.origin.number })}</p>}
    </div>}
    {menu && <SidebarMenu position={menu} onClose={() => setMenu(undefined)} aria-label={t("agsdl.architect.header.more")} className="w-56">
      {detailViews.map(detail => <button key={detail} role="menuitem" type="button"
        className="flex w-full items-center rounded px-2 py-1.5 text-left hover:bg-accent"
        onClick={() => { setMenu(undefined); useArchitectViewStore.getState().setView(key, detail); }}>
        {t(`agsdl.architect.views.${detail}`)}
      </button>)}
    </SidebarMenu>}
  </header>;
}
