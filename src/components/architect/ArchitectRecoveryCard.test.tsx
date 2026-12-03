import { afterEach, expect, it } from "bun:test";
import { ArchitectRecoveryCard } from "./ArchitectRecoveryCard";
import { createHost } from "./architectLibrary.testSupport";

let view: ReturnType<typeof createHost>;
afterEach(() => view?.unmount());

it("shows recovery diagnostics without document actions", async () => {
  view = createHost();
  await view.render(<ArchitectRecoveryCard name="Revue de code" number={1}
    diagnostics={[{ code: "MISSING_FILE", file: "agents/relecteur.json", pointer: "/instructions", message: "file not found" }]} />);
  const card = document.querySelector("[data-recovery-card]")!;
  expect(card.textContent).toContain("Revue de code · version 1");
  expect(card.textContent).toContain("This version could not be recovered");
  expect(card.textContent).toContain("Its content is kept");
  expect(card.textContent).toContain("Item concerned: Agent “relecteur”");
  expect(card.querySelector("button")).toBeNull();
  const headline = card.cloneNode(true) as HTMLElement;
  headline.querySelectorAll("details").forEach(details => details.remove());
  expect(headline.textContent).not.toContain("agents/relecteur.json");
  expect(card.querySelector("details")?.textContent).toContain("MISSING_FILE · agents/relecteur.json#/instructions · file not found");
});
