import { afterEach, expect, it, spyOn } from "bun:test";
import * as dialog from "../../services/tauriDialog";
import { useArchitectDialogStore } from "../../stores/useArchitectDialogStore";
import * as platform from "../../utils/desktopPlatform";
import { chooseImport } from "./architectLibraryActions";

afterEach(() => useArchitectDialogStore.getState().close());

it("lets macOS select custom archives but rejects unrelated files before inspection", async () => {
  const desktop = spyOn(platform, "getDesktopPlatform").mockReturnValue("macos");
  const open = spyOn(dialog, "open").mockResolvedValueOnce("/tmp/work.agsdl.zip").mockResolvedValueOnce("/tmp/work.AGSDL");
  try {
    await expect(chooseImport(false, "p")).rejects.toMatchObject({ messageKey: "agsdl.architect.import.blocker.invalidArchive" });
    expect(open.mock.calls[0][0]?.filters).toBeUndefined();
    expect(useArchitectDialogStore.getState().dialog).toBeNull();
    await chooseImport(false, "p");
    expect(useArchitectDialogStore.getState().dialog).toEqual({ kind: "import", projectId: "p", path: "/tmp/work.AGSDL" });
  } finally {
    open.mockRestore();
    desktop.mockRestore();
  }
});

it("keeps the archive filter elsewhere and accepts project folders without extensions", async () => {
  const desktop = spyOn(platform, "getDesktopPlatform").mockReturnValue("linux");
  const open = spyOn(dialog, "open").mockResolvedValueOnce(null).mockResolvedValueOnce("/tmp/project");
  try {
    await chooseImport(false, "p");
    expect(open.mock.calls[0][0]?.filters).toEqual([{ name: "AgSDL", extensions: ["agsdl"] }]);
    expect(useArchitectDialogStore.getState().dialog).toBeNull();
    await chooseImport(true, "p");
    expect(open.mock.calls[1][0]).toMatchObject({ directory: true });
    expect(useArchitectDialogStore.getState().dialog?.kind).toBe("import");
  } finally {
    open.mockRestore();
    desktop.mockRestore();
  }
});
