import { useState } from "react";
import { sameServerBinding } from "../../services/operateServerSelection";
import { openServerItem } from "../../services/operateWorkspace";
import { useAppStore } from "../../stores/useAppStore";
import type { ArchitectPublication, PublicationState } from "../../services/architectPublication";
import type { VersionKey } from "../../services/ipc/architectLibrary";
import { useAgsdlTranslation } from "../agsdl/useAgsdlTranslation";
import { McpConnections } from "../settings/views/ServerAccessPanels";
import { EntryPrompt } from "../agsdl/EntryPrompt";
import { Input } from "../ui/Input";
import { ArchitectDialogShell } from "./ArchitectDialogShell";

export function ArchitectPublicationDialog({ service, version, name, onClose }: {
  service: ArchitectPublication; version: VersionKey; name: string; onClose: () => void;
}) {
  const { t } = useAgsdlTranslation();
  const [state, setState] = useState<PublicationState | null>(() => service.pendingVersion(version) !== undefined ? { kind: "unknown" } : null);
  const [busy, setBusy] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [message, setMessage] = useState("");
  const [values, setValues] = useState(new Map<string, string>());
  const [approvals, setApprovals] = useState<string[]>([]);
  const { server, space_id } = service.transport;
  const [{ missing, target, requiresMessage, entryPrompt }] = useState(() => state ? { missing: [], target: null, requiresMessage: false, entryPrompt: undefined } : service.transport.describe(version));
  const review = state?.kind === "ready" ? state.review : null;
  const plan = review?.plan;
  const fieldLabel = (key: string) => missing.find(field => field.key === key)?.label?.trim() || key;
  const capability = (code: string) => t(`agsdl.inbox.server.consent.${code}`);
  const destination = (url: string | null) => url && <div>
    <span className="text-muted-foreground">{t("agsdl.deploy.review.endpoint")} · </span>
    <bdi dir="ltr" className="select-text">{url}</bdi>
  </div>;
  const connections = state?.kind === "blocked" && state.blockers.some(b =>
    ["connection_missing", "connection_expired"].includes(b.code)) ? service.connections() : undefined;
  const [binding] = useState(() => service.inventoryBinding());
  const canView = () => {
    const current = service.inventoryBinding();
    return !!current && !!binding && sameServerBinding(binding, current);
  };
  function close() {
    if (busy) return;
    if (review) void service.discard(review);
    onClose();
  }
  function viewDeployment() {
    if (!binding || state?.kind !== "applied") return;
    if (!canView()) { setUnavailable(true); return; }
    onClose();
    useAppStore.getState().setMode("Implement");
    openServerItem({ binding, kind: "deployment", deploymentId: state.deploymentId, minimumRevision: state.revision });
  }
  const checking = state?.kind === "pending" || state?.kind === "unknown";
  const disabled = busy || (!state && requiresMessage && !message.trim()) || (!state && missing.some(field => !values.get(field.key)?.trim()))
    || plan?.permissions.some(p => p.approval_id && !approvals.includes(p.approval_id));
  async function submit() {
    setBusy(true);
    setUnavailable(false);
    try {
      setState(await (state?.kind === "resend" ? service.resend(version) : checking ? service.receipt(version) : review
        ? service.confirm(version, review, approvals) : service.prepare(version, values, message)));
    } catch {
      setUnavailable(true);
    } finally {
      setBusy(false);
    }
  }
  return <ArchitectDialogShell wide locked={busy} onClose={close}
    title={t(checking ? "agsdl.deploy.check" : target ? "agsdl.deploy.update" : "agsdl.deploy.action")}
    subtitle={`${name} · v${version.number}`}
    footer={<>
      <button type="button" disabled={busy} onClick={close}>{t("agsdl.close")}</button>
      {state?.kind === "applied" && canView() &&
        <button type="button" className="is-primary" onClick={viewDeployment}>{t("agsdl.deploy.viewInOperate")}</button>}
      {(!state || connections || review || checking || state.kind === "resend") && <button type="submit" disabled={disabled} onClick={submit}>
        {t(unavailable ? "agsdl.retry" : state?.kind === "resend" ? "agsdl.deploy.resend" : checking ? "agsdl.deploy.check" : review ? "agsdl.deploy.confirm" : "agsdl.deploy.prepare")}
      </button>}
    </>}>
    <strong className="block break-all">{server} · {space_id}</strong>
    <p>{t("agsdl.deploy.notice")}</p>
    {unavailable && <p role="alert">{t("agsdl.deploy.unavailable")}</p>}
    {!state && entryPrompt && <EntryPrompt prompt={entryPrompt} />}
    {!state && requiresMessage && <label className="block">{t("agsdl.launch.message")}
      <Input required disabled={busy} value={message} onChange={event => setMessage(event.target.value)} />
    </label>}
    {!state && missing.map(field => {
      const props = { required: true, disabled: busy, value: values.get(field.key) ?? "",
        onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
          setValues(new Map(values).set(field.key, event.target.value)) };
      return <label className="block [overflow-wrap:anywhere]" key={field.key}>{fieldLabel(field.key)}
        {field.type === "boolean" ? <select className="block w-full" {...props}>
          <option value="">{t("agsdl.launch.fields.chooseBoolean")}</option>
          <option value="true">{t("agsdl.launch.fields.yes")}</option>
          <option value="false">{t("agsdl.launch.fields.no")}</option>
        </select>
          : <Input {...props} inputMode={field.type === "number" ? "decimal" : "text"} />}
      </label>;
    })}
    {review && plan && <div className="space-y-3 [overflow-wrap:anywhere]">
      {plan.deployment.base_revision !== null && <section className="space-y-1 rounded-md bg-muted/50 p-2">
        <strong>{t("agsdl.deploy.review.revision", { from: plan.deployment.base_revision, to: plan.deployment.next_revision })}</strong>
        {plan.changes.length > 0 && <div>{t("agsdl.deploy.changes")} · {plan.changes.map(change => change === "version"
          ? t("agsdl.library.version", { number: plan.source.version }) : t(`agsdl.deploy.${change}`)).join(" · ")}</div>}
        <div className="text-muted-foreground">{t("agsdl.deploy.review.next")}</div>
      </section>}
      {plan.models.length > 0 && <section className="space-y-1">
        <strong>{t("agsdl.deploy.models")}</strong>
        {plan.models.map((m, i) => <div key={i}>
          <div>{[m.component, m.provider === "macro_ai" ? "Macro AI" : t("agsdl.deploy.review.owner"), m.provider_id, m.model_id].filter(Boolean).join(" · ")}</div>
          {destination(m.destination)}
        </div>)}
      </section>}
      {(review.configuration.start_message || review.configuration.inputs.length > 0) && <section>
        <strong>{t("agsdl.deploy.inputs")}</strong>
        {review.configuration.start_message && <div className="whitespace-pre-wrap">{t("agsdl.launch.message")} · {review.configuration.start_message}</div>}
        {review.configuration.inputs.map(input => <div className="whitespace-pre-wrap" key={input.key}>
          {fieldLabel(input.key)} · {typeof input.value === "boolean"
            ? t(input.value ? "agsdl.launch.fields.yes" : "agsdl.launch.fields.no") : input.value}
        </div>)}
      </section>}
      {plan.connections.length > 0 && <section className="space-y-1">
        <strong>{t("agsdl.deploy.connections")}</strong>
        {plan.connections.map((c, i) => <div key={i}>
          <div>{c.component} · {c.connection_id}</div>
          {destination(c.destination)}
          {c.secret_names.length > 0 && <div>{t("agsdl.deploy.review.secrets")} · {c.secret_names.join(" · ")}</div>}
        </div>)}
      </section>}
      {plan.permissions.length > 0 && <section className="space-y-1.5">
        <strong>{t("agsdl.deploy.permissions")}</strong>
        {plan.permissions.map((p, i) => {
          const id = p.approval_id;
          const effect = p.capability === "private_files" ? t(`agsdl.deploy.review.${p.access}`) : capability(p.capability);
          const detail = <>
            {p.component} · {effect}
            {destination(p.destination)}
            {p.subject_sha256 && <div className="select-text font-mono text-[11px] text-muted-foreground">SHA-256 · {p.subject_sha256}</div>}
          </>;
          return id ? <label key={id} className="block rounded-md border border-border p-2">
            <input type="checkbox" disabled={busy} checked={approvals.includes(id)}
              onChange={event => setApprovals(event.target.checked ? [...approvals, id] : approvals.filter(value => value !== id))} />
            {" "}{t("agsdl.deploy.allow")} · {detail}
            {review.commands.has(id) && <pre dir="ltr" tabIndex={0} className="mt-1 max-h-64 select-text overflow-auto whitespace-pre-wrap bg-muted p-2">{review.commands.get(id)}</pre>}
          </label> : <div key={i}>{detail}</div>;
        })}
      </section>}
    </div>}
    {state?.kind === "blocked" && <div role="alert" className="space-y-2 [overflow-wrap:anywhere]">
      {t("agsdl.deploy.blocked")}
      {state.blockers.map((b, i) => <div key={i}>
        <strong>{[b.component, b.capability && capability(b.capability), b.connection_id].filter(Boolean).join(" · ")}</strong>
        <div>{t(`agsdl.deploy.review.${b.code}`)}</div>
      </div>)}
    </div>}
    {connections && <McpConnections key={connections.key} panel={connections} />}
    {state?.kind === "rejected" && <p role="alert">
      {["plan_changed", "capability_unavailable", "validation_failed"].includes(state.code)
        ? t(`agsdl.deploy.review.${state.code}`) : t("agsdl.deploy.rejected")} · <code>{state.code}</code>
    </p>}
    {checking && <p role="status">{t(state.kind === "pending" ? "agsdl.deploy.pending" : "agsdl.deploy.unknown")}</p>}
    {state?.kind === "applied" && <p role="status">{t(state.suspended ? "agsdl.deploy.suspended" : "agsdl.deploy.applied")}</p>}
  </ArchitectDialogShell>;
}
