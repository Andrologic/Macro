import i18n from "../../i18n";
import { architectLibrary } from "../../services/ipc/architectLibrary";
import { open, save } from "../../services/tauriDialog";
import { getDesktopPlatform } from "../../utils/desktopPlatform";
import { useArchitectDialogStore } from "../../stores/useArchitectDialogStore";
import { agsdlErrorText } from "../agsdl/errorText";
import { notify } from "../ui/toastService";
import { exportFileName } from "./ArchitectExportDialog";
import { prepareSystemResources } from "../../services/agsdl/systemResources";
import { AgsdlUserError } from "../../services/agsdl/userErrors";
import { agsdlSessionKey, useAgsdlStore } from "../../stores/useAgsdlStore";
import { confirmedBlueprintDraft, useArchitectLibraryStore } from "../../stores/useArchitectLibraryStore";

const t = () => i18n.getFixedT(null, "agsdl");

/** Pick a .agsdl file or a project folder, then open the import preview. Nothing is written yet. */
export async function chooseImport(directory: boolean, projectId: string): Promise<void> {
  // NSOpenPanel can disable valid archives when the custom extension is
  // unknown to macOS. Check the selection before handing it to inspection.
  const macFile = !directory && getDesktopPlatform() === "macos";
  const path = await open({
    directory,
    title: macFile ? t()("agsdl.architect.menu.importFile") : undefined,
    filters: directory || macFile ? undefined : [{ name: "AgSDL", extensions: ["agsdl"] }],
  });
  if (path && !directory && !path.toLowerCase().endsWith(".agsdl")) {
    throw new AgsdlUserError("agsdl.architect.import.blocker.invalidArchive", "Choose an .agsdl archive.");
  }
  if (path) useArchitectDialogStore.getState().open({ kind: "import", path, projectId });
}

/** A resource import is a single revision-checked save of new, non-executable files. */
export async function importSystemResources(files: File[], target: { blueprintId: string; version: string }): Promise<void> {
  const { blueprintId, version } = target;
  const documentTarget = { blueprintId };
  const store = useAgsdlStore.getState();
  const session = store.sessions[agsdlSessionKey(documentTarget)];
  const isCurrent = () => {
    const draft = confirmedBlueprintDraft(useArchitectLibraryStore.getState());
    return draft?.id === blueprintId && !draft.archived;
  };
  if (!isCurrent() || !session?.project || session.status !== "draft" || session.version !== version ||
      session.saving || session.dirty || session.draftConflict)
    throw new AgsdlUserError("agsdl.viewer.editConflict", "The draft changed before importing resources.");
  const changes = await prepareSystemResources(files, session.project.saved.files);
  await store.applyProjectBatch(documentTarget, changes, undefined, version, isCurrent, true);
  notify.success(t()("agsdl.architect.resources.added"));
}

/** Save the original legacy blueprint draft or version exactly as it was stored. */
export async function downloadOriginal(input: { blueprintId: string; revision: number; number: number | null; name: string }): Promise<void> {
  const translate = t();
  try {
    const destination = await save({
      defaultPath: `${exportFileName(input.name, input.number ?? undefined)}.json`,
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (!destination) return;
    await architectLibrary.exportOriginalEnvelope(input.blueprintId, input.revision, input.number, destination);
    notify.success(translate("agsdl.architect.recovery.downloaded"));
  } catch (error) {
    notify.error(translate("agsdl.architect.recovery.downloadFailed"), { description: agsdlErrorText(error, translate) });
  }
}
