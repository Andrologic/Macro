import { afterEach, beforeEach, expect, it } from "bun:test";
import { act } from "react";
import { createExampleDocument } from "../../services/agsdl/examples";
import type { BlueprintDraft, BlueprintVersionSummary, MacroProjectSettings, ProjectView } from "../../services/ipc/architectLibrary";
import { useAgsdlStore } from "../../stores/useAgsdlStore";
import { useArchitectDialogStore } from "../../stores/useArchitectDialogStore";
import { useArchitectLibraryStore } from "../../stores/useArchitectLibraryStore";
import { useArchitectViewStore } from "../../stores/useArchitectViewStore";
import ArchitectLibraryNavigator from "./ArchitectLibraryNavigator";
import ArchitectStrategyPanel from "./ArchitectStrategyPanel";
import { byText, click, createHost, defaultSettings, flush, installNative, removeNative } from "./architectLibrary.testSupport";

const source = createExampleDocument("release").source;
let view: ReturnType<typeof createHost>;
let calls: Array<{ command: string; args: Record<string, unknown> }>;
let settings: MacroProjectSettings;
let revision: number;
let versions: BlueprintVersionSummary[];
let draftState: Partial<BlueprintDraft>;
let saveFailures: number;
const initialLibrary = useArchitectLibraryStore.getState();

const projectView = (): ProjectView => ({
  revision, settings, files: [{ path: "agsdl.json", size: 10, executable: false }, { path: "agents/implement.json", size: 20, executable: false }],
  projection: { source, origins: {} }, diagnostics: [],
});
const draft = (): BlueprintDraft => ({ id: "bp", projectId: "p", name: "Revue de code", revision, origin: null, archived: false,
  conversationId: null, history: null, storageState: "draft", document: { source, annexes: {} }, project: projectView(), ...draftState });

beforeEach(() => {
  calls = [];
  settings = defaultSettings;
  revision = 1;
  versions = [];
  draftState = {};
  saveFailures = 0;
  installNative(async (command, args) => {
    calls.push({ command, args });
    switch (command) {
      case "architect_list_projects": return [{ id: "p", name: "Mes systèmes" }];
      case "architect_list_blueprints": return [{ id: "bp", projectId: "p", name: "Revue de code", revision, origin: null, archived: false, conversationId: null }];
      case "architect_list_versions": return versions;
      case "architect_get_draft": return draft();
      case "plugin:dialog|save": return "/tmp/original.json";
      case "architect_export_original_envelope": return undefined;
      case "architect_get_version": return { ...versions.find(item => item.number === (args.key as { number: number }).number)!, project: { ...projectView(), settings: { ...settings, hiddenAgentIds: [] } } };
      case "architect_save_draft": {
        if (saveFailures-- > 0) throw new Error("disk full");
        const batch = args.batch as { settings?: Partial<MacroProjectSettings> };
        settings = { ...settings, ...batch.settings };
        revision += 1;
        return projectView();
      }
      default: throw new Error(`Unexpected command ${command}`);
    }
  });
});
afterEach(() => {
  view?.unmount();
  removeNative();
  useArchitectLibraryStore.setState(initialLibrary);
  useAgsdlStore.setState({ sessions: {} });
  useArchitectDialogStore.setState({ dialog: null });
  useArchitectViewStore.setState({ views: {} });
  try { localStorage.clear(); } catch { /* not available */ }
});

const mount = async () => {
  view = createHost();
  await view.render(<><ArchitectLibraryNavigator /><ArchitectStrategyPanel /></>);
  await flush();
  await click(document.querySelector('nav section[aria-label="Mes systèmes"] button'));
  await click(document.querySelector('nav button[title="Revue de code"]'));
  await flush();
};
const panel = () => document.querySelector("aside")!;
const dialog = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].at(-1)!;
const closeDetails = () => click(dialog().querySelector('button[aria-label="Close"]'));
const openDetails = async (label: string) => {
  await click(panel().querySelector('button[aria-label="More actions"]'));
  await click(byText('[role="menuitem"]', label));
};
const headerButtons = () => [...panel().querySelectorAll("header button")].map(button => button.textContent?.trim()).filter(Boolean);

