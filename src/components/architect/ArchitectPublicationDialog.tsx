import { useState } from "react";
import type { ArchitectPublication, PublicationState } from "../../services/architectPublication";
import type { VersionKey } from "../../services/ipc/architectLibrary";
import { useAgsdlTranslation } from "../agsdl/useAgsdlTranslation";
import { McpConnections } from "../settings/views/ServerAccessPanels";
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
  const [{ missing, target, requiresMessage }] = useState(() => state ? { missing: [], target: null, requiresMessage: false } : service.transport.describe(version));
  const review = state?.kind === "ready" ? state.review : null;
  const plan = review?.plan;
  const connections = state?.kind === "blocked" && state.blockers.some(b =>
    ["connection_missing", "connection_expired"].includes(b.code)) ? service.connections() : undefined;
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
  return <ArchitectDialogShell wide locked={busy} onClose={onClose}
    title={t(checking ? "agsdl.deploy.check" : target ? "agsdl.deploy.update" : "agsdl.deploy.action")}
    subtitle={`${name} · v${version.number}`}
    footer={<>
      <button type="button" disabled={busy} onClick={onClose}>{t("agsdl.close")}</button>
      {(!state || connections || review || checking || state.kind === "resend") && <button type="submit" disabled={disabled} onClick={submit}>
        {t(unavailable ? "agsdl.retry" : state?.kind === "resend" ? "agsdl.deploy.resend" : checking ? "agsdl.deploy.check" : review ? "agsdl.deploy.confirm" : "agsdl.deploy.prepare")}
      </button>}
    </>}>
    <strong className="block break-all">{server} · {space_id}</strong>
    <p>{t("agsdl.deploy.notice")}</p>
    {unavailable && <p role="alert">{t("agsdl.deploy.unavailable")}</p>}
    {!state && requiresMessage && <label className="block">{t("agsdl.launch.message")}
      <Input required disabled={busy} value={message} onChange={event => setMessage(event.target.value)} />
    </label>}
    {!state && missing.map(field => {
      const props = { required: true, disabled: busy, value: values.get(field.key) ?? "",
        onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
          setValues(new Map(values).set(field.key, event.target.value)) };
      return <label className="block" key={field.key}>{field.key}
        {field.type === "boolean" ? <select {...props}><option value="">—</option>
          <option value="true">true</option><option value="false">false</option></select>
          : <Input {...props} inputMode={field.type === "number" ? "decimal" : "text"} />}
      </label>;
    })}
    {review && plan && <div className="space-y-2 break-all">
      {plan.changes.length > 0 && <strong>{t("agsdl.deploy.changes")} · {plan.changes.join(", ")}</strong>}
      <section><strong>{t("agsdl.deploy.models")}</strong>
        {plan.models.map((m, i) => <div key={i}>{[m.component, m.provider, m.provider_id, m.model_id, m.destination].filter(Boolean).join(" · ")}</div>)}
      </section>
      <section><strong>{t("agsdl.deploy.inputs")}</strong>
        <div className="whitespace-pre-wrap">{review.configuration.start_message}</div>
        {review.configuration.inputs.map(input => <div className="whitespace-pre-wrap" key={input.key}>{input.key} · {String(input.value)}</div>)}
      </section>
      <section><strong>{t("agsdl.deploy.connections")}</strong>
        {plan.connections.map((c, i) => <div key={i}>{[c.component, c.connection_id, c.destination, ...c.secret_names].join(" · ")}</div>)}
      </section>
      <section><strong>{t("agsdl.deploy.permissions")}</strong>
        {plan.permissions.map((p, i) => {
          const id = p.approval_id;
          const detail = [p.component, p.capability, p.access, p.destination, p.subject_sha256].filter(Boolean).join(" · ");
          return id ? <label key={id} className="block"><input type="checkbox" disabled={busy} checked={approvals.includes(id)}
            onChange={event => setApprovals(event.target.checked ? [...approvals, id] : approvals.filter(value => value !== id))} />
            {" "}{t("agsdl.deploy.allow")} · {detail}
            {review.commands.has(id) && <pre dir="ltr" tabIndex={0} className="max-h-64 select-text overflow-auto whitespace-pre-wrap">{review.commands.get(id)}</pre>}
          </label> : <div key={i}>{detail}</div>;
        })}
      </section>
    </div>}
    {state?.kind === "blocked" && <div role="alert">{t("agsdl.deploy.blocked")}
      {state.blockers.map((b, i) => <div key={i}>{[b.component, b.capability, b.connection_id, b.code].filter(Boolean).join(" · ")}</div>)}
    </div>}
    {connections && <McpConnections key={connections.key} panel={connections} />}
    {state?.kind === "rejected" && <p role="alert">{t("agsdl.deploy.rejected")} · {state.code}</p>}
    {checking && <p role="status">{t(state.kind === "pending" ? "agsdl.deploy.pending" : "agsdl.deploy.unknown")}</p>}
    {state?.kind === "applied" && <p role="status">{t(state.suspended ? "agsdl.deploy.suspended" : "agsdl.deploy.applied")}</p>}
  </ArchitectDialogShell>;
}
