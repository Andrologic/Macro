import { useTranslation } from "react-i18next";
import { useAgsdlTranslation } from "../../agsdl/useAgsdlTranslation";
import { Button } from "../../ui/Button";
import { useLaunchFolder } from "./useLaunchFolder";

export function LaunchFolderSettings() {
  const { t } = useAgsdlTranslation();
  const { t: translate } = useTranslation();
  const { folder, busy, failed, retryRead, changeFolder } = useLaunchFolder();

  return <section className="flex flex-wrap items-center justify-between gap-3 py-3">
    <div className="min-w-0 flex-1 basis-64 space-y-1">
      <h4 className="text-sm font-medium">{t("agsdl.launch.automaticFolderSettings")}</h4>
      {folder && <p className="truncate font-mono text-xs text-muted-foreground" title={folder.path}>{folder.path}</p>}
      {failed && <p role="alert" className="text-xs text-destructive">{t("agsdl.launch.automaticFolderError")}</p>}
    </div>
    <div className="flex flex-wrap gap-2">
      {failed && !folder && <Button size="sm" variant="secondary" disabled={busy} onClick={retryRead}>
        {translate("common.retry")}
      </Button>}
      <Button size="sm" variant="secondary" title={t("agsdl.launch.automaticFolderHelp")} disabled={busy || (!folder && !failed)} onClick={() => void changeFolder(false)}>
        {translate("common.edit")}
      </Button>
      {(folder?.custom || (!folder && failed)) && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void changeFolder(true)}>
        {t("agsdl.launch.restoreDefaultFolder")}
      </Button>}
    </div>
  </section>;
}
