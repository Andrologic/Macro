import { afterEach, beforeEach, expect, it } from "bun:test";
import { act } from "react";
import { macroServerContract } from "../../../contracts/macro-pilot/v2/macro-server/validate.mjs";
import capabilities from "../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-capabilities-personal.json";
import { ArchitectPublication, type PublicationTransport } from "../../services/architectPublication";
import { createDemoRuntime } from "../../demo/runtime";
import { createExampleDocument } from "../../services/agsdl/examples";
import type { BlueprintDraft, BlueprintVersionSummary, MacroProjectSettings, ProjectView } from "../../services/ipc/architectLibrary";
import { useAgsdlStore } from "../../stores/useAgsdlStore";
import { useArchitectDialogStore } from "../../stores/useArchitectDialogStore";
import { useArchitectLibraryStore } from "../../stores/useArchitectLibraryStore";
import { useArchitectLaunchStore } from "../../stores/useArchitectLaunchStore";
import { useArchitectViewStore } from "../../stores/useArchitectViewStore";
import ArchitectLibraryNavigator from "./ArchitectLibraryNavigator";
import { ArchitectBlueprintPanel } from "./ArchitectBlueprintPanel";
import { byText, click, createHost, defaultSettings, flush, installNative, removeNative } from "./architectLibrary.testSupport";