it("shows what the AgSDL viewer contains before any system is opened", async () => {
  view = createHost();
  await view.render(<ArchitectStrategyPanel />);

  expect(panel().querySelector("header h2")?.textContent).toBe("Flow");
  expect(panel().querySelector('[data-empty-state="panel"]')?.textContent).toContain("Select a system to see its flow.");
  expect(panel().querySelector('[role="tab"]')).toBeNull();
});

it("keeps the draft status aligned with Systems and gives the canvas the whole panel", async () => {
  await mount();
  const header = panel().querySelector("header")!;
  expect(document.querySelector("nav > header")?.classList.contains("architect-panel-heading")).toBe(true);
  const heading = header.querySelector(".architect-panel-heading");
  expect(heading?.textContent).toContain("Revue de code");
  expect(heading?.querySelector('[role="status"]')?.textContent).toBe("Draft · saved");
  expect(header.querySelector('[role="status"]')?.textContent).toBe("Draft · saved");
  expect(headerButtons()).not.toContain("Save version");
  expect(panel().querySelector(".agsdl-viewer-header summary")).toBeNull();
  expect(panel().querySelector('[role="tab"], [role="tabpanel"]')).toBeNull();
  expect(panel().querySelectorAll(".agsdl-graph-node").length).toBeGreaterThan(0);
});

it("downloads the original of an editable draft with a missing migration resource", async () => {
  draftState.project = {
    ...projectView(),
    diagnostics: [{ code: "MIGRATION_RESOURCE", file: "missing.txt", pointer: "", message: "File not found" }],
  };
  await mount();
  await click(byText("button", "Download original", panel()));
  await flush();
  expect(calls.find(call => call.command === "architect_export_original_envelope")?.args)
    .toEqual({ blueprintId: "bp", revision, number: null, destination: "/tmp/original.json" });
});

it("lists agents as plain rows that open the same card as a block of the graph", async () => {
  await mount();
  await openDetails("Agents");
  const list = dialog().querySelector('ul[aria-label="Agents"]')!;
  expect(list.querySelectorAll("li")).toHaveLength(2);
  expect(list.textContent).toContain("implement");
  expect(list.textContent).toContain("used in the flow");
  expect(dialog().querySelector(".agsdl-graph-node")).toBeNull();
  await click(list.querySelector("li button"));
  expect(dialog()?.textContent).toContain("implement");
});

it("shows the name an author gave an agent, while the identifier stays what the files use", async () => {
  settings = { ...defaultSettings, agentNames: { implement: "Rédacteur du correctif" } };
  await mount();
  await openDetails("Agents");
  const row = dialog().querySelector('ul[aria-label="Agents"] li button')!;
  expect(row.textContent).toContain("Rédacteur du correctif");
  expect(row.querySelector("strong")?.textContent).toBe("Rédacteur du correctif");
  await click(row);
  expect(dialog()?.textContent).toContain("Rédacteur du correctif");
});

it("says plainly when a kind of item is absent", async () => {
  await mount();
  await openDetails("Skills");
  expect(dialog().textContent).toContain("This system uses no skill.");
  await closeDetails();
  await openDetails("Tools");
  expect(dialog().textContent).toContain("This system uses no tool server.");
});

