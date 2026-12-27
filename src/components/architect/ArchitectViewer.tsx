import { useState, type ReactNode } from "react";
import type { BlueprintDocumentTarget } from "../../stores/useAgsdlStore";
import { AgsdlEditor, type AgsdlEditorView } from "../agsdl/AgsdlEditor";
import { useAgsdlTranslation } from "../agsdl/useAgsdlTranslation";
import { Dialog } from "../ui/Dialog";

/** Read-only document inspection, including the expanded canvas. */
export function ArchitectViewer({ target, view = "flow" }: {
  target: BlueprintDocumentTarget;
  view?: AgsdlEditorView;
}) {
  return <ArchitectCanvas expandable={view === "flow"}>{(expanded, toggle) =>
    <AgsdlEditor target={target} expanded={expanded} view={view} readOnly onExpand={toggle} />
  }</ArchitectCanvas>;
}

export function ArchitectCanvas({ expandable, children }: {
  expandable: boolean;
  children: (expanded: boolean, toggle?: () => void) => ReactNode;
}) {
  const { t } = useAgsdlTranslation();
  const [expanded, setExpanded] = useState(false);
  return <div className={expandable ? "relative min-h-0 flex-1" : "relative min-h-0 overflow-y-auto"}>
    {children(false, expandable ? () => setExpanded(true) : undefined)}
    {expanded && <Dialog title={t("agsdl.editor")} onClose={() => setExpanded(false)} closeOnBackdropClick
      panelClassName="flex h-[min(90vh,960px)] w-[min(94vw,1440px)] min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl">
      {children(true, () => setExpanded(false))}
    </Dialog>}
  </div>;
}
