import { Maximize2, X } from "lucide-react";
import { useMemo, useState } from "react";
import type { ContentArchitectDesign } from "../../services/macroPilot/contentProtocol";
import type { ViewerCard } from "../../services/agsdl/viewer";
import { WorkflowGraph } from "../agsdl/WorkflowGraph";
import { useAgsdlTranslation } from "../agsdl/useAgsdlTranslation";
import { PanelEmptyState } from "../shared/PanelEmptyState";
import { ArchitectCanvas } from "./ArchitectViewer";

function graphProps(design: ContentArchitectDesign) {
  const path = (index: number) => `node-${index}`;
  return {
    entry: design.entry === undefined ? undefined : path(design.entry),
    cards: design.nodes.map((node, i): ViewerCard => ({
      title: node.title, kind: node.kind, unresolved: node.unresolved, summary: { performer: node.performer },
      id: path(i), path: path(i), mission: "", inputs: [], outputs: [], branches: [], details: {},
    })),
    edges: design.edges.map((edge, i) => ({
      id: `edge-${i}`, source: path(edge.source), target: path(edge.target), label: edge.label,
      dependency: edge.dependency, exchangeOnly: edge.exchange,
    })),
  };
}

export function RemoteArchitectViewer({ design }: { design: ContentArchitectDesign }) {
  const { t } = useAgsdlTranslation();
  const graph = useMemo(() => graphProps(design), [design]);
  const [selection, select] = useState<{ revision: number; path: string }>();
  return <aside className="flex h-full min-h-0 min-w-0 flex-col border-l border-border bg-card" data-tour-id="architect-agsdl-panel">
    {design.state !== "ready" ? <PanelEmptyState compact icon="workflow"
      description={t(design.state === "empty" ? "agsdl.design.emptySystem" : "agsdl.viewer.unreadable")} /> :
      <ArchitectCanvas expandable>{(expanded, toggle) => <div className="agsdl-viewer" aria-label={t("agsdl.editor")}>
        <header className="agsdl-viewer-header">
          <div className="agsdl-header-actions">
            <button type="button" className="agsdl-icon-button" onClick={toggle}
              aria-label={t(expanded ? "agsdl.shrink" : "agsdl.expand")} title={t(expanded ? "agsdl.shrink" : "agsdl.expand")}>
              {expanded ? <X size={14} /> : <Maximize2 size={14} />}
            </button>
          </div>
        </header>
        <WorkflowGraph key={design.revision} {...graph} selectionMode="select" title={card => card.title}
          selected={selection?.revision === design.revision ? selection.path : ""}
          select={path => select({ revision: design.revision, path })} />
      </div>}</ArchitectCanvas>}
  </aside>;
}
