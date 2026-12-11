import { useMemo, useState, type FormEvent } from "react";
import { defaultAgentHarness } from "../../services/agsdl/contract";
import { localProjectEdit, projectSettings } from "../../stores/agsdl/projectEdits";
import {
  componentId, emptyNewComponent, mcpSecretNames, planNewComponent, projectSecretFile, usedComponentIds, validateNewComponent,
  type NewComponentField, type NewComponentForm, type NewComponentKind,
} from "../../services/agsdl/newComponent";
import { object, readDocument } from "../../services/agsdl/document";
import { AgsdlUserError } from "../../services/agsdl/userErrors";
import { agsdlSessionKey, useAgsdlStore, type BlueprintDocumentTarget } from "../../stores/useAgsdlStore";
import { agsdlErrorText } from "../agsdl/errorText";
import { DisclosureSummary } from "../agsdl/DisclosureSummary";
import { useAgsdlTranslation } from "../agsdl/useAgsdlTranslation";
import { SpinnerIcon } from "../ui/SpinnerIcon";
import { notify } from "../ui/toastService";
import { ArchitectDialogShell } from "./ArchitectDialogShell";

function harnessForSource(source: string) {
  try { return defaultAgentHarness(source ? readDocument(source).contract : undefined); }
  catch { return defaultAgentHarness(undefined); }
}

function resolveHarness(defaultHarness: NewComponentForm["harness"], selection?: NewComponentForm["harness"]) {
  return selection && (selection !== "argentic" || defaultHarness === "argentic") ? selection : defaultHarness;
}

/**
 * Creates one agent, skill or tool by hand. The files are written through the same project batch
 * as every other edit; the flow is never touched, the author decides where an agent takes part.
 */
