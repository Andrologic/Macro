import { useEffect, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import { ArrowLeft, Bot, ChevronRight, CircleHelp, Flag, Layers, MessageSquarePlus, Pencil, Terminal, UserCheck, X } from "lucide-react";
import { Dialog } from "../ui/Dialog";
import { DiscardChangesDialog } from "./DiscardChangesDialog";
import { useAgsdlTranslation } from "./useAgsdlTranslation";
import { agsdlSessionKey, useAgsdlStore, type BlueprintDocumentTarget, type AgsdlSession } from "../../stores/useAgsdlStore";
import { agentPropertyLocks030, componentProperties, projectComponentProperties, propertyChanges, type ComponentProperties } from "../../services/agsdl/componentProperties";
import { object, pointerPart, scanSource } from "../../services/agsdl/document";
import { authoringFields030, authoringValues030, patchAuthoringValue030, updateAuthoringField030, type AuthoringField030 } from "../../services/agsdl/authoringFields030";
import { DisclosureSummary } from "./DisclosureSummary";
import type { ViewerCard, ViewerPromptSource } from "../../services/agsdl/viewer";

type ResolveBlockReference = (path: string) => { title: string; performer?: string; kind?: string; open?: () => void } | undefined;

function StepIcon({ kind, size }: { kind?: string; size: number }) {
  const Icon = kind === "approval" ? UserCheck : kind === "call" ? Terminal : kind === "compose" || kind === "join" ? Layers : kind === "end" ? Flag : kind === "unresolved" ? CircleHelp : Bot;
  return <Icon size={size} aria-hidden="true" />;
}

export function ComponentDetails030({ title, target, card, canEdit = true, canRetrySave = canEdit, children, onClose, onAttach, onBack, resolveReference, stepPosition }: {
  title: string; target: BlueprintDocumentTarget; card?: ViewerCard; canEdit?: boolean; canRetrySave?: boolean; children: ReactNode; onClose: () => void; onAttach?: () => Promise<void>; onBack?: () => void;
  resolveReference?: ResolveBlockReference;
  stepPosition?: { index: number; count: number };
}) {
  const { t } = useAgsdlTranslation();
  const session = useAgsdlStore(state => state.sessions[agsdlSessionKey(target)]);
  const [draft, setDraft] = useState<{ properties: ComponentProperties; values: string[]; lineInputs: Record<string, string>; version: string; persistedRevision: number }>();
  const [busy, setBusy] = useState(false), [applied, setApplied] = useState(false), [error, setError] = useState("");
  const [discard, setDiscard] = useState<"close" | "edit">();
  const values = draft ? authoringValues030(draft.properties.fields, draft.values, draft.lineInputs) : [];
  const locks = draft ? agentPropertyLocks030(draft.properties.fields, values) : undefined;
  const dirty = draft?.properties.fields.some((field, index) => field.value !== values[index]);
  const block = card && ["agent", "call", "approval", "compose", "join"].includes(card.kind) ? card : undefined;
  const close = () => { if (!busy) { if (dirty && !applied) setDiscard("close"); else onClose(); } };
  const canSubmit = !busy && dirty && session?.status === "draft" && !session.saving && !session.draftConflict
    && (applied ? canRetrySave && session.dirty && session.version === draft?.version && session.persistedRevision === draft.persistedRevision : canEdit);
  const save = async () => {
    if (!draft || !canSubmit) return;
    setBusy(true); setError("");
    try {
      const store = useAgsdlStore.getState();
      const current = store.sessions[agsdlSessionKey(target)];
      if (current?.version !== draft.version || current.persistedRevision !== draft.persistedRevision) throw new Error("conflict");
      if (!applied) {
        const changes = propertyChanges(draft.properties.fields, authoringValues030(draft.properties.fields, draft.values, draft.lineInputs, true));
        if (!changes.length) { setDraft(undefined); return; }
        await store.edit(target, changes, draft.version);
        setDraft({ ...draft, version: useAgsdlStore.getState().sessions[agsdlSessionKey(target)].version }); setApplied(true);
      }
      await store.save(target); setDraft(undefined); setApplied(false);
    } catch (cause) { setError(t(cause instanceof Error && cause.message === "conflict" ? "agsdl.viewer.editConflict" : "agsdl.edition030.editFailed")); }
    finally { setBusy(false); }
  };
  const update = (index: number, value: string) => {
    if (draft && !locks?.locked(index)) setDraft({ ...draft, values: values.map((old, i) => i === index ? value : old),
      lineInputs: Object.fromEntries(Object.entries(draft.lineInputs).filter(([key]) => !key.startsWith(`${index}:`))) });
  };
  const openEditor = async () => {
    if (!card || !session) return;
    setBusy(true); setError("");
    try {
      const store = useAgsdlStore.getState();
      const project = session.project;
      const properties = project && "blueprintId" in target
        ? await projectComponentProperties(project.saved, card, path => store.readProjectFile(target, path))
        : componentProperties(session.source, card);
      if (useAgsdlStore.getState().sessions[agsdlSessionKey(target)]?.version !== session.version) throw new Error("conflict");
      setDraft({ properties, values: properties.fields.map(field => field.value), lineInputs: {}, version: session.version, persistedRevision: session.persistedRevision });
    } catch {
      setError(t("agsdl.edition030.editFailed"));
    } finally {
      setBusy(false);
    }
  };
  const editButton = !draft && canEdit && session?.status === "draft" && <button
    className={block ? "agsdl-block-edit" : "agsdl-icon-button"}
    title={t("agsdl.viewer.editComponent")} aria-label={t("agsdl.viewer.editComponent")}
    disabled={busy || session.saving || (session.project && session.project.graphVersion !== session.version)}
    onClick={() => void openEditor()}><Pencil size={14} aria-hidden="true" />
    <span className={block ? undefined : "sr-only"}>{t(block ? "agsdl.launch.edit" : "agsdl.viewer.editComponent")}</span></button>;
  const readingBlock = !!block && !draft;
  return <Dialog title={title} onClose={close} closeOnBackdropClick
    panelClassName={readingBlock ? "agsdl-detail-modal agsdl-block-detail-modal" : "agsdl-detail-modal"}
    backdropClassName={`fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4 ${readingBlock ? "bg-black/65 backdrop-blur-[2px]" : ""}`}>
    <header><div className="min-w-0">
      {block && (stepPosition || !readingBlock) && <div className="mb-1 text-xs font-medium text-muted-foreground">
        {stepPosition && t("agsdl.authoring030.stepPosition", stepPosition)}
        {!readingBlock && <>{stepPosition && " · "}{t(`agsdl.authoring030.options.${block.kind}`)}</>}
      </div>}
      <strong className={readingBlock ? "block break-words text-xl leading-tight" : block ? "block break-words text-lg leading-tight" : "break-words"}>{title}</strong>
    </div><div className="agsdl-header-actions">
      {!draft && onBack && <button className="agsdl-icon-button" onClick={onBack} title={t("agsdl.viewer.backToComponent")} aria-label={t("agsdl.viewer.backToComponent")}><ArrowLeft size={15} /><span className="sr-only">{t("agsdl.viewer.backToComponent")}</span></button>}
      {!block && editButton}
      <button className="agsdl-icon-button" disabled={busy} onClick={close} title={t("agsdl.close")} aria-label={t("agsdl.close")}><X size={15} /><span className="sr-only">{t("agsdl.close")}</span></button></div></header>
    <div className="agsdl-inspector-body">
      {draft ? <form className="agsdl-exact-form" id="agsdl-exact-form" onSubmit={event => { event.preventDefault(); void save(); }}>
        <p className="agsdl-muted">{t("agsdl.authoring030.draftHint")}</p>
        {draft.properties.shared && <p className="agsdl-muted">{t("agsdl.viewer.sharedProperties")}</p>}
        {(locks?.referenceChanged || locks?.definitionChanged) && <p role="status">{t(locks.referenceChanged ? "agsdl.authoring030.ownerChangeHint" : "agsdl.authoring030.definitionChangeHint")}</p>}
        <BusinessFields030 fields={draft.properties.fields} values={values} disabled={busy || applied} locked={locks?.locked} onChange={nextValues => {
          const next = agentPropertyLocks030(draft.properties.fields, nextValues);
          if (!(next.referenceChanged && next.definitionChanged)) setDraft({ ...draft, values: nextValues });
        }} onLinesChange={(field, value) => { if (!locks?.locked(field.index)) setDraft({ ...draft, lineInputs: { ...draft.lineInputs, [`${field.index}:${field.path}`]: value } }); }} />
        {draft.properties.fields.map((field, index) => field.label === "model" ? <Model030 key={field.path}
          value={values[index]} disabled={busy || applied || !!locks?.locked(index)} onChange={value => update(index, value)} /> : null)}
      </form> : <>
        {block && <StepOverview card={block} target={target} session={session} resolveReference={resolveReference} />}
        {session && card && <BusinessFields030 fields={readProperties030(session.source, card, !!session.project)} block={block} />}
        {children}
      </>}
      {error && <p role="alert">{error}</p>}
      {applied && error && <p>{t("agsdl.viewer.editSaveFailed")}</p>}
    </div>
    {(draft || onAttach || (block && editButton)) && <footer>{draft ? <>
      <button disabled={busy} onClick={() => { if (applied) close(); else if (dirty) setDiscard("edit"); else setDraft(undefined); }}>{t("agsdl.cancel")}</button>
      <button form="agsdl-exact-form" type="submit" disabled={!canSubmit}>{t(applied ? "agsdl.retry" : "agsdl.authoring030.saveDraft")}</button>
    </> : <>
      {block && editButton}
      {onAttach && <button className={readingBlock ? "agsdl-action-button is-primary" : "agsdl-action-button"} disabled={busy} onClick={() => { setBusy(true); void onAttach().then(onClose).catch(() => setError(t("agsdl.actionFailed"))).finally(() => setBusy(false)); }}><MessageSquarePlus size={14} aria-hidden="true" />{t("agsdl.attachToChat")}</button>}
    </>}</footer>}
    {discard && <DiscardChangesDialog onCancel={() => setDiscard(undefined)} onDiscard={() => { if (discard === "close") onClose(); else setDraft(undefined); setDiscard(undefined); }} />}
  </Dialog>;
}

function StepOverview({ card, target, session, resolveReference }: {
  card: ViewerCard; target: BlueprintDocumentTarget; session?: AgsdlSession; resolveReference?: ResolveBlockReference;
}) {
  const { t } = useAgsdlTranslation();
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  const description = typeof card.details.description === "string" ? card.details.description.trim() : "";
  const sources = card.promptSources ?? [];
  const routes = card.edition030?.routes ?? [];
  const agent = card.participant;
  const agentOwner = card.static030?.agent?.agentPath ?? card.edition030?.agentPath ?? agent?.target;
  const kindLabel = t(`agsdl.authoring030.options.${card.kind}`);
  // Routes that share a condition read as one branch: "if approved → these steps".
  const branches = routes.reduce<Array<{ key: string; condition?: string; routes: typeof routes }>>((groups, route) => {
    const key = route.role === "error" ? "error" : `branch:${route.key ?? ""}`;
    const group = groups.find(item => item.key === key);
    if (group) group.routes.push(route);
    else groups.push({ key, condition: route.role === "error" ? t("agsdl.link.onError") : route.key ? t("agsdl.link.branch", { name: route.key }) : undefined, routes: [route] });
    return groups;
  }, []);
  const singleNext = routes.length === 1 && routes[0].role === "normal" && !routes[0].key && routes[0].targetKind !== "terminal";
  return <div className="agsdl-step-overview">
    {description && <p className="agsdl-step-description">{description}</p>}
    <div className="agsdl-step-context">
      <p className="agsdl-step-who">
        <span className="agsdl-step-tile"><StepIcon kind={card.kind} size={16} /></span>
        <span className="agsdl-step-who-text">
          <strong>{agent ? (agentOwner && resolveReference?.(agentOwner)?.title) || agent.label : kindLabel}</strong>
          {agent && <span>{kindLabel}</span>}
        </span>
      </p>
      {routes.length > 0 && <section className="agsdl-step-flow">
        <h2>{t(singleNext ? "agsdl.authoring030.nextStep" : "agsdl.authoring030.stepRoutes")}</h2>
        <ul className="agsdl-step-routes">
          {/* A condition is the header of its destinations: one label per branch, however many steps follow it. */}
          {branches.map((branch, index) => <li key={`${branch.key}:${index}`} className={[branch.condition && "has-condition", branch.key === "error" && "is-error"].filter(Boolean).join(" ") || undefined}>
            {branch.condition && <span className="agsdl-step-condition">{branch.condition}</span>}
            <div className="agsdl-step-targets">
              {branch.routes.map((route, position) => {
                const destination = route.target ? resolveReference?.(route.target) : undefined;
                const ends = route.targetKind === "terminal" || route.targetKind === "output";
                const unresolved = !ends && !destination;
                const title = destination?.title || route.targetName || t(route.targetKind === "terminal" ? "agsdl.authoring030.endOfFlow" : "agsdl.viewer.unresolved");
                const content = <>
                  <span className="agsdl-step-tile"><StepIcon kind={ends ? "end" : unresolved ? "unresolved" : destination?.kind} size={14} /></span>
                  <span className="agsdl-step-target-text">
                    <strong>{title}</strong>
                    {destination?.performer && <span>{destination.performer}</span>}
                  </span>
                </>;
                const state = ends ? "is-end" : unresolved ? "is-unresolved" : undefined;
                return destination?.open ? <button key={`${route.path}:${position}`} type="button" className="agsdl-step-target" onClick={destination.open}
                  aria-label={`${t("agsdl.authoring030.openStep")} · ${title}${branch.condition ? ` · ${branch.condition}` : ""}`}>
                  {content}<ChevronRight size={14} aria-hidden="true" />
                </button> : <div key={`${route.path}:${position}`} className={state ? `agsdl-step-target ${state}` : "agsdl-step-target"}>{content}</div>;
              })}
            </div>
          </li>)}
        </ul>
      </section>}
    </div>
    {sources.length > 0 && <details className="agsdl-step-instructions" onToggle={event => setInstructionsOpen(event.currentTarget.open)}>
      <DisclosureSummary>{t("agsdl.authoring030.agentInstructions")}</DisclosureSummary>
      {instructionsOpen && <div className="agsdl-step-instruction-content">
        {sources.map((source, index) => <StepInstruction key={JSON.stringify([agsdlSessionKey(target), session?.version, source.uri, index])}
          source={source} target={target} session={session} />)}
      </div>}
    </details>}
  </div>;
}

/** Project projections express local resource URIs relative to the assembled document. */
function instructionPath(uri: string) {
  try {
    const path = decodeURIComponent(uri.split(/[?#]/, 1)[0]);
    if (/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(path) || path.includes("\\") || [...path].some(character => character < " ")) return;
    const parts: string[] = [];
    for (const part of path.split("/")) {
      if (part === "..") {
        if (parts.pop() === undefined) return;
      } else if (part && part !== ".") parts.push(part);
    }
    return parts.join("/") || undefined;
  } catch {
    return undefined;
  }
}

function StepInstruction({ source, target, session }: { source: ViewerPromptSource; target: BlueprintDocumentTarget; session?: AgsdlSession }) {
  const { t } = useAgsdlTranslation();
  const [fileText, setFileText] = useState<string | null>();
  const path = source.uri && instructionPath(source.uri);
  const blueprintId = session?.project && "blueprintId" in target ? target.blueprintId : undefined;
  const number = "blueprintId" in target ? target.number : undefined;
  useEffect(() => {
    if (!blueprintId || !path) return;
    let active = true;
    useAgsdlStore.getState().readProjectFile({ blueprintId, number }, path).then(
      file => { if (active) setFileText(file?.kind === "text" ? file.text : null); },
      () => { if (active) setFileText(null); },
    );
    return () => { active = false; };
  }, [blueprintId, number, path]);
  const value = source.kind === "text" ? source.text
    : source.kind === "structured" ? source.valueJson
    : path && (blueprintId ? fileText : session?.annexes[path]);
  if (source.kind === "uri" && path && blueprintId && fileText === undefined) {
    return <p className="agsdl-muted" role="status">{t("agsdl.loading")}</p>;
  }
  if (typeof value !== "string" || !value.trim()) return <p className="agsdl-muted">{t("agsdl.authoring030.instructionsUnavailable")}</p>;
  if (source.mediaType === "text/markdown" || path && /\.md(?:own)?$/i.test(path)) {
    return <div className="agsdl-step-instruction-markdown">
      <ReactMarkdown skipHtml disallowedElements={["a", "img"]} unwrapDisallowed>{value}</ReactMarkdown>
    </div>;
  }
  return <p className="agsdl-step-instruction-text">{value}</p>;
}

function Model030({ value, disabled, onChange }: { value: string; disabled: boolean; onChange: (value: string) => void }) {
  const { t } = useAgsdlTranslation();
  let model: Record<string, unknown>;
  try { const parsed = value.trim() ? scanSource(value).tree : {}; if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null; model = object(parsed); } catch { return null; }
  const change = (key: string, input: string) => {
    onChange(patchAuthoringValue030(value, `/${key}`, input ? JSON.stringify(input) : undefined));
  };
  return <fieldset disabled={disabled}><legend>{t("agsdl.macroConfig.title")}</legend><p>{t("agsdl.edition030.modelHint")}</p>
    {(["name", "effort"] as const).map(key => <label className="agsdl-edit-field" key={key}><span>{t(key === "name" ? "agsdl.macroConfig.model" : "agsdl.edition030.effort")}</span>
      <input value={typeof model[key] === "string" ? model[key] as string : ""} placeholder={t("agsdl.edition030.harnessDefault")} onChange={event => change(key, event.target.value)} /></label>)}
  </fieldset>;
}

function BusinessFields030({ fields, values = fields.map(field => field.value), disabled, locked, onChange, onLinesChange, block }: {
  fields: ComponentProperties["fields"]; values?: string[]; disabled?: boolean; locked?: (index: number) => boolean; onChange?: (values: string[]) => void; onLinesChange?: (field: AuthoringField030, value: string) => void;
  block?: ViewerCard;
}) {
  const { t } = useAgsdlTranslation();
  const controls = authoringFields030(fields, values);
  let first = true;
  return <>
    {(["general", "mission", "instructions", "information", "choices", "instance", "join"] as const).map(group => {
      if (block && group === "instructions") return null;
      const members = controls.filter(field => field.group === group && (onChange || field.value) && (!block ||
        !["title", "workType", "description", "agent"].includes(field.label) && !(block.edition030?.routes.length && field.label === "destination")));
      const resources = group === "information" ? fields.findIndex(field => field.label === "resources") : -1;
      const choices = group === "choices" ? fields.findIndex(field => field.label === "next") : -1;
      if (!members.length && !(onChange && (resources >= 0 || choices >= 0))) return null;
      // The first group sits right under the header: a rule above it would separate nothing.
      const top = first; first = false;
      const locations = members.filter(field => field.label === "uri");
      const renderField = (field: (typeof members)[number]) => !onChange ? <div className="mt-2" key={`${field.index}:${field.path}`}>
        {!(block && members.length === 1 && field.label === group) && <div className="mb-1 text-xs text-muted-foreground">{t(`agsdl.authoring030.fields.${field.label}`)}{field.name && !/^\d+$/.test(field.name) ? ` · ${field.name}` : ""}</div>}
        <div className="whitespace-pre-wrap break-words leading-relaxed">{field.kind === "select" ? field.optionLabels ? field.optionLabels[field.value] ?? field.value : t(`agsdl.authoring030.options.${field.value}`, { defaultValue: field.value }) : field.value}</div>
      </div> : <label className="agsdl-edit-field" style={{ marginTop: 8, gap: 4 }} key={`${field.index}:${field.path}`}>
          <span>{t(`agsdl.authoring030.fields.${field.label}`)}{field.name && !/^\d+$/.test(field.name) ? ` · ${field.name}` : ""}</span>
          {field.kind === "select" ? <select value={field.value} disabled={disabled || locked?.(field.index)} onChange={event => onChange(updateAuthoringField030(values, field, event.target.value))}>
              {!["workType", "joinMode", "destination"].includes(field.label) && <option value="">{t("agsdl.authoring030.default")}</option>}
              {field.label === "destination" && !field.options?.includes(field.value) && <option value={field.value} disabled>{field.value || t("agsdl.authoring030.default")}</option>}
              {field.options?.map(value => <option key={value} value={value}>{field.optionLabels ? field.optionLabels[value] : t(`agsdl.authoring030.options.${value}`)}</option>)}
            </select> : ["multiline", "lines"].includes(field.kind) ? <textarea rows={3} value={field.value} disabled={disabled || locked?.(field.index)} onChange={event => field.kind === "lines" ? onLinesChange?.(field, event.target.value) : onChange(updateAuthoringField030(values, field, event.target.value))} />
              : <input value={field.value} inputMode={field.kind === "integer" ? "numeric" : undefined} disabled={disabled || locked?.(field.index)} onChange={event => onChange(updateAuthoringField030(values, field, event.target.value))} />}
        </label>;
      const primary = block
        ? group === "mission" && (typeof block.details.description !== "string" || !block.details.description.trim())
        : ["general", "instructions", "mission"].includes(group);
      const content = <>
        {["instructions", "mission", "information", "instance", "join"].includes(group) && <p className="agsdl-muted">{t(`agsdl.authoring030.hints.${group}`)}</p>}
        {/* Where a text lives (a file of the project, an address) is a detail: it stays one click away. */}
        {members.filter(field => field.label !== "uri").map(renderField)}
        {locations.length > 0 && <>
          {!onChange && <p className="agsdl-muted">{t(locations.every(field => /^[a-z][a-z0-9+.-]*:\/\//i.test(field.value)) ? "agsdl.authoring030.location.web" : "agsdl.authoring030.location.file")}</p>}
          <details className="agsdl-details"><DisclosureSummary>{t("agsdl.authoring030.location.details")}</DisclosureSummary>
            {locations.map(renderField)}
          </details>
        </>}
        {onChange && resources >= 0 && <AddProperty030 kind="resource" disabled={disabled || locked?.(resources)} value={values[resources]} onChange={value => onChange(values.map((old, i) => i === resources ? value : old))} />}
        {onChange && choices >= 0 && <AddProperty030 kind="choice" disabled={disabled || locked?.(choices)} value={values[choices]} onChange={value => onChange(values.map((old, i) => i === choices ? value : old))} />}
      </>;
      const heading = t(`agsdl.authoring030.groups.${group}`);
      return <details key={group} className="agsdl-details" open={primary}
        style={top && !block ? { minWidth: 0, marginTop: 0, paddingTop: 0, borderTopWidth: 0 } : { minWidth: 0 }}>
        <DisclosureSummary>{heading}</DisclosureSummary>
        {content}
      </details>;
    })}
  </>;
}

function AddProperty030({ kind, disabled, value, onChange }: { kind: "resource" | "choice"; disabled?: boolean; value: string; onChange: (value: string) => void }) {
  const { t } = useAgsdlTranslation();
  const [name, setName] = useState("");
  const [mode, setMode] = useState("value");
  let record: Record<string, unknown>;
  try {
    const parsed: unknown = value ? scanSource(value).tree : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    record = object(parsed);
    if (kind === "choice" && (Object.hasOwn(record, "step") || Object.hasOwn(record, "output"))) return null;
  } catch { return null; }
  return <details className="agsdl-details"><DisclosureSummary>{t(`agsdl.authoring030.add.${kind}`)}</DisclosureSummary>
    <label className="agsdl-edit-field"><span>{t(`agsdl.authoring030.name.${kind}`)}</span><input value={name} disabled={disabled} onChange={event => setName(event.target.value)} /></label>
    {kind === "resource" && <label className="agsdl-edit-field"><span>{t("agsdl.authoring030.sourceKind")}</span><select value={mode} disabled={disabled} onChange={event => setMode(event.target.value)}>{["value", "ref", "uri"].map(mode => <option key={mode} value={mode}>{t(`agsdl.authoring030.sources.${mode}`)}</option>)}</select></label>}
    <button type="button" className="agsdl-action-button" disabled={disabled || !name.trim() || Object.hasOwn(record, name)} onClick={() => {
      const path = `/${pointerPart(name)}`;
      onChange(patchAuthoringValue030(value, path, kind === "resource" ? JSON.stringify({ [mode]: "" }) : "[]")); setName("");
    }}>{t("agsdl.authoring030.add.confirm")}</button>
  </details>;
}

function readProperties030(source: string, card: ViewerCard, project: boolean): ComponentProperties["fields"] {
  try { return componentProperties(source, card, project).fields; } catch { return []; }
}
