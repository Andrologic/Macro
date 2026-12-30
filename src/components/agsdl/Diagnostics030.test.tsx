import { expect, it } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Diagnostics030 } from "./Diagnostics030";

it("finds a diagnostic by a phrase from its localized explanation alone", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Diagnostics030 issues={[
      { rule: "JOIN", details: "Missing branch", targets: [] },
      { rule: "PARSE", details: "Invalid JSON", targets: [] },
    ]} onSelect={() => {}} />));
    expect(container.textContent).toContain("Invalid JSON");
    const input = container.querySelector("input")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "PARALLEL WORK");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.textContent).toContain("Check how parallel work is gathered.");
    expect(container.textContent).toContain("Missing branch");
    expect(container.textContent).not.toContain("Invalid JSON");
  } finally {
    act(() => root.unmount());
  }
});