it("hides an agent's thread from Operate with a checkbox that saves at once, as a Macro setting", async () => {
  await mount();
  await openDetails("Agents");
  await click(dialog().querySelector('ul[aria-label="Agents"] li button'));
  const details = dialog();
  expect(details.querySelector("section[aria-label='In Operate']")?.textContent).toContain("A Macro setting");
  const toggle = details.querySelector<HTMLButtonElement>('[role="switch"]')!;
  expect(toggle.labels?.[0]?.textContent).toBe("Hide this thread in Operate");
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  await click(toggle);
  await flush();
  const save = calls.find(call => call.command === "architect_save_draft")!;
  expect(save.args).toMatchObject({ blueprintId: "bp", expectedRevision: 1, batch: { files: [], settings: { hiddenAgentIds: ["implement"] } } });
  expect(details.querySelector('[role="status"]')?.textContent).toBe("Saved");
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(settings.hiddenAgentIds).toEqual(["implement"]);
  await click(details.querySelector('button[aria-label="Close"]'));
  expect(dialog().querySelector('ul[aria-label="Agents"]')?.textContent).toContain("Hidden in Operate");
  // The block of the graph carries the same small sign, and only for that agent.
  await closeDetails();
  const marked = [...panel().querySelectorAll(".agsdl-graph-node")].filter(node => node.querySelector('[aria-label="Hidden in Operate"]'));
  expect(marked).toHaveLength(1);
  expect(marked[0].textContent).toContain("implement");
});

it("keeps the previous switch state and offers a retry when the setting could not be saved", async () => {
  await mount();
  await openDetails("Agents");
  await click(dialog().querySelector('ul[aria-label="Agents"] li button'));
  const details = dialog();
  saveFailures = 1;
  const toggle = details.querySelector('[role="switch"]')!;
  await click(toggle);
  await flush();
  expect(details.querySelector('[role="alert"]')?.textContent).toContain("The setting was not saved.");
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(settings.hiddenAgentIds).toEqual([]);
  await click(byText("button", "Retry", details));
  await flush();
  expect(details.querySelector('[role="alert"]')).toBeNull();
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(settings.hiddenAgentIds).toEqual(["implement"]);
});

it("opens files in a read-only dialog and keeps the flow mounted", async () => {
  await mount();
  const canvas = panel().querySelector(".agsdl-canvas");
  await openDetails("Files");
  expect(dialog().textContent).toContain("Read only. To change an item");
  expect(dialog().querySelector("textarea")).toBeNull();
  expect(panel().querySelector(".agsdl-canvas")).toBe(canvas);
  await closeDetails();
  expect(dialog()).toBeUndefined();
  expect(panel().querySelector(".agsdl-canvas")).toBe(canvas);
});

it("shows a saved version read only, with its note and Adapt, while save and export stay in chat", async () => {
  versions = [{ blueprintId: "bp", number: 2, revision: 1, note: "First line\nSecond line, a longer explanation of what changed.", storageState: "archive", createdAt: "2026-11-22T10:00:00Z" }];
  await mount();
  await openDetails("Versions");
  const back = document.querySelector('[role="menuitem"][aria-label="Back to system actions"]');
  await click(back);
  expect(byText('[role="menuitem"]', "Launch settings")).toBeDefined();
  await click(byText('[role="menuitem"]', "Versions"));
  expect(byText('[role="menuitemradio"]', "Draft")?.getAttribute("aria-checked")).toBe("true");
  expect(document.querySelector('[role="menuitemradio"][aria-checked="false"]')?.textContent).toContain("Nov 22");
  await click(document.querySelector('[role="menuitemradio"][aria-checked="false"]'));
  await flush();
  const header = panel().querySelector("header")!;
  expect(header.querySelector('[role="status"]')?.textContent).toContain("Version 2");
  expect(header.querySelector('[role="status"]')?.textContent).toContain("read-only");
  expect(header.textContent).toContain("First line");
  expect(headerButtons().filter(label => ["Adapt", "Export", "Save version"].includes(label!))).toEqual(["Adapt"]);
  expect(header.querySelector("button[aria-label='More actions']")).not.toBeNull();
  const system = document.querySelector<HTMLButtonElement>('nav button[title="Revue de code"]')!;
  expect(system.getAttribute("aria-current")).toBe("page");
  await click(system);
  expect(useArchitectLibraryStore.getState().versionNumber).toBe(2);
  await openDetails("Versions");
  expect(document.querySelector('[role="menuitemradio"][aria-checked="true"]')?.textContent).toContain("Version 2");
  await click(byText('[role="menuitemradio"]', "Draft"));
  expect(panel().querySelector('header [role="status"]')?.textContent).toContain("Draft");
  await openDetails("Versions");
  await click(document.querySelector('[role="menuitemradio"][aria-checked="false"]'));
  await click(byText("button", "Show more", header));
  await click(byText("button", "Back to draft", header));
  expect(panel().querySelector('header [role="status"]')?.textContent).toContain("Draft");
});