const source = createExampleDocument("release").source;
let view: ReturnType<typeof createHost>;
let calls: Array<{ command: string; args: Record<string, unknown> }>;
let settings: MacroProjectSettings;
let revision: number;
let versions: BlueprintVersionSummary[];
let freeze: Promise<void> | undefined;
let draftState: Partial<BlueprintDraft>;
const initialLibrary = useArchitectLibraryStore.getState();
const initialLaunch = useArchitectLaunchStore.getState();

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
  freeze = undefined;
  draftState = {};
  useArchitectLaunchStore.setState({ window: null, open: version => useArchitectLaunchStore.setState({ window: { version } }) });
  installNative(async (command, args) => {
    calls.push({ command, args });
    switch (command) {
      case "architect_list_projects": return [{ id: "p", name: "Mes systèmes" }];
      case "architect_list_blueprints": return [{ id: "bp", projectId: "p", name: "Revue de code", revision, origin: null, archived: false, conversationId: null }];
      case "architect_list_versions": return versions;
      case "architect_validate_draft": return projectView();
      case "architect_save_version": {
        await freeze;
        const saved = { blueprintId: "bp", number: 7, revision, note: null, storageState: "archive" } as const;
        versions = [saved, ...versions];
        return saved;
      }
      case "architect_get_draft": return draft();
      case "plugin:dialog|save": return "/tmp/original.json";
      case "architect_export_original_envelope": return undefined;
      case "architect_get_version": return { ...versions.find(item => item.number === (args.key as { number: number }).number)!, project: { ...projectView(), settings: { ...settings, hiddenAgentIds: [] } } };
      case "architect_save_draft": {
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
  useArchitectLaunchStore.setState(initialLaunch);
  useArchitectViewStore.setState({ views: {} });
  try { localStorage.clear(); } catch { /* not available */ }
});

const mount = async () => {
  view = createHost();
  await view.render(<><ArchitectLibraryNavigator /><ArchitectBlueprintPanel /></>);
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

it("opens version saving from a changed draft and launches an unchanged draft directly", async () => {
  await mount();
  await click(byText("button", "Launch", panel()));
  expect(useArchitectDialogStore.getState().dialog).toEqual({ kind: "saveVersion", blueprintId: "bp", launch: true });
  await act(async () => useArchitectDialogStore.getState().close());
  versions = [{ blueprintId: "bp", number: 2, revision: 1, note: null, storageState: "archive" }];
  await act(async () => useArchitectLibraryStore.getState().refreshVersions());
  await click(byText("button", "Launch", panel()));
  expect(useArchitectLaunchStore.getState().window).toEqual({ version: { blueprintId: "bp", number: 2 } });
});

function connectServer() {
  const events: unknown[] = [];
  const transport: PublicationTransport = {
    contract: macroServerContract, capabilities, server: "Server A", relayOrigin: "https://relay.example",
    account_id: capabilities.account_id, instance_id: capabilities.instance_id, library_id: "library-a",
    session_id: "session-a", device_id: "device-a", space_id: "space-a", rights_generation: 1,
    permissions: ["deployments.publish", "deployments.activate"],
    now: () => Date.parse(capabilities.result.observed_at), id: () => "request-id",
    describe: () => ({ configuration: { inputs: [], start_message: null, connections: [] },
      requiresMessage: false, missing: [], target: null }),
    load: async key => { events.push(key); },
    stage: async () => { events.push("stage"); throw new Error("Unexpected transfer"); },
    exchange: async request => { events.push(request); throw new Error("Unexpected command"); },
  };
  useArchitectLaunchStore.setState({ publication: new ArchitectPublication(transport, new Map()) });
  return { transport, events };
}

it("saves the dirty draft before opening server review on the assigned version without executing anything", async () => {
  const { events } = connectServer();
  versions = [{ blueprintId: "bp", number: 2, revision: 1, note: null, storageState: "archive" }];
  await mount();
  expect(headerButtons()).toContain("Deploy");
  await act(async () => useAgsdlStore.getState().applyProjectBatch({ blueprintId: "bp" }, [], { workingFolderMode: "atLaunch" }));
  await click(byText("button", "Launch locally", panel()));
  expect(useArchitectDialogStore.getState().dialog).toEqual({ kind: "saveVersion", blueprintId: "bp", launch: true });
  await click(byText("button", "Cancel", dialog()));
  await click(byText("button", "Save and deploy", panel()));
  expect(dialog().textContent).toContain("Server A");
  expect(dialog().querySelectorAll("footer button")).toHaveLength(2);
  await click(byText("button", "Cancel", dialog()));
  expect(calls.some(c => c.command === "architect_save_version")).toBe(false);
  expect(events).toEqual([]);
  await click(byText("button", "Save and deploy", panel()));
  await click(byText("button", "Save version and continue", dialog()));
  await flush();
  expect(calls.filter(c => c.command === "architect_save_version").map(c => c.args.expectedRevision)).toEqual([2]);
  const key = { blueprintId: "bp", number: 7 };
  expect(events).toEqual([key]);
  expect(useArchitectLaunchStore.getState().window?.deployment).toMatchObject({ version: key, name: "Revue de code" });
  expect(calls.some(c => /launch|schedule/.test(c.command))).toBe(false);
});

for (const change of ["session", "selection"] as const) {
  it(`does not continue a deployment after the ${change} changes during saving`, async () => {
    const { events, transport } = connectServer();
    const gate = Promise.withResolvers<void>();
    freeze = gate.promise;
    await mount();
    await click(byText("button", "Save and deploy", panel()));
    await click(byText("button", "Save version and continue", dialog()));
    expect(calls.some(c => c.command === "architect_save_version")).toBe(true);
    if (change === "session") transport.session_id = "session-b";
    else await act(async () => useArchitectLibraryStore.getState().selectProject(null));
    await act(async () => gate.resolve());
    expect(events).toEqual([]);
    expect(useArchitectLaunchStore.getState().window).toBeNull();
  });
}

it("drops a saved version that finishes loading after the selection changes", async () => {
  const { transport } = connectServer();
  const gate = Promise.withResolvers<void>();
  transport.load = () => gate.promise;
  versions = [{ blueprintId: "bp", number: 2, revision: 1, note: null, storageState: "archive" }];
  await mount();
  await click(byText("button", "Deploy", panel()));
  await act(async () => useArchitectLibraryStore.getState().selectVersion(2));
  await act(async () => gate.resolve());
  expect(useArchitectLaunchStore.getState().window).toBeNull();
  expect(calls.some(c => c.command === "architect_save_version")).toBe(false);
});

it("keeps local launch available without permission to publish", async () => {
  const { transport } = connectServer();
  transport.permissions = ["deployments.activate"];
  await mount();
  expect(headerButtons()).not.toContain("Save and deploy");
  expect(headerButtons()).toContain("Launch");
});

it("offers adaptation directly in the versions menu and launches a selected version", async () => {
  versions = [{ blueprintId: "bp", number: 2, revision: 1, note: null, storageState: "archive" }];
  await mount();
  await click(panel().querySelector('button[aria-label="Versions"]'));
  await click(document.querySelector('button[aria-label="Adapt version 2"]'));
  expect(useArchitectDialogStore.getState().dialog).toEqual({ kind: "adapt", name: "Revue de code", projectId: "p", repair: false,
    source: { kind: "version", key: { blueprintId: "bp", number: 2 } } });
  await act(async () => useArchitectDialogStore.getState().close());
  await act(async () => useArchitectLibraryStore.getState().selectVersion(2));
  await click(byText("button", "Launch", panel()));
  expect(useArchitectLaunchStore.getState().window).toEqual({ version: { blueprintId: "bp", number: 2 } });
});

it("does not offer launch for a version that needs repair", async () => {
  versions = [{ blueprintId: "bp", number: 2, revision: 1, note: null, storageState: "recovery" }];
  await mount();
  await act(async () => useArchitectLibraryStore.getState().selectVersion(2));
  expect(byText<HTMLButtonElement>("button", "Launch", panel())?.disabled).toBe(true);
  await click(panel().querySelector('button[aria-label="Versions"]'));
  await click(document.querySelector('button[aria-label="Adapt version 2"]'));
  expect(useArchitectDialogStore.getState().dialog).toMatchObject({ kind: "adapt", repair: true });
});

it("shows what the AgSDL viewer contains before any system is opened", async () => {
  view = createHost();
  await view.render(<ArchitectBlueprintPanel />);

  expect(panel().querySelector("header h2")?.textContent).toBe("Flow");
  expect(panel().querySelector('[data-empty-state="panel"]')?.textContent).toContain("Select a blueprint to see its flow.");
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
  expect(byText("button", "Download original", panel())).toBeUndefined();
  await click(document.querySelector('nav button[aria-label="Actions for “Revue de code”"]'));
  await click(byText('[role="menuitem"]', "Download the original"));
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
  expect(dialog().textContent).toContain("This blueprint uses no skill.");
  await closeDetails();
  await openDetails("Tools");
  expect(dialog().textContent).toContain("This blueprint uses no tool server.");
});

it("shows agent information and Operate visibility without editing controls", async () => {
  settings = { ...defaultSettings, hiddenAgentIds: ["implement"] };
  await mount();
  await openDetails("Agents");
  const list = dialog().querySelector('ul[aria-label="Agents"]')!;
  expect(list.textContent).toContain("Hidden in Operate");
  expect(dialog().className).not.toContain("h-[min(76vh,640px)] w-[min(92vw,760px)]");
  expect(byText("button", "Add an agent", dialog())).toBeUndefined();
  await click([...list.querySelectorAll("button")].find(button => button.textContent?.includes("implement")));
  const details = dialog();
  expect(details.textContent).toContain("Hidden in Operate");
  expect(details.querySelector('[role="switch"], [aria-label="Edit component"], textarea')).toBeNull();
  expect(byText("button", "Attach to chat", details)).toBeUndefined();
  expect(calls.some(call => call.command === "architect_save_draft")).toBe(false);
  await closeDetails();
  await closeDetails();
  const marked = [...panel().querySelectorAll(".agsdl-graph-node")].filter(node => node.querySelector('[aria-label="Hidden in Operate"]'));
  expect(marked).toHaveLength(1);
  expect(marked[0].textContent).toContain("implement");
});

it("keeps the flow mounted and excludes source files from the resources view", async () => {
  await mount();
  const canvas = panel().querySelector(".agsdl-canvas");
  await openDetails("Resources");
  const picker = dialog().querySelector<HTMLInputElement>('input[type="file"]')!;
  let opened = false;
  picker.onclick = () => { opened = true; };
  await click(byText("button", "Add text resources…", dialog())!);
  expect(opened).toBe(true);
  expect(dialog().textContent).not.toContain("No resources in this blueprint.");
  expect(dialog().textContent).not.toContain("agsdl.json");
  expect(dialog().querySelector("textarea")).toBeNull();
  expect(panel().querySelector(".agsdl-canvas")).toBe(canvas);
  await closeDetails();
  expect(dialog()).toBeUndefined();
  expect(panel().querySelector(".agsdl-canvas")).toBe(canvas);
});

it("shows a saved version and its note without management actions in the panel", async () => {
  versions = [{ blueprintId: "bp", number: 2, revision: 1, note: "First line\nSecond line, a longer explanation of what changed.", storageState: "archive", createdAt: "2026-11-22T10:00:00Z" }];
  await mount();
  await click(panel().querySelector('button[aria-label="Versions"]'));
  expect(document.querySelector('[aria-label="Back to blueprint actions"]')).toBeNull();
  expect(byText('[role="menuitemradio"]', "Draft")?.getAttribute("aria-checked")).toBe("true");
  expect(document.querySelector('[role="menuitemradio"][aria-checked="false"]')?.textContent).toContain("Nov 22");
  await click(document.querySelector('[role="menuitemradio"][aria-checked="false"]'));
  await flush();
  const header = panel().querySelector("header")!;
  expect(header.querySelector('[role="status"]')?.textContent).toContain("Version 2");
  expect(header.querySelector('[role="status"]')?.textContent).toContain("read-only");
  expect(header.textContent).toContain("First line");
  expect(headerButtons().filter(label => ["Adapt", "Export", "Save version"].includes(label!))).toEqual([]);
  expect(header.querySelector("button[aria-label='More actions']")).not.toBeNull();
  const system = document.querySelector<HTMLButtonElement>('nav button[title="Revue de code"]')!;
  expect(system.getAttribute("aria-current")).toBe("page");
  await click(system);
  expect(useArchitectLibraryStore.getState().versionNumber).toBe(2);
  await click(panel().querySelector('button[aria-label="Versions"]'));
  expect(document.querySelector('[role="menuitemradio"][aria-checked="true"]')?.textContent).toContain("Version 2");
  await click(byText('[role="menuitemradio"]', "Draft"));
  expect(panel().querySelector('header [role="status"]')?.textContent).toContain("Draft");
  await click(panel().querySelector('button[aria-label="Versions"]'));
  await click(document.querySelector('[role="menuitemradio"][aria-checked="false"]'));
  await click(byText("button", "Show more", header));
  await click(byText("button", "Back to draft", header));
  expect(panel().querySelector('header [role="status"]')?.textContent).toContain("Draft");
});

it("opens the deletion dialog for an ordinary saved version from the system menu", async () => {
  versions = [{ blueprintId: "bp", number: 2, revision: 1, note: null, storageState: "archive" }];
  await mount();
  await act(async () => useArchitectLibraryStore.getState().selectVersion(2));
  await click(document.querySelector('nav button[aria-label="Actions for “Revue de code”"]'));
  await click(byText('[role="menuitem"]', "Delete…"));
  expect(useArchitectDialogStore.getState().dialog).toEqual({ kind: "deleteVersion", key: { blueprintId: "bp", number: 2 } });
});

it("replaces the editor with a recovery card for a draft that could not be recovered", async () => {
  draftState = { storageState: "recovery", project: undefined };
  await mount();
  expect(panel().querySelector("[data-recovery-card]")).not.toBeNull();
  expect(panel().querySelector('[role="tab"]')).toBeNull();
  expect(headerButtons()).not.toContain("Save version");
  expect(panel().textContent).toContain("This draft could not be recovered");
});

it.each([null, 1])("offers recovery management on the system row for revision %s", async (number) => {
  if (number === null) draftState = { storageState: "recovery", project: undefined };
  else versions = [{ blueprintId: "bp", number, revision: 1, note: null, storageState: "recovery" }];
  await mount();
  if (number !== null) await act(async () => useArchitectLibraryStore.getState().selectVersion(number));
  expect(panel().querySelector('[data-recovery-card] button')).toBeNull();
  await click(document.querySelector('nav button[aria-label="Actions for “Revue de code”"]'));
  expect(byText('[role="menuitem"]', "Download the original")).toBeDefined();
  expect(!!byText('[role="menuitem"]', "Delete…")).toBe(number !== null);
  await click(byText('[role="menuitem"]', "Adapt to repair…"));
  expect(useArchitectDialogStore.getState().dialog).toMatchObject({
    kind: "adapt", repair: true,
    source: number === null ? { kind: "recoveryDraft", blueprintId: "bp" } : { kind: "version", key: { blueprintId: "bp", number } },
  });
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
  for (const [label, text] of [["Agents", "This blueprint contains no agent."], ["Skills", "This blueprint uses no skill."], ["Tools", "This blueprint uses no tool server."]]) {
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
  expect(dialog().textContent).toContain("This blueprint contains no agent.");
  expect(byText("button", "Add an agent", dialog())).toBeUndefined();
  await closeDetails();
  await openDetails("Skills");
  expect(dialog().textContent).toContain("This blueprint uses no skill.");
  expect(byText("button", "Add a skill", dialog())).toBeUndefined();
});

it("keeps the agent list read-only on both drafts and saved versions", async () => {
  draftState = { document: { source: emptySource, annexes: {} }, project: withoutAgents() };
  versions = [{ blueprintId: "bp", number: 1, revision: 0, note: null, storageState: "archive" }];
  await mount();
  await openDetails("Agents");
  expect(byText("button", "Add an agent", dialog())).toBeUndefined();
  await closeDetails();
  await act(async () => useArchitectLibraryStore.getState().selectVersion(1));
  await flush();
  await openDetails("Agents");
  expect(byText("button", "Add an agent", dialog())).toBeUndefined();
});

it("shows what to prepare and what Macro handles without interactive fields", async () => {
  settings = { ...defaultSettings, entryMessageHint: "Describe the expected result." };
  await mount();
  await openDetails("Launch preview");
  expect(dialog().querySelector("header strong")?.textContent).toBe("Launch preview");
  expect(dialog().querySelector(".agsdl-graph-node")).toBeNull();
  const text = dialog().textContent ?? "";
  expect(text).toContain("Working folder");
  expect(text).toContain("Each run gets its own folder");
  expect(text).toContain("What to prepare in Operate");
  expect(text).toContain("Prepare a start message.");
  expect(text).toContain("Describe the expected result.");
  expect(dialog().querySelector("select, input, textarea, form")).toBeNull();
  expect(calls.some(call => call.command === "architect_save_draft")).toBe(false);
});

it("shows launch fields with their labels, types, and requirements instead of a free-form message", async () => {
  versions = [{ blueprintId: "bp", number: 2, revision: 1, note: null, storageState: "archive" }];
  settings = { ...defaultSettings, workingFolderMode: "atLaunch", launchFields: {
    version: "macro-launch-fields/1", fields: [
      { key: "project_notes", label: "Project notes", type: "text", required: true },
      { key: "review", label: "Include a review", type: "boolean", required: false },
    ],
  } };
  await mount();
  await act(async () => useArchitectLibraryStore.getState().selectVersion(2));
  await openDetails("Launch preview");
  expect(dialog().querySelector("header")?.textContent).toContain("Version 2");
  const rows = [...dialog().querySelectorAll("li")];
  expect(rows).toHaveLength(2);
  expect(rows[0].textContent).toContain("Project notes");
  expect(rows[0].textContent).toContain("Required");
  expect(rows[1].textContent).toContain("Yes or no");
  expect(rows[1].textContent).toContain("Optional");
  expect(dialog().textContent).toContain("Choose a folder at launch");
  expect(dialog().textContent).not.toContain("project_notes");
  expect(dialog().textContent).not.toContain("Prepare a start message.");
});

it("omits a start message and its hint when the flow has no entry", async () => {
  settings = { ...defaultSettings, entryMessageHint: "Unused hint", launchFields: {
    version: "macro-launch-fields/1", fields: [{ key: "example", label: "Unavailable field", type: "text", required: true }],
  } };
  draftState = { document: { source: emptySource, annexes: {} }, project: withoutAgents() };
  await mount();
  await openDetails("Launch preview");
  expect(dialog().textContent).toContain("Launch fields require a flow with an entry step.");
  expect(dialog().textContent).toContain("No start message is asked at launch.");
  expect(dialog().textContent).not.toContain("Unavailable field");
  expect(dialog().textContent).not.toContain("Unused hint");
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
  await act(async () => useAgsdlStore.getState().applyProjectBatch(
    { blueprintId: "bp" }, [], { startMessageRequired: false }, undefined, undefined, true,
  ));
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

it("opens the seeded Architect demo and switches snapshots inside the current system", async () => {
  installNative(createDemoRuntime(undefined).invoke);
  view = createHost();
  await view.render(<><ArchitectLibraryNavigator /><ArchitectBlueprintPanel /></>);
  await flush();
  await click(document.querySelector('nav section[aria-label="Opérations"] button'));
  await click(document.querySelector('nav button[title="Contrôle du catalogue"]'));
  expect(panel().textContent).toContain("Contrôle du catalogue");

  await click(byText(".agsdl-node-title", "Contrôle qualité")?.closest("button"));
  await flush();
  const step = dialog();
  expect(step.querySelector(".agsdl-step-description")?.textContent).toContain("L’agent vérifie que chaque référence est unique");
  expect(step.textContent).not.toContain("What this step does");
  expect(step.querySelector(".agsdl-step-context")?.textContent).toContain("Contrôle qualité");
  const instructions = step.querySelector<HTMLDetailsElement>(".agsdl-step-instructions")!;
  expect(instructions.open).toBe(false);
  expect(instructions.textContent).not.toContain("Chaque référence doit être unique.");
  await click(instructions.querySelector("summary"));
  await flush();
  expect(instructions.querySelector("li")?.textContent).toBe("Chaque référence doit être unique.");
  expect(step.textContent).not.toContain("criteres.md");
  await click(step.querySelector('button[aria-label="Open step · Préparer le rapport"]'));
  expect(dialog().querySelector("header strong")?.textContent).toBe("Préparer le rapport");
  await click(dialog().querySelector('button[aria-label="Open step · Valider le rapport"]'));
  expect(dialog().querySelector(".agsdl-step-context h2")?.textContent).toBe("What happens next");
  // A human decision names who decides, then lists each branch with its condition and destination.
  expect(dialog().querySelector(".agsdl-step-who")?.textContent).toContain("Human decision");
  const fork = dialog().querySelector(".agsdl-step-routes")!;
  const routes = [...fork.querySelectorAll(":scope > li")];
  expect(routes).toHaveLength(2);
  // The condition heads its destination inside one group.
  expect(routes.every(route => route.classList.contains("has-condition") && route.firstElementChild?.classList.contains("agsdl-step-condition"))).toBe(true);
  expect(routes[0].querySelector(".agsdl-step-condition")?.textContent).toContain("approuver");
  expect(routes[0].querySelector("button.agsdl-step-target")?.getAttribute("aria-label")).toBe("Open step · Archiver le rapport · If “approuver”");
  expect(routes[0].querySelector(".agsdl-step-target-text")?.textContent).toContain("Archivage");
  // A branch that ends the Flow is a marker, not a link.
  expect(routes[1].querySelector(".agsdl-step-condition")?.textContent).toContain("refuser");
  expect(routes[1].querySelector("button")).toBeNull();
  expect(routes[1].querySelector(".agsdl-step-target.is-end")?.textContent).toBe("End of Flow");
  await click(routes[0].querySelector("button.agsdl-step-target"));
  expect(dialog().querySelector("header strong")?.textContent).toBe("Archiver le rapport");
  expect(dialog().querySelector(".agsdl-step-who")?.textContent).toContain("Archivage");
  expect(dialog().querySelector(".agsdl-step-context h2")?.textContent).toBe("What happens next");
  expect(dialog().querySelector(".agsdl-step-routes .agsdl-step-target.is-end")).not.toBeNull();
  await closeDetails();

  for (const [label, content] of [
    ["Agents", "Contrôle qualité"], ["Skills", "controle"], ["Tools", "This blueprint uses no tool server."],
    ["Resources", "catalogue.csv"], ["Launch preview", "Nom du catalogue"],
  ]) {
    await openDetails(label);
    expect(dialog().textContent).toContain(content);
    if (label === "Resources") {
      expect([...dialog().querySelectorAll('th')].map(cell => cell.textContent)).toEqual(["sku", "libelle", "prix"]);
      expect(dialog().querySelectorAll("tbody tr")).toHaveLength(3);
      await click(byText("button", "Raw text", dialog()));
      expect(dialog().querySelector("pre")?.textContent).toContain("MUG-01,Tasse grès,12.00");
      await click(byText("button", "criteres.md", dialog()));
      await flush();
      expect(dialog().querySelector("article h1")?.textContent).toBe("Critères qualité");
      expect(dialog().querySelector("nav [aria-current]")?.textContent).toBe("criteres.md");
    }
    await closeDetails();
  }

  const conversationId = useArchitectLibraryStore.getState().draft?.conversationId;
  expect(conversationId).toBeTruthy();
  await click(panel().querySelector('button[aria-label="Versions"]'));
  await click([...document.querySelectorAll('[role="menuitemradio"]')].find(item => item.textContent?.startsWith("Version 1")));
  await flush();
  expect(useArchitectLibraryStore.getState().versionNumber).toBe(1);
  expect(useArchitectLibraryStore.getState().draft?.conversationId).toBe(conversationId);
  await openDetails("Resources");
  expect(dialog().textContent).toContain("catalogue.csv");
  expect(dialog().textContent).not.toContain("criteres.md");
});
