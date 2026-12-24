import { useAgsdlTranslation } from "../../agsdl/useAgsdlTranslation";
import { Button } from "../../ui/Button";
import { SettingsSectionHeader } from "../SettingsSectionHeader";
import { useLaunchFolder } from "./useLaunchFolder";

export function LaunchFolderSettings() {
  const { t } = useAgsdlTranslation();
  const { folder, busy, failed, changeFolder } = useLaunchFolder();

  return <section className="space-y-4">
    <SettingsSectionHeader title={t("agsdl.launch.automaticFolderSettings")} />
    <div className="space-y-3 rounded-xl border border-border/50 bg-card/40 p-4">
      <p className="text-xs text-muted-foreground">{t("agsdl.launch.automaticFolderHelp")}</p>
      {folder && <p className="break-all font-mono text-xs">{folder.path}</p>}
      {failed && <p role="alert" className="text-xs text-destructive">{t("agsdl.launch.automaticFolderError")}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" disabled={busy || (!folder && !failed)} onClick={() => void changeFolder(false)}>
          {t("agsdl.launch.chooseFolder")}
        </Button>
        {(folder?.custom || (!folder && failed)) && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void changeFolder(true)}>
          {t("agsdl.launch.restoreDefaultFolder")}
        </Button>}
      </div>
    </div>
  </section>;
}