it("replaces the editor with a recovery card for a draft that could not be recovered", async () => {
  draftState = { storageState: "recovery", project: undefined };
  await mount();
  expect(panel().querySelector("[data-recovery-card]")).not.toBeNull();
  expect(panel().querySelector('[role="tab"]')).toBeNull();
  expect(headerButtons()).not.toContain("Save version");
  expect(panel().textContent).toContain("This draft could not be recovered");
});

it("does not open the save-version dialog from the panel", async () => {
  await mount();
  const event = new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true });
  await act(async () => panel().querySelector("header")!.dispatchEvent(event));
  expect(event.defaultPrevented).toBe(false);
  expect(useArchitectDialogStore.getState().dialog).toBeNull();
});

it("states where an adapted draft comes from, by the origin's name", async () => {
  draftState = { origin: { blueprintId: "bp", number: 1 } };
  versions = [{ blueprintId: "bp", number: 1, revision: 1, note: null, storageState: "archive" }];
  await mount();
  expect(panel().querySelector("header")?.textContent).toContain("Adapted from version 1 of “Revue de code”");
});

it("says a draft comes from a version to repair, with what to do next", async () => {
  draftState = { origin: { blueprintId: "bp", number: 1 } };
  versions = [{ blueprintId: "bp", number: 1, revision: 1, note: null, storageState: "recovery" }];
  await mount();
  expect(panel().querySelector("header")?.textContent).toContain("Comes from a version to repair. Fix the issues shown, then save a version.");
});

const emptySource = '{"contract":"agsdl-0.4.0","id":"blank","title":"Blank","agents":{}}';
const withoutAgents = () => ({ ...projectView(), projection: { source: emptySource, origins: {} } });

it("opens each empty component list in its own dialog", async () => {
  draftState = { document: { source: emptySource, annexes: {} }, project: withoutAgents() };
  await mount();
  for (const [label, text] of [["Agents", "This system contains no agent."], ["Skills", "This system uses no skill."], ["Tools", "This system uses no tool server."]]) {
    await openDetails(label);
    expect(dialog().querySelector("header strong")?.textContent).toBe(label);
    expect(dialog().querySelector(".agsdl-graph-node")).toBeNull();
    expect(dialog().textContent).toContain(text);
    await closeDetails();
  }
});

it("shows the same panels when the draft has no project files, as in the legacy library", async () => {
  draftState = { document: { source: emptySource, annexes: {} }, project: undefined };
  await mount();
  await openDetails("Agents");
  expect(dialog().querySelector(".agsdl-graph-node")).toBeNull();
  expect(dialog().textContent).toContain("This system contains no agent.");
  expect(byText("button", "Add an agent", dialog())).toBeDefined();
  // Skills are files of the project: without project files they are not offered.
  await closeDetails();
  await openDetails("Skills");
  expect(dialog().textContent).toContain("This system uses no skill.");
  expect(byText("button", "Add a skill", dialog())).toBeUndefined();
});

it("offers to add an agent by hand on the draft, and not on a saved version", async () => {
  draftState = { document: { source: emptySource, annexes: {} }, project: withoutAgents() };
  versions = [{ blueprintId: "bp", number: 1, revision: 0, note: null, storageState: "archive" }];
  await mount();
  await openDetails("Agents");
  expect(byText("button", "Add an agent", dialog())).toBeDefined();
  await closeDetails();
  await act(async () => useArchitectLibraryStore.getState().selectVersion(1));
  await flush();
  await openDetails("Agents");
  expect(byText("button", "Add an agent", dialog())).toBeUndefined();
});

