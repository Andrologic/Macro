import { executionInput } from "../../services/agsdl/executionView";
import { readLaunchFields } from "../../services/agsdl/launchFields";
import { projectSettings } from "../../stores/agsdl/projectEdits";
import { agsdlSessionKey, useAgsdlStore, type BlueprintDocumentTarget } from "../../stores/useAgsdlStore";
import { useAgsdlTranslation } from "../agsdl/useAgsdlTranslation";
import { Icon } from "../ui/Icon";

export function ArchitectLaunchPreview({ target }: { target: BlueprintDocumentTarget }) {
  const { t } = useAgsdlTranslation();
  const project = useAgsdlStore(state => state.sessions[agsdlSessionKey(target)]?.project);
  if (!project?.view.projection) {
    return <p className="m-0 px-4 py-6 text-xs text-muted-foreground" role="status">{t("agsdl.architect.launch.unavailable")}</p>;
  }

  const settings = projectSettings(project);
  const fields = readLaunchFields(settings.launchFields);
  // Operate shows fields or a start message only when a flow has an entry point.
  const { hasEntry } = executionInput(project.view.projection.source);
  const launchFields = hasEntry ? fields?.fields : undefined;
  const needsMessage = hasEntry && !launchFields && (settings.startMessageRequired ?? true);
  const hint = (launchFields || needsMessage) ? settings.entryMessageHint?.trim() : undefined;
  const chooseFolder = settings.workingFolderMode === "atLaunch";

  return <div className="min-w-0 space-y-3 px-4 py-4 text-xs">
    <section className="rounded-lg border border-border">
      <h3 className="m-0 flex items-center gap-2 px-3 pt-3 text-xs font-semibold">
        <Icon name="list-todo" size={14} className="shrink-0 text-muted-foreground" />
        {t("agsdl.architect.launch.prepare")}
      </h3>
      <div className="space-y-2 px-3 pb-3 pt-2">
        {fields && !hasEntry && <p className="m-0 text-amber-500">{t("agsdl.launch.fields.noEntry")}</p>}
        {launchFields ? <ul className="m-0 divide-y divide-border rounded-md border border-border">
          {launchFields.map(field => <li key={field.key} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-2.5 py-2">
            <span className="min-w-0 flex-1 break-words font-medium">{field.label}</span>
            <span className="text-muted-foreground">{t(`agsdl.launch.fields.types.${field.type}`)}</span>
            <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
              {t(field.required ? "agsdl.launch.fields.required" : "agsdl.architect.launch.optionalField")}
            </span>
          </li>)}
        </ul> : <p className="m-0">{t(needsMessage ? "agsdl.architect.launch.prepareMessage" : "agsdl.architect.launch.startMessageOptional")}</p>}
        {hint && <div className="rounded-md bg-muted/50 px-3 py-2">
          <h4 className="m-0 text-[11px] font-medium text-muted-foreground">{t("agsdl.instructions")}</h4>
          <p className="mb-0 mt-1 whitespace-pre-wrap break-words leading-relaxed">{hint}</p>
        </div>}
      </div>
    </section>
    <section className="flex items-start gap-2 rounded-lg border border-border px-3 py-2.5">
      <Icon name="folder" size={14} className="mt-0.5 shrink-0 text-muted-foreground" />
      <div className="min-w-0">
        <h3 className="m-0 font-semibold">{t("agsdl.library.workingFolderMode")}</h3>
        <p className="mb-0 mt-1 text-muted-foreground">{t(chooseFolder ? "agsdl.library.folderAtLaunch" : "agsdl.architect.launch.folderHelp.perExecution")}</p>
      </div>
    </section>
  </div>;
}
