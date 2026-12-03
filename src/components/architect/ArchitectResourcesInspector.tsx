import { useEffect, useMemo, useState } from "react";
import { projectFileEntries } from "../../stores/agsdl/projectEdits";
import { agsdlSessionKey, useAgsdlStore, type BlueprintDocumentTarget } from "../../stores/useAgsdlStore";
import { agsdlErrorText } from "../agsdl/errorText";
import { useAgsdlTranslation } from "../agsdl/useAgsdlTranslation";
import { Icon } from "../ui/Icon";
import { cn } from "../../utils/cn";
import { SYSTEM_RESOURCES_DIRECTORY } from "../../services/agsdl/systemResources";

/**
 * Resource files available in the selected draft or version.
 */
export function ArchitectResourcesInspector({ target }: { target: BlueprintDocumentTarget }) {
  const { t } = useAgsdlTranslation();
  const session = useAgsdlStore(state => state.sessions[agsdlSessionKey(target)]);
  const project = session?.project;
  const files = useMemo(() => {
    if (!project || (!project.saved.projection && !project.view.projection)) return [];
    const sourcePaths = new Set([project.saved.projection, project.view.projection]
      .flatMap(projection => Object.values(projection?.origins ?? {}).map(origin => origin.file)));
    return projectFileEntries(project).filter(file =>
      file.path.startsWith(SYSTEM_RESOURCES_DIRECTORY) && !sourcePaths.has(file.path));
  }, [project]);
  const [chosen, setChosen] = useState<string>();
  const [error, setError] = useState("");
  const selected = files.some(file => file.path === chosen) ? chosen : files[0]?.path;
  const content = selected ? project?.buffers.get(selected) : undefined;
  const revision = session?.persistedRevision;

  useEffect(() => {
    if (!selected) return;
    let active = true;
    setError("");
    useAgsdlStore.getState().readProjectFile(target, selected)
      .catch(failure => { if (active) setError(agsdlErrorText(failure, t)); });
    return () => { active = false; };
  }, [selected, revision, target, t]);

  if (!session) return <p className="agsdl-empty" role="status">{t("agsdl.loading")}</p>;
  if (!files.length) return <div className="agsdl-empty text-center text-xs">
    <p>{t("agsdl.architect.resources.empty")}</p>
    {target.number === undefined && session.status === "draft" && project &&
      <p className="text-muted-foreground">{t("agsdl.architect.resources.emptyDraft")}</p>}
  </div>;
  return <div className="flex min-h-0 flex-1 flex-col text-xs">
    <nav aria-label={t("agsdl.architect.views.resources")} className="max-h-[40%] shrink-0 overflow-y-auto border-b border-border p-2">
      <ul className="space-y-0.5">{files.map(file => <li key={file.path}>
        <button type="button" aria-current={file.path === selected ? "true" : undefined} onClick={() => setChosen(file.path)}
          className={cn("flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/70",
            file.path === selected && "bg-accent")}>
          <Icon name="file-text" size={13} className="shrink-0 text-muted-foreground" />
          <span className="truncate" title={file.path}>{file.path.slice(SYSTEM_RESOURCES_DIRECTORY.length)}</span>
        </button>
      </li>)}</ul>
    </nav>
    <div className="flex min-h-0 flex-1 flex-col" aria-label={selected}>
      {selected && <p className="m-0 flex items-center gap-1.5 border-b border-border px-3 py-1.5 font-mono text-[11px]"><Icon name="lock" size={10} className="opacity-60" /><span className="truncate" title={selected}>{selected}</span></p>}
      {error && <p role="alert" className="m-0 px-3 py-2 text-red-500">{error}</p>}
      {selected && !content && !error && <p role="status" className="m-0 px-3 py-2 text-muted-foreground">{t("agsdl.loading")}</p>}
      {content?.kind === "text" && <pre className="m-0 min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words px-3 py-2 font-mono text-[11px] leading-relaxed">{content.text}</pre>}
      {content && content.kind !== "text" && <p className="m-0 px-3 py-2 text-muted-foreground">{t(content.kind === "binary" ? "agsdl.library.binaryFile" : "agsdl.library.oversizedFile")}</p>}
    </div>
  </div>;
}
