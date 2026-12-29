import { expect, it, mock } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";

it("retries a failed read and recovers the custom launch folder without writing", async () => {
  const folder = { path: "/projects/custom", custom: true };
  const getAutomaticFolder = mock(async () => folder)
    .mockRejectedValueOnce(new Error("Temporarily unavailable"));
  const setAutomaticFolder = mock(async () => folder);
  const open = mock(async () => null);
  const translation = () => ({ t: (key: string) => key });
  mock.module("react-i18next", () => ({ useTranslation: translation }));
  mock.module("../../agsdl/useAgsdlTranslation", () => ({ useAgsdlTranslation: translation }));
  mock.module("../../../services/ipc/architectLaunch", () => ({
    architectLaunch: { getAutomaticFolder, setAutomaticFolder },
  }));
  mock.module("../../../services/tauriDialog", () => ({ open }));

  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    const { LaunchFolderSettings } = await import("./LaunchFolderSettings");
    await act(async () => root.render(<LaunchFolderSettings />));
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    const retry = Array.from(container.querySelectorAll("button"))
      .find(button => button.textContent === "common.retry");
    expect(retry).toBeDefined();
    await act(async () => retry?.click());

    expect(container.textContent).toContain(folder.path);
    expect(container.textContent).not.toContain("common.retry");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(getAutomaticFolder).toHaveBeenCalledTimes(2);
    expect(open).not.toHaveBeenCalled();
    expect(setAutomaticFolder).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    mock.restore();
  }
});
