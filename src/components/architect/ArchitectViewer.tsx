import { useState } from "react";
import type { AgsdlDocumentTarget } from "../../stores/useAgsdlStore";
import { AgsdlEditor, type AgsdlEditorView } from "../agsdl/AgsdlEditor";
import { useAgsdlTranslation } from "../agsdl/useAgsdlTranslation";
import { Dialog } from "../ui/Dialog";

/** Read-only document inspection, including the expanded canvas. */
export function ArchitectViewer({ target, planStatus, view = "flow" }: {
  target: AgsdlDocumentTarget;
  planStatus?: string;
  view?: AgsdlEditorView;
}) {
  const { t } = useAgsdlTranslation();
  const [expanded, setExpanded] = useState(false);
  const editor = (inDialog = false) => <AgsdlEditor target={target} planStatus={planStatus} expanded={inDialog} view={view}
    readOnly onExpand={view === "flow" ? () => setExpanded(!inDialog) : undefined} />;
  return <div className={view === "flow" ? "relative min-h-0 flex-1" : "relative min-h-0 overflow-y-auto"}>
    {editor()}
    {expanded && <Dialog title={t("agsdl.editor")} onClose={() => setExpanded(false)} closeOnBackdropClick
      panelClassName="flex h-[min(90vh,960px)] w-[min(94vw,1440px)] min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl">
      {editor(true)}
    </Dialog>}
  </div>;
}
