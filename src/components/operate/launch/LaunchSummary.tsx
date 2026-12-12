import { ChevronDown } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import type { BlueprintVersionSummary } from "../../../services/ipc/architectLibrary";
import { useAgsdlTranslation } from "../../agsdl/useAgsdlTranslation";
import { Button } from "../../ui/Button";
import { Select } from "../../ui/Select";
import { SpinnerIcon } from "../../ui/SpinnerIcon";
import { baseName, selectClass } from "./launchModel";

interface FolderControls {
  selectedFolder: string | null;
  automaticFolder?: string;
  disabled?: boolean;
  onChooseFolder: () => void;
  onUseAutomatic?: () => void;
}

export function LaunchFolderField({ selectedFolder, automaticFolder, disabled, onChooseFolder, onUseAutomatic }: FolderControls) {
  const { t } = useAgsdlTranslation();
  return <div className="flex flex-wrap items-end gap-x-3 gap-y-2">
    <div className="min-w-0 flex-1 basis-44 space-y-1">
      <p className="!m-0 text-[11px] text-muted-foreground">
        {t(!selectedFolder && automaticFolder ? "agsdl.launch.automaticFolder" : "agsdl.launch.folder")}
      </p>
      <p className="!m-0 break-all font-mono text-[11px]">
        {selectedFolder ?? automaticFolder ?? t("agsdl.launch.folderNone")}
      </p>
      {!selectedFolder && automaticFolder && <p className="!m-0 text-[11px] text-muted-foreground">{t("agsdl.launch.automaticFolderHelp")}</p>}
    </div>
    <div className="flex flex-wrap gap-2">
      {selectedFolder && onUseAutomatic && <Button size="sm" variant="ghost" disabled={disabled} onClick={onUseAutomatic}>
        {t("agsdl.launch.useAutomaticFolder")}
      </Button>}
      <Button size="sm" variant="secondary" disabled={disabled} onClick={onChooseFolder}>
        {t("agsdl.launch.chooseFolder")}
      </Button>
    </div>
  </div>;
}

/**
 * "Version · place · moment" on one line, with the details one click away.
 */
export function LaunchSummary({ versions, versionNumber, note, showFolder, folderControls, checking, disabled, onVersion, children, scheduled = false, compact = false }: {
  compact?: boolean;
  scheduled?: boolean;
  versions: readonly BlueprintVersionSummary[];
  versionNumber: number;
  note: string | null;
  showFolder: boolean;
  folderControls: FolderControls;
  checking: boolean;
  disabled?: boolean;
  onVersion: (number: number) => void;
  /** Settings that depend on what the check found, such as replaced models. */
  children?: ReactNode;
}) {
  const { t } = useAgsdlTranslation();
  const [open, setOpen] = useState(false);
  const panel = useId();
  const latest = Math.max(...versions.map(version => version.number));
  const label = t(scheduled ? "agsdl.schedule.systemVersion" : "agsdl.library.version", { number: versionNumber });
  const segments: Array<{ text: string; warn?: boolean }> = [
    { text: versionNumber === latest ? label : t("agsdl.launch.olderVersion", { version: label }), warn: versionNumber !== latest },
    ...(!scheduled ? [{ text: t("agsdl.inbox.local") }, { text: t("agsdl.launch.now") }] : []),
  ];
  if (showFolder && folderControls.selectedFolder) segments.push({ text: baseName(folderControls.selectedFolder) });
  else if (showFolder && !folderControls.automaticFolder) segments.push({ text: t("agsdl.launch.folderNone"), warn: true });
  return <section aria-label={t("agsdl.launch.summary")} className="rounded-md border border-border">
    <button type="button" className="flex min-h-8 w-full items-center gap-2 px-3 py-1.5 text-left text-xs" aria-expanded={open} aria-controls={panel}
      onClick={() => setOpen(value => !value)}>
      <span className={`min-w-0 flex-1 ${compact ? "break-words" : "truncate"}`}>
        {checking && <SpinnerIcon size={12} className="mr-1.5 inline align-[-2px]" />}
        {segments.map((segment, index) => <span key={index}>
          {index > 0 && <span className="text-muted-foreground"> · </span>}
          <span className={segment.warn ? "font-semibold text-foreground" : undefined}>{segment.text}</span>
        </span>)}
      </span>
      <span className="shrink-0 text-muted-foreground">{t(compact ? "agsdl.launch.edit" : "agsdl.launch.summarySettings")}</span>
      <ChevronDown size={14} aria-hidden="true" className={`shrink-0 transition-transform ${open ? "rotate-180" : ""}`} />
    </button>
    {open && <div id={panel} className="space-y-3 border-t border-border px-3 py-3">
      <div className="space-y-1">
        <label htmlFor={`${panel}-version`} className="block text-muted-foreground">{t("agsdl.launch.versionLabel")}</label>
        <Select id={`${panel}-version`} className={selectClass} value={versionNumber} disabled={disabled}
          onChange={event => onVersion(Number(event.target.value))}>
          {versions.map(option => <option key={option.number} value={option.number}>
            {t("agsdl.library.version", { number: option.number })}{option.number === latest ? ` · ${t("agsdl.launch.latest")}` : ""}{option.note ? ` · ${option.note}` : ""}
          </option>)}
        </Select>
        {note && <p className="!m-0 whitespace-pre-wrap break-words pt-1 text-muted-foreground">{note}</p>}
      </div>
      <dl className="!m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <dt className="text-muted-foreground">{t("agsdl.launch.where")}</dt><dd className="!m-0">{t("agsdl.inbox.local")}</dd>
        <dt className="text-muted-foreground">{t("agsdl.launch.when")}</dt><dd className="!m-0">{t(scheduled ? "agsdl.inbox.scheduled" : "agsdl.launch.now")}</dd>
      </dl>
      {showFolder && <LaunchFolderField {...folderControls} />}
      {children}
    </div>}
  </section>;
}
