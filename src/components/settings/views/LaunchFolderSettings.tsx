import { useEffect, useState } from "react";
import { architectLaunch } from "../../../services/ipc/architectLaunch";
import { open } from "../../../services/tauriDialog";
import { useAgsdlTranslation } from "../../agsdl/useAgsdlTranslation";
import { Button } from "../../ui/Button";
import { SettingsSectionHeader } from "../SettingsSectionHeader";

export function LaunchFolderSettings() {
  const { t } = useAgsdlTranslation();
  const [folder, setFolder] = useState<Awaited<ReturnType<typeof architectLaunch.getAutomaticFolder>>>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    void architectLaunch.getAutomaticFolder().then(
      value => { if (active) setFolder(value); },
      () => { if (active) setFailed(true); },
    );
    return () => { active = false; };
  }, []);

  const changeFolder = async (reset: boolean) => {
    setBusy(true);
    try {
      const path = reset ? null : await open({ directory: true });
      if (reset || path) {
        setFolder(await architectLaunch.setAutomaticFolder(path));
        setFailed(false);
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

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
