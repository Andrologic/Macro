import { ChevronDown, TriangleAlert } from "lucide-react";
import { diagnosticIssue } from "../../services/agsdl/itemIssues";
import type { ProjectDiagnostic } from "../../services/ipc/architectLibrary";
import { useAgsdlTranslation } from "../agsdl/useAgsdlTranslation";

export function ArchitectRecoveryCard({ name, number, diagnostics, technical = [] }: {
  name: string;
  number: number | null;
  diagnostics: readonly ProjectDiagnostic[];
  /** Messages with no location, shown only as technical detail. */
  technical?: readonly string[];
}) {
  const { t } = useAgsdlTranslation();
  const issues = diagnostics.map(diagnosticIssue);
  const first = issues.find(issue => issue.name);
  return <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-y-auto px-6 py-8 text-center text-xs" data-recovery-card>
    <p className="m-0 text-[11px] text-muted-foreground">{number === null
      ? t("agsdl.architect.recovery.captionDraft", { name }) : t("agsdl.architect.recovery.caption", { name, number })}</p>
    <TriangleAlert size={22} className="text-amber-500" aria-hidden="true" />
    <h3 className="m-0 text-sm font-semibold">{t(number === null ? "agsdl.architect.recovery.titleDraft" : "agsdl.architect.recovery.title")}</h3>
    <p className="m-0 max-w-md leading-relaxed text-muted-foreground">{t("agsdl.architect.recovery.body")}</p>
    {first?.name && <p className="m-0 max-w-md">{t("agsdl.architect.recovery.why", { item: t(`agsdl.architect.saveVersion.item.${first.kind}`, { name: first.name }) })}</p>}
    {(issues.length > 0 || technical.length > 0) && <details className="agsdl-details w-full max-w-md text-left">
      <summary className="flex cursor-pointer items-center justify-between gap-2 py-1 text-xs font-medium">{t("agsdl.viewer.technicalDetails")}<ChevronDown size={14} aria-hidden="true" /></summary>
      <ul className="space-y-1 font-mono text-[11px]">
        {issues.map((issue, index) => <li key={index} className="break-words">{issue.technical}</li>)}
        {technical.map((line, index) => <li key={`t${index}`} className="break-words">{line}</li>)}
      </ul>
    </details>}
  </div>;
}
