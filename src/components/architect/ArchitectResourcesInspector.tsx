import { useEffect, useMemo, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import { projectFileEntries } from "../../stores/agsdl/projectEdits";
import { agsdlSessionKey, useAgsdlStore, type BlueprintDocumentTarget } from "../../stores/useAgsdlStore";
import { agsdlErrorText } from "../agsdl/errorText";
import { useAgsdlTranslation } from "../agsdl/useAgsdlTranslation";
import { Icon } from "../ui/Icon";
import { cn } from "../../utils/cn";
import { SYSTEM_RESOURCES_DIRECTORY } from "../../services/agsdl/systemResources";
import { useArchitectLibraryStore } from "../../stores/useArchitectLibraryStore";
import { canImportResources, useResourcePicker } from "./useResourcePicker";
import { readResourceTable } from "./resourceTable";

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
  const editable = useArchitectLibraryStore(state => state.draftStatus === "idle" && state.draft?.id === target.blueprintId && !state.draft.archived);
  const picker = useResourcePicker(async work => {
    setError("");
    try { await work(); } catch (failure) { setError(agsdlErrorText(failure, t)); }
  });
  const selected = files.some(file => file.path === chosen) ? chosen : files[0]?.path;
  const content = selected ? project?.buffers.get(selected) : undefined;
  const revision = session?.persistedRevision;

  useEffect(() => {
    if (!selected) return;
    let active = true;
    setError("");
    useAgsdlStore.getState().readProjectFile(target, selected)
      .then(file => { if (active && !file) setError(t("agsdl.architect.resources.unavailable")); })
      .catch(failure => { if (active) setError(agsdlErrorText(failure, t)); });
    return () => { active = false; };
  }, [selected, revision, target, t]);

  if (!session) return <p className="agsdl-empty" role="status">{t("agsdl.loading")}</p>;
  if (!files.length) return <div data-empty-resources className="p-3 text-center text-xs">
    {target.number === undefined && editable && session.status === "draft" && project ? <>
      {picker.input}
      <button type="button" disabled={!canImportResources(session)} onClick={() => picker.open(target.blueprintId, session.version)}
        className="flex w-full items-center justify-center gap-2 rounded-md border border-dashed border-border px-3 py-3 hover:bg-accent disabled:opacity-50">
        <Icon name="plus" size={14} />{t("agsdl.architect.resources.add")}
      </button>
      {error && <p role="alert" className="mt-2 text-destructive">{error}</p>}
    </> : <p className="text-muted-foreground">{t("agsdl.architect.resources.empty")}</p>}
  </div>;
  return <div className="flex h-[min(68vh,530px)] min-h-0 flex-col text-xs sm:flex-row">
    <nav aria-label={t("agsdl.architect.views.resources")} className="max-h-[30%] shrink-0 overflow-y-auto border-b border-border bg-muted/20 p-2 sm:max-h-none sm:w-48 sm:border-b-0 sm:border-r">
      <ul className="space-y-1">{files.map(file => {
        const path = file.path.slice(SYSTEM_RESOURCES_DIRECTORY.length);
        const slash = path.lastIndexOf("/");
        return <li key={file.path}>
          <button type="button" aria-current={file.path === selected ? "true" : undefined} onClick={() => setChosen(file.path)}
            title={file.path} className={cn("flex w-full min-w-0 items-center gap-2.5 rounded-md border border-transparent px-2 py-1.5 text-left hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/70",
              file.path === selected && "border-primary/25 bg-primary/10")}>
            <Icon name="file-text" size={15} className={cn("shrink-0 text-muted-foreground", file.path === selected && "text-primary")} />
            <span className="min-w-0">
              <span className="block truncate font-medium">{path.slice(slash + 1)}</span>
              {slash >= 0 && <span className="block truncate text-[11px] text-muted-foreground">{path.slice(0, slash)}</span>}
            </span>
          </button>
        </li>;
      })}</ul>
    </nav>
    {selected && <ResourcePreview key={selected} path={selected} text={content?.kind === "text" ? content.text : undefined}>
      {error ? <p role="alert" className="m-0 px-4 py-3 text-destructive">{error}</p>
        : !content ? <p role="status" className="m-0 px-4 py-3 text-muted-foreground">{t("agsdl.loading")}</p>
          : content.kind !== "text" && <p className="m-0 px-4 py-3 text-muted-foreground">{t(content.kind === "binary" ? "agsdl.library.binaryFile" : "agsdl.library.oversizedFile")}</p>}
    </ResourcePreview>}
  </div>;
}

function ResourcePreview({ path, text, children }: { path: string; text?: string; children: ReactNode }) {
  const { t } = useAgsdlTranslation();
  const [raw, setRaw] = useState(false);
  const markdown = text !== undefined && /\.(?:md|markdown)$/i.test(path);
  const table = useMemo(() => {
    if (text === undefined) return null;
    if (/\.tsv$/i.test(path)) return readResourceTable(text, "\t");
    if (/\.csv$/i.test(path)) return readResourceTable(text, ",") ?? readResourceTable(text, ";");
    return null;
  }, [path, text]);
  const name = path.slice(path.lastIndexOf("/") + 1);
  return <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label={path}>
    <header className="flex min-h-12 shrink-0 items-center gap-2 border-b border-border px-4 py-2">
      <h2 className="min-w-0 flex-1 truncate font-medium" title={path}>{name}</h2>
      <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
        <Icon name="lock" size={11} aria-hidden="true" />{t("agsdl.architect.header.readOnly")}
      </span>
      {(markdown || table) && <button type="button" onClick={() => setRaw(value => !value)}
        className="shrink-0 rounded-md border border-border px-2 py-1 text-[11px] hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary">
        {t(raw ? "agsdl.architect.resources.preview" : "agsdl.architect.resources.raw")}
      </button>}
    </header>
    {children}
    {text !== undefined && <div className="min-h-0 flex-1 overflow-auto">
      {!raw && table ? <>
        <table className="w-full border-separate border-spacing-0 text-left">
          <thead className="sticky top-0 bg-card text-muted-foreground"><tr>{table.header.map((header, index) =>
            <th key={index} scope="col" className="border-b border-border px-4 py-2 font-medium whitespace-pre-wrap">{header}</th>)}</tr></thead>
          <tbody>{table.rows.map((row, index) => <tr key={index} className="even:bg-muted/20">{row.map((cell, column) =>
            <td key={column} className="border-b border-border/50 px-4 py-2 align-top whitespace-pre-wrap [overflow-wrap:anywhere]">{cell}</td>)}</tr>)}</tbody>
        </table>
        {table.truncated && <p className="px-4 py-3 text-muted-foreground">{t("agsdl.architect.resources.previewTruncated")}</p>}
      </> : !raw && markdown ? <article className="space-y-3 px-5 py-4 leading-relaxed [overflow-wrap:anywhere] [&_h1]:text-base [&_h2]:text-sm [&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold [&_ol]:list-decimal [&_pre]:overflow-auto [&_pre]:rounded-md [&_pre]:bg-muted [&_pre]:p-3 [&_ul]:list-disc [&_:is(ol,ul)]:pl-5">
        <ReactMarkdown skipHtml disallowedElements={["a", "img"]} unwrapDisallowed>{text}</ReactMarkdown>
      </article> : <pre className="m-0 whitespace-pre-wrap px-4 py-3 font-mono text-[11px] leading-relaxed [overflow-wrap:anywhere]">{text}</pre>}
    </div>}
  </section>;
}