export function AddComponentDialog({ kind, target, onClose }: { kind: NewComponentKind; target: BlueprintDocumentTarget; onClose: () => void }) {
  const { t } = useAgsdlTranslation();
  const session = useAgsdlStore(state => state.sessions[agsdlSessionKey(target)]);
  const source = session?.source ?? "";
  const defaultHarness = useMemo(() => harnessForSource(source), [source]);
  const [fields, setForm] = useState({ ...emptyNewComponent, harness: undefined as NewComponentForm["harness"] | undefined });
  const form: NewComponentForm = { ...fields, harness: resolveHarness(defaultHarness, fields.harness) };
  const [busy, setBusy] = useState(false);
  const [applied, setApplied] = useState(false);
  const [error, setError] = useState("");
  const used = useMemo(() => usedComponentIds(session?.source ?? "", kind), [session?.source, kind]);
  const issue = validateNewComponent(kind, form, used);
  const id = componentId(form.name);
  const project = !!session?.project;
  // Only what the author has started to write is judged: an empty field is not yet a mistake.
  const shown = issue && (issue.key !== "empty") ? issue : undefined;
  const reason = issue ? t(`agsdl.architect.add.reason.${issue.field}.${issue.key}`) : undefined;
  const set = (patch: Partial<NewComponentForm>) => setForm(current => ({ ...current, ...patch }));
  const plan = !issue && session?.source ? (() => { try { return planNewComponent(kind, form, session.source, project); } catch { return undefined; } })() : undefined;

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (busy || issue || !session) return;
    setBusy(true); setError("");
    try {
      const store = useAgsdlStore.getState();
      if (!applied) {
        const current = store.sessions[agsdlSessionKey(target)];
        const next = planNewComponent(kind, { ...form, harness: resolveHarness(harnessForSource(current.source), fields.harness) }, current.source, !!current.project);
        if (current.project) {
          // AgSDL keeps an agent under its identifier only: the name the author typed is Macro's, kept beside the project.
          const typed = form.name.trim();
          const settings = kind === "agent" && typed !== next.id
            ? { agentNames: { ...projectSettings(current.project).agentNames, [next.id]: typed } } : undefined;
          const edits = next.changes.map(change => localProjectEdit(current.project!.saved, change));
          const names = kind === "tool" ? mcpSecretNames(form.secretNames) : [];
          if (names.length) {
            const manifest = await store.readProjectFile(target, "agsdl.json");
            if (manifest?.kind !== "text") throw new AgsdlUserError("agsdl.library.fileMissing", "The project manifest is unavailable.");
            const reference = object(readDocument(manifest.text).secrets).file;
            const path = typeof reference === "string" ? projectSecretFile(reference) : `secrets-${next.id}.json`;
            if (!path) throw new AgsdlUserError("agsdl.library.fileMissing", "The secret declarations file is unavailable.");
            const secrets = await store.readProjectFile(target, path);
            if (typeof reference === "string" ? secrets?.kind !== "text" : reference !== undefined || secrets !== null) {
              throw new AgsdlUserError("agsdl.library.fileMissing", "The secret declarations file is unavailable.");
            }
            const declarations = secrets?.kind === "text" ? readDocument(secrets.text) : {};
            if (Object.values(declarations).some(list => !Array.isArray(list) || list.some(name => typeof name !== "string"))) {
              throw new AgsdlUserError("agsdl.library.fileMissing", "The secret declarations file does not contain lists of names.");
            }
            next.files.push({ kind: "write", path, text: JSON.stringify({ ...declarations, [next.id]: names }, null, 2) + "\n" });
            if (reference === undefined) edits.push({
              kind: "edit", path: "agsdl.json",
              change: { op: "set", path: "/secrets", valueJson: JSON.stringify({ file: path }) },
            });
          }
          await store.applyProjectBatch(target, [...next.files, ...edits], settings, current.version);
        } else await store.edit(target, next.changes, current.version);
        setApplied(true);
      }
      await store.save(target);
      notify.success(t(`agsdl.architect.add.${kind}.done`, { name: form.name.trim() }));
      onClose();
    } catch (failure) {
      setError(agsdlErrorText(failure, t));
      setBusy(false);
    }
  };

  const fieldError = (field: NewComponentField) => shown?.field === field
    ? <span role="alert" className="text-xs text-red-500">{reason}</span> : null;
  const label = (name: "name" | "description" | "instructions" | "transport") =>
    t(name === "description" || name === "instructions" ? `agsdl.architect.add.${kind}.${name}` : `agsdl.architect.add.field.${name}`);
  const disabled = busy || applied;
  const title = t(`agsdl.architect.add.${kind}.title`);
  return <ArchitectDialogShell title={title} locked={busy} onClose={onClose}
    footer={<>
      <span className="mr-auto self-center text-[11px] text-muted-foreground">{shown ? undefined : reason}</span>
      <button type="button" disabled={busy} onClick={onClose}>{t("agsdl.cancel")}</button>
      <button type="submit" form="architect-add-component" className="agsdl-action-button is-primary" disabled={busy || !!issue} title={reason}>
        {busy && <SpinnerIcon size={12} />}{t(busy ? "agsdl.architect.add.adding" : applied ? "agsdl.retry" : "agsdl.architect.add.confirm")}
      </button>
    </>}>
    <form id="architect-add-component" className="space-y-3" onSubmit={event => void submit(event)} noValidate>
      <p className="!m-0 text-muted-foreground">{t(`agsdl.architect.add.${kind}.intro`)}</p>
      <label className="agsdl-edit-field">{label("name")}
        <input value={form.name} autoFocus maxLength={80} disabled={disabled} aria-invalid={shown?.field === "name" || undefined}
          placeholder={t(`agsdl.architect.add.${kind}.namePlaceholder`)} onChange={event => set({ name: event.target.value })} />
        {fieldError("name")}
        {!shown && id && id !== form.name.trim() && <span className="text-xs text-muted-foreground">{t(kind === "agent" && project ? "agsdl.architect.add.agentFileName" : "agsdl.architect.add.savedAs", { id })}</span>}
      </label>
      {kind !== "tool" && <label className="agsdl-edit-field">{label("description")}
        <input value={form.description} disabled={disabled} maxLength={200} onChange={event => set({ description: event.target.value })} />
      </label>}
      {kind !== "tool" && <label className="agsdl-edit-field">{label("instructions")}
        <textarea rows={5} value={form.instructions} disabled={disabled} onChange={event => set({ instructions: event.target.value })} />
      </label>}
      {kind === "tool" && <>
        <label className="agsdl-edit-field">{label("transport")}
          <select value={form.transport} disabled={disabled} onChange={event => set({ transport: event.target.value === "local" ? "local" : "remote" })}>
            <option value="remote">{t("agsdl.architect.add.transport.remote")}</option>
            <option value="local">{t("agsdl.architect.add.transport.local")}</option>
          </select>
        </label>
        <label className="agsdl-edit-field">{t(`agsdl.architect.add.tool.address.${form.transport}`)}
          <input value={form.address} disabled={disabled} spellCheck={false} aria-invalid={shown?.field === "address" || undefined}
            placeholder={t(`agsdl.architect.add.tool.addressPlaceholder.${form.transport}`)} onChange={event => set({ address: event.target.value })} />
          {fieldError("address")}
        </label>
        <p className="!m-0 text-xs text-muted-foreground">{t(`agsdl.architect.add.tool.addressHelp.${form.transport}`)}</p>
        {project && <label className="agsdl-edit-field">{t("agsdl.architect.add.tool.secretNames")}
          <input value={form.secretNames} disabled={disabled} spellCheck={false} autoComplete="off"
            aria-invalid={shown?.field === "secretNames" || undefined} placeholder="API_TOKEN"
            onChange={event => set({ secretNames: event.target.value })} />
          {fieldError("secretNames")}
          <span className="text-xs text-muted-foreground">{t("agsdl.architect.add.tool.secretNamesHelp")}</span>
        </label>}
      </>}
      {kind === "agent" && <details className="agsdl-details">
        <DisclosureSummary>{t("agsdl.authoring030.advanced")}</DisclosureSummary>
        <label className="agsdl-edit-field">{t("agsdl.architect.add.field.harness")}
          <select value={form.harness} disabled={disabled} onChange={event => set({ harness: event.target.value as NewComponentForm["harness"] })}>
            {defaultHarness === "argentic" && <option value="argentic">Argentic</option>}
            <option value="codex">Codex</option>
            <option value="claude-code">Claude Code</option>
          </select>
        </label>
        <label className="agsdl-edit-field">{t("agsdl.architect.add.field.access")}
          <select value={form.access} disabled={disabled} onChange={event => set({ access: event.target.value === "workspace" ? "workspace" : "read-only" })}>
            <option value="read-only">{t("agsdl.architect.add.access.readOnly")}</option>
            <option value="workspace">{t("agsdl.architect.add.access.workspace")}</option>
          </select>
        </label>
        <p className="!m-0 text-xs text-muted-foreground">{t("agsdl.architect.add.agent.advancedHelp")}</p>
      </details>}
      {plan && project && plan.files.length > 0 && <details className="agsdl-details">
        <DisclosureSummary>{t("agsdl.viewer.technicalDetails")}</DisclosureSummary>
        <p className="!m-0 text-muted-foreground">{t("agsdl.architect.add.files")}</p>
        <ul className="font-mono text-[11px]">{plan.files.map(file => <li key={file.path} className="break-all">{file.path}</li>)}</ul>
      </details>}
      {error && <p role="alert" className="!m-0 whitespace-pre-line break-words text-red-500">{error}{applied && <> {t("agsdl.architect.add.notSaved")}</>}</p>}
    </form>
  </ArchitectDialogShell>;
}