it("opens launch settings in a dialog and saves changes at once", async () => {
  await mount();
  await openDetails("Launch settings");
  expect(dialog().querySelector("header strong")?.textContent).toBe("Launch settings");
  expect(dialog().querySelector(".agsdl-graph-node")).toBeNull();
  const text = dialog().textContent ?? "";
  expect(text).toContain("Working folder");
  expect(text).toContain("Each run gets its own folder");
  expect(text).toContain("Require a start message");
  expect(text).toContain("Entry message hint");
  const folder = dialog().querySelector<HTMLSelectElement>("select")!;
  await act(async () => { folder.value = "atLaunch"; folder.dispatchEvent(new Event("change", { bubbles: true })); });
  await flush();
  expect(settings.workingFolderMode).toBe("atLaunch");
  expect(dialog().textContent).toContain("The person who launches chooses the folder.");
  expect(dialog().querySelector('button[aria-label="Rename system"]')).toBeNull();
});

it("shows when the draft matches the latest version", async () => {
  versions = [
    { blueprintId: "bp", number: 1, revision: 0, note: null, storageState: "archive" },
    { blueprintId: "bp", number: 2, revision: 1, note: null, storageState: "archive" },
  ];
  await mount();
  const header = panel().querySelector("header")!;
  expect(header.querySelector('[role="status"]')?.textContent).toBe("Draft · same as version 2");
  const event = new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true });
  await act(async () => header.dispatchEvent(event));
  expect(useArchitectDialogStore.getState().dialog).toBeNull();
});

it("updates the draft status after a change since the latest version", async () => {
  versions = [{ blueprintId: "bp", number: 1, revision: 1, note: null, storageState: "archive" }];
  await mount();
  // A change made after the version: Macro's settings are saved with the draft and with each version.
  await openDetails("Launch settings");
  const box = dialog().querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await act(async () => box.click());
  await flush();
  expect(panel().querySelector("header")?.querySelector('[role="status"]')?.textContent).toBe("Draft · saved");
});

it("never ignores a version that cannot become an archive when comparing the draft", async () => {
  versions = [{ blueprintId: "bp", number: 1, revision: 1, note: null, storageState: "recovery" }];
  await mount();
  expect(panel().querySelector("header")?.querySelector('[role="status"]')?.textContent).toBe("Draft · saved");
});

it("preserves the full blueprint name in the tooltip of the compact header", async () => {
  const name = "Revue de code approfondie avec relecture croisée et rapport final";
  draftState = { name };
  await mount();
  const title = panel().querySelector("header h2")!;
  expect(title.getAttribute("title")).toBe(name);
  expect(title.className).toContain("truncate");
});

it("keeps the location of an agent's instructions file under a collapsed detail", async () => {
  const doc = JSON.parse(source);
  doc.agents.implement.instructions = { uri: "agents/implement/instructions.md" };
  const text = JSON.stringify(doc);
  draftState = { document: { source: text, annexes: {} }, project: { ...projectView(), projection: { source: text, origins: {} } } };
  await mount();
  await openDetails("Agents");
  await click([...dialog().querySelectorAll('ul[aria-label="Agents"] li button')].find(button => button.textContent?.includes("implement")));
  const details = dialog();
  expect(details.textContent).toContain("The text is in a file of the project.");
  const where = [...details.querySelectorAll("details")].find(item => item.querySelector("summary")?.textContent?.includes("Where it is stored"))!;
  expect(where).toBeDefined();
  expect(where.open).toBe(false);
  expect(where.textContent).toContain("agents/implement/instructions.md");
  // Outside the collapsed details (this one and the advanced properties), the path is not shown.
  const clone = details.cloneNode(true) as HTMLElement;
  clone.querySelectorAll("details").forEach(item => item.remove());
  expect(clone.textContent).not.toContain("agents/implement/instructions.md");
});
