import { afterEach, expect, it } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createExampleDocument } from "../../services/agsdl/examples";
import type {
  ArchitectProject, BlueprintDocument, BlueprintDraft, BlueprintVersion, ProjectBatch, VersionKey,
} from "../../services/ipc/architectLibrary";
import { agsdlSessionKey, useAgsdlStore } from "../../stores/useAgsdlStore";
import { useArchitectLibraryStore } from "../../stores/useArchitectLibraryStore";
import ArchitectLibraryNavigator from "./ArchitectLibraryNavigator";
import { ArchitectBlueprintPanel } from "./ArchitectBlueprintPanel";
import { useArchitectDialogStore } from "../../stores/useArchitectDialogStore";
import { useArchitectViewStore } from "../../stores/useArchitectViewStore";
import { useCitationsStore } from "../../stores/useCitationsStore";
import { runSystemVersionAction } from "../../stores/agsdl/versionActions";
import { SystemConversationCards } from "../chat/SystemConversationCards";

function libraryPort() {
  const projects = new Map<string, ArchitectProject>();
  const drafts = new Map<string, BlueprintDraft>();
  const versions = new Map<string, BlueprintVersion[]>();
  const projectFileContents = new Map<string, string>();
  const delayedReads = new Map<string, Promise<BlueprintDraft>>();
  const writes: Array<{ blueprintId: string; expectedRevision: number }> = [];
  const versionFailures = new Map<string, unknown>();
  let id = 0;

  const createProject = (name: string) => {
    const project = { id: `project-${++id}`, name };
    projects.set(project.id, project);
    return project;
  };
  const createDraft = (projectId: string, name: string, document: BlueprintDocument, options: Partial<BlueprintDraft> = {}) => {
    const draft: BlueprintDraft = { id: `bp${++id}`, projectId, name, document: structuredClone(document), revision: 1,
      origin: null, archived: false, conversationId: null, history: null, ...options };
    drafts.set(draft.id, draft);
    return draft;
  };
  const readDraft = (blueprintId: string) => {
    const draft = drafts.get(blueprintId);
    if (!draft) throw new Error("Missing draft");
    return draft;
  };
  const readVersion = ({ blueprintId, number }: VersionKey) => {
    const version = versions.get(blueprintId)?.find(entry => entry.number === number);
    if (!version) throw new Error("Missing version");
    return version;
  };
  const freeze = (draft: BlueprintDraft, note: string | null) => {
    const history = versions.get(draft.id) ?? [];
    const version: BlueprintVersion = { blueprintId: draft.id, number: history.length + 1, revision: draft.revision,
      note, document: structuredClone(draft.document), ...(draft.project ? { project: structuredClone(draft.project), storageState: "archive" as const } : {}) };
    versions.set(draft.id, [version, ...history]);
    return version;
  };

  const invoke = async (command: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    const projectId = String(args.projectId);
    const blueprintId = String(args.blueprintId);
    const name = String(args.name);
    const expectedRevision = Number(args.expectedRevision);
    const key = args.key as VersionKey;
    switch (command) {
      case "architect_list_projects": return [...projects.values()];
      case "architect_create_project": return createProject(name);
      case "architect_list_blueprints": return [...drafts.values()].filter(draft => draft.projectId === projectId)
        .map(({ document: _document, history: _history, ...summary }) => summary);
      case "architect_create_blueprint": return createDraft(projectId, name, args.document as BlueprintDocument);
      case "architect_get_draft": return structuredClone(await (delayedReads.get(blueprintId) ?? readDraft(blueprintId)));
      case "architect_read_project_file": {
        const target = args.target as import("../../services/ipc/architectLibrary").ProjectTarget;
        const revision = target.kind === "draft" ? target.revision : readVersion(target.key).revision;
        const path = String(args.path);
        const text = projectFileContents.get(path);
        if (text === undefined) throw new Error("Missing file");
        return { revision, content: { kind: "text", file: { path, size: text.length, executable: false }, text } };
      }
      case "architect_rename_blueprint": {
        const draft = readDraft(blueprintId);
        if (draft.archived || draft.name !== args.expectedName) throw new Error("Stale name");
        const renamed = { ...draft, name: String(args.name) };
        drafts.set(blueprintId, renamed);
        return renamed;
      }
      case "architect_save_draft": {
        writes.push({ blueprintId, expectedRevision });
        const draft = readDraft(blueprintId);
        if (draft.revision !== expectedRevision) throw { message: "Validation error: stale_revision" };
        if (draft.project && args.batch) {
          const batch = args.batch as ProjectBatch;
          const files = new Map(draft.project.files.map(file => [file.path, file]));
          for (const change of batch.files) {
            if (change.kind === "remove") {
              files.delete(change.path);
              projectFileContents.delete(change.path);
            } else {
              files.set(change.path, { path: change.path, size: new TextEncoder().encode(change.text).length, executable: change.executable ?? false });
              projectFileContents.set(change.path, change.text);
            }
          }
          const project = { ...draft.project, revision: draft.revision + 1, files: [...files.values()] };
          drafts.set(blueprintId, { ...draft, revision: project.revision, project });
          return project;
        }
        const saved = { ...draft, revision: draft.revision + 1, document: structuredClone(args.document as BlueprintDocument) };
        drafts.set(blueprintId, saved);
        return saved;
      }
      case "architect_save_version": {
        const draft = readDraft(blueprintId);
        if (draft.revision !== expectedRevision) throw { message: "Validation error: stale_revision" };
        if (versionFailures.has(blueprintId)) throw versionFailures.get(blueprintId);
        const edited = (args.editedDraft as BlueprintDocument | undefined) ?? draft.document;
        const convertedDraft = JSON.parse(edited.source).contract === "agsdl-0.3.0"
          ? { ...edited, source: edited.source.replace("agsdl-0.3.0", "agsdl-0.4.0").replace("v0.3.0/schema/", "v0.4.0/schema/") }
          : undefined;
        const saved = convertedDraft || args.editedDraft
          ? { ...draft, revision: draft.revision + 1, document: convertedDraft ?? edited }
          : draft;
        drafts.set(blueprintId, saved);
        const { document: _document, ...summary } = freeze(saved, args.note as string | null);
        return { ...summary, convertedDraft };
      }
      case "architect_list_versions": return (versions.get(blueprintId) ?? []).map(({ document: _document, ...summary }) => summary);
      case "architect_get_version": return structuredClone(readVersion(key));
      case "architect_adapt_version": return createDraft(projectId, name, readVersion(key).document, { origin: key });
      default: throw new Error(`Unexpected library command: ${command}`);
    }
  };

  return { invoke, createProject, createDraft, freeze, projects, drafts, versions, delayedReads, writes, versionFailures, projectFileContents };
}

let host: HTMLDivElement;
let root: Root;
const initialLibrary = useArchitectLibraryStore.getState();
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  useArchitectLibraryStore.setState(initialLibrary);
  useAgsdlStore.setState({ sessions: {} });
  useArchitectDialogStore.setState({ dialog: null });
  useArchitectViewStore.setState({ views: {} });
  useCitationsStore.setState({ citations: [] });
});

async function mount(port: ReturnType<typeof libraryPort>) {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: { invoke: port.invoke } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<><ArchitectLibraryNavigator /><ArchitectBlueprintPanel /></>));
}
const click = async (selector: string) => {
  const button = document.querySelector<HTMLButtonElement>(selector);
  expect(button).not.toBeNull();
  await act(async () => button!.click());
};
const buttonByText = async (selector: string, text: string) => {
  const button = [...document.querySelectorAll<HTMLButtonElement>(selector)].find(item => item.textContent?.trim() === text);
  expect(button).toBeDefined();
  await act(async () => button!.click());
};
const fill = async (selector: string, value: string) => {
  const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  const proto = input.tagName === "INPUT" ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const pick = async (selector: string, value: string) => {
  const select = document.querySelector<HTMLSelectElement>(selector)!;
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
};
const submit = () => click('[role="dialog"] button[type="submit"], [role="dialog"] footer button.is-primary');
const panel = () => host.querySelector("aside")!;
const openProject = (name: string) => click(`nav section[aria-label="${name}"] button[title="${name}"]`);
const openSave = () => act(async () => {
  const draft = useArchitectLibraryStore.getState().draft!;
  useArchitectDialogStore.getState().open({ kind: "saveVersion", blueprintId: draft.id });
});
const systemAction = async (label: string, name = "Original") => {
  await click(`nav button[aria-label="Actions for “${name}”"]`);
  await buttonByText('[role="menu"] button', label);
};
const openRename = (name = "Original") => systemAction("Rename…", name);
const editTitle = (blueprintId: string, title: string) => useAgsdlStore.getState().edit(
  { blueprintId }, [{ op: "set", path: "/title", valueJson: JSON.stringify(title) }],
);
const newNamed = async (action: string, name: string) => {
  await click('nav button[aria-label="New…"]');
  await buttonByText('[role="menu"] button', action);
  await fill('[role="dialog"] input', name);
  await submit();
};

it("keeps an unread project searchable through failure and retry until the catalogue is complete", async () => {
  const port = libraryPort();
  const project = port.createProject("Workspace");
  port.createDraft(project.id, "Catalogue", createExampleDocument("feature"));
  const invoke = port.invoke;
  const retry = Promise.withResolvers<void>();
  let failed = false;
  port.invoke = async (command, args) => {
    if (command === "architect_list_blueprints") {
      if (!failed) {
        failed = true;
        throw new Error("Read failed");
      }
      await retry.promise;
    }
    return invoke(command, args);
  };
  await mount(port);
  await click('nav button[aria-label="Search projects and blueprints…"]');
  await fill("nav header input", "Catalogue");
  const nav = host.querySelector("nav")!;
  expect(nav.textContent).not.toContain("No blueprint matches this search.");
  await click('nav section[aria-label="Workspace"] [role="alert"] button');
  expect(nav.textContent).not.toContain("No blueprint matches this search.");
  await act(async () => retry.resolve());
  expect(nav.querySelector('[role="alert"]')).toBeNull();
  expect(nav.querySelector('button[title="Catalogue"]')).not.toBeNull();
  await fill("nav header input", "Absent");
  expect(nav.textContent).toContain("No blueprint matches this search.");
});

it("creates a project without Git, saves revisioned drafts and adapts the exact older version to another project", async () => {
  const port = libraryPort();
  const destination = port.createProject("Destination");
  await mount(port);
  await newNamed("New project", "Logical project");
  const source = [...port.projects.values()].find(project => project.name === "Logical project")!;
  expect(useArchitectLibraryStore.getState().projectId).toBe(source.id);
  await newNamed("New blueprint", "Original");
  const blueprint = [...port.drafts.values()][0];
  expect(blueprint.projectId).toBe(source.id);
  expect(JSON.parse(blueprint.document.source).contract).toBe("agsdl-0.5.0");
  expect(panel().textContent).toContain("Draft");
  expect(panel().querySelector('[aria-label="Start"]')).toBeNull();
  expect(panel().querySelector('.agsdl-runs-drawer')).toBeNull();

  await openSave();
  await fill('[role="dialog"] textarea', "Initial baseline");
  await submit();
  const v1 = port.versions.get(blueprint.id)![0];
  expect(v1).toMatchObject({ number: 1, revision: 1, note: "Initial baseline", document: blueprint.document });

  await openRename();
  await fill('[role="dialog"] input', "Discard this name");
  await buttonByText('[role="dialog"] button', "Cancel");
  expect(port.drafts.get(blueprint.id)?.name).toBe("Original");
  await openRename();
  await fill('[role="dialog"] input', "Renamed system");
  await submit();
  expect(port.drafts.get(blueprint.id)).toMatchObject({
    name: "Renamed system", revision: 1, document: blueprint.document,
  });
  expect(port.writes).toEqual([]);
  expect(document.querySelector('nav button[title="Renamed system"]')).not.toBeNull();
  expect(panel().textContent).toContain("Renamed system");
  expect(panel().querySelector('button[aria-label="Rename blueprint"]')).toBeNull();
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  await act(async () => {
    await editTitle(blueprint.id, "Edited draft document");
    await useAgsdlStore.getState().save({ blueprintId: blueprint.id });
  });
  await openSave();
  await submit();
  expect(port.versions.get(blueprint.id)?.[0]).toMatchObject({ number: 2, revision: 2, note: null });

  await act(async () => useArchitectLibraryStore.getState().selectVersion(1));
  expect(panel().textContent).toContain("Version 1 · read-only");
  expect(panel().textContent).toContain("Initial baseline");
  expect(panel().textContent).not.toContain("Edited draft document");
  expect(panel().textContent).not.toContain("Save version");
  expect(panel().querySelector('button[aria-label="Rename blueprint"]')).toBeNull();

  await systemAction("Adapt…", "Renamed system");
  await pick('[role="dialog"] select', destination.id);
  await fill('[role="dialog"] input', "Copy of v1");
  await submit();
  const copy = [...port.drafts.values()].find(draft => draft.name === "Copy of v1")!;
  expect(copy).toMatchObject({ projectId: destination.id, origin: { blueprintId: blueprint.id, number: 1 }, document: blueprint.document });
  expect(useArchitectLibraryStore.getState().draft?.id).toBe(copy.id);
  expect(panel().textContent).toContain("Adapted from version 1");
  expect(port.versions.get(blueprint.id)![1]).toEqual(v1);
});

it("saves an exact draft and downloads its frozen archive from a restored conversation card", async () => {
  const port = libraryPort();
  const project = port.createProject("Project");
  const draft = port.createDraft(project.id, "Catalogue", createExampleDocument("feature"), { conversationId: "design-chat" });
  const invoke = port.invoke;
  const savedCards: Record<string, unknown>[] = [];
  const exports: unknown[] = [];
  port.invoke = async (command, args = {}) => {
    if (command === "db_upsert_conversation_citation") {
      const row = { ...(args.input as Record<string, unknown>), created_at: "now", updated_at: "now" };
      savedCards.push(row);
      return row;
    }
    if (command === "db_list_conversation_citations") return savedCards;
    if (command === "plugin:dialog|save") return "/test/catalogue.agsdl";
    if (command === "architect_export_archive") {
      exports.push(args);
      return String(args.destination);
    }
    return invoke(command, args);
  };

  await mount(port);
  await openProject(project.name);
  await click('nav button[title="Catalogue"]');
  const version = useAgsdlStore.getState().sessions[agsdlSessionKey({ blueprintId: draft.id })].version;
  const scope = { blueprintId: draft.id, conversationId: "design-chat", assistantMessageId: "reply", isCurrent: () => true };
  await expect(runSystemVersionAction({ ...scope, toolName: "agsdl_save_version", toolCallId: "stale",
    args: { expected_revision: "wrong" } })).rejects.toThrow("The draft changed");
  expect(port.versions.get(draft.id)).toBeUndefined();
  await act(async () => {
    await runSystemVersionAction({ ...scope, toolName: "agsdl_save_version", toolCallId: "save",
      args: { expected_revision: version, note: "Verified" } });
    await runSystemVersionAction({ ...scope, toolName: "agsdl_download", toolCallId: "offer", args: { version: 1 } });
  });
  expect(useArchitectLibraryStore.getState().versions).toMatchObject({ status: "ready", value: [{ number: 1, note: "Verified" }] });
  expect(exports).toEqual([]);

  await act(async () => {
    useCitationsStore.setState({ citations: [] });
    await useCitationsStore.getState().hydrateConversationCitations("design-chat", { throwOnError: true });
    root.render(<SystemConversationCards conversationId="design-chat" messageId="reply" />);
  });
  expect(host.textContent).toContain("Catalogue-v1.agsdl");
  expect(host.textContent).toContain("Verified");
  await buttonByText("button", "Download");
  expect(exports).toEqual([{ key: { blueprintId: draft.id, number: 1 }, destination: "/test/catalogue.agsdl" }]);
});

it("opens historical archives and their versions as read-only diagrams", async () => {
  const port = libraryPort();
  const project = port.createProject("Imported project");
  const archived = port.createDraft(project.id, "Archived system", createExampleDocument("release"), {
    archived: true, history: { status: "archived" }, conversationId: "historical-conversation",
  });
  port.freeze(archived, null);
  await mount(port);
  await openProject(project.name);
  await buttonByText("nav button", "Archived (1)");
  await click('nav [aria-label="Archives"] button[title="Archived system"]');
  expect(panel().textContent).toContain("Archived · Read-only");
  expect(panel().querySelectorAll(".agsdl-graph-node").length).toBeGreaterThan(0);
  expect(panel().textContent).not.toContain("Save version");
  expect(useArchitectLibraryStore.getState().draft?.conversationId).toBe("historical-conversation");
  await act(async () => useArchitectLibraryStore.getState().selectVersion(1));
  expect(panel().textContent).toContain("Version 1 · read-only");
  expect([...panel().querySelectorAll("header button")].some(button => button.textContent === "Adapt")).toBe(false);
  await buttonByText("aside button", "Back to archive");
  expect(panel().textContent).toContain("Archived · Read-only");
});

it("keeps the selected homonym when an older read completes", async () => {
  const port = libraryPort();
  const project = port.createProject("Project");
  const first = port.createDraft(project.id, "Same name", createExampleDocument("release"));
  const second = port.createDraft(project.id, "Same name", createExampleDocument("feature"));
  const late = Promise.withResolvers<BlueprintDraft>();
  port.delayedReads.set(first.id, late.promise);
  await mount(port);
  await openProject(project.name);
  await click(`nav button[title="Same name · ${first.id}"]`);
  expect(panel().querySelector('[role="status"]')).not.toBeNull();
  await click(`nav button[title="Same name · ${second.id}"]`);
  expect(useArchitectLibraryStore.getState().draft?.id).toBe(second.id);
  expect(panel().querySelector("[data-agsdl-blueprint]")?.getAttribute("data-agsdl-blueprint")).toBe(second.id);
  await act(async () => late.resolve(first));
  expect(useArchitectLibraryStore.getState().draft?.id).toBe(second.id);
  expect(panel().querySelector("[data-agsdl-blueprint]")?.getAttribute("data-agsdl-blueprint")).toBe(second.id);
});

it("retains local edits and refuses a new version when the stored draft revision changed", async () => {
  const port = libraryPort();
  const project = port.createProject("Project");
  const blueprint = port.createDraft(project.id, "Concurrent", createExampleDocument("feature"));
  await mount(port);
  await openProject(project.name);
  await click('nav button[title="Concurrent"]');
  port.drafts.set(blueprint.id, { ...blueprint, revision: 2 });
  const target = { blueprintId: blueprint.id };
  act(() => useAgsdlStore.getState().edit(target, [{ op: "set", path: "/title", valueJson: '"Local edits"' }]));
  await openSave();
  await submit();
  expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain("The draft changed elsewhere");
  expect(port.versions.get(blueprint.id)).toBeUndefined();
  const session = useAgsdlStore.getState().sessions[agsdlSessionKey(target)];
  expect(session.dirty).toBe(true);
  expect(JSON.parse(session.source).title).toBe("Local edits");
});

it("retries a transient system rename in the same dialog", async () => {
  const port = libraryPort();
  const project = port.createProject("Project");
  const blueprint = port.createDraft(project.id, "Original", createExampleDocument("feature"));
  const invoke = port.invoke;
  let attempts = 0;
  port.invoke = async (command, args) => {
    if (command === "architect_rename_blueprint" && ++attempts === 1) throw new Error("Temporary failure");
    return invoke(command, args);
  };
  await mount(port);
  await openProject(project.name);
  await click('nav button[title="Original"]');
  await openRename();
  await fill('[role="dialog"] input', "Renamed");
  await submit();
  expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain("Try again");
  await submit();
  expect(attempts).toBe(2);
  expect(port.drafts.get(blueprint.id)).toMatchObject({ name: "Renamed", document: blueprint.document });
  expect(document.querySelector('[role="dialog"] [role="alert"]')).toBeNull();
});

it("an intervening edit during save prevents versioning and survives a draft switch", async () => {
  const port = libraryPort();
  const project = port.createProject("Project");
  const blueprint = port.createDraft(project.id, "Original", createExampleDocument("feature"));
  port.createDraft(project.id, "Other", createExampleDocument("feature"));
  const release = Promise.withResolvers<void>();
  const invoke = port.invoke;
  port.invoke = async (command, args) => {
    if (command === "architect_save_draft") await release.promise;
    return invoke(command, args);
  };
  await mount(port);
  await openProject(project.name);
  await click('nav button[title="Original"]');
  const target = { blueprintId: blueprint.id };
  const rename = (name: string) => useAgsdlStore.getState().edit(target, [{ op: "set", path: "/title", valueJson: JSON.stringify(name) }]);
  act(() => rename("First edit"));
  await openSave();
  await submit();
  expect(useAgsdlStore.getState().sessions[agsdlSessionKey(target)].saving).toBe(true);
  act(() => rename("Second edit"));
  await act(async () => release.resolve());
  expect(port.versions.get(blueprint.id)).toBeUndefined();
  expect(JSON.parse(port.drafts.get(blueprint.id)!.document.source).title).toBe("First edit");
  await buttonByText('[role="dialog"] button', "Cancel");
  await click('nav button[title="Other"]');
  await click('nav button[title="Original"]');
  const session = useAgsdlStore.getState().sessions[agsdlSessionKey(target)];
  expect(session.dirty).toBe(true);
  expect(session.persistedRevision).toBe(2);
  expect(JSON.parse(session.source).title).toBe("Second edit");
});

it("requires a fresh decision after each CAS conflict and preserves edits made during the reread", async () => {
  const port = libraryPort();
  const project = port.createProject("Project");
  const blueprint = port.createDraft(project.id, "Original", createExampleDocument("feature"));
  port.createDraft(project.id, "Other", createExampleDocument("feature"));
  const target = { blueprintId: blueprint.id };
  const local = () => useAgsdlStore.getState().sessions[agsdlSessionKey(target)];
  const rename = (name: string) => useAgsdlStore.getState().edit(target, [{ op: "set", path: "/title", valueJson: JSON.stringify(name) }]);
  const external = (revision: number, title: string) => ({
    ...blueprint, revision, document: { ...blueprint.document, source: JSON.stringify({ ...JSON.parse(blueprint.document.source), title }) },
  });
  await mount(port);
  await openProject(project.name);
  await click('nav button[title="Original"]');
  const release = Promise.withResolvers<BlueprintDraft>();
  port.delayedReads.set(blueprint.id, release.promise);
  const saved = external(2, "Saved elsewhere");
  port.drafts.set(blueprint.id, saved);
  await act(async () => {
    await editTitle(blueprint.id, "Local title");
    void useAgsdlStore.getState().save(target).catch(() => undefined);
  });
  expect(local().saving).toBe(true);
  act(() => rename("Intervening edit"));
  await act(async () => release.resolve(saved));
  port.delayedReads.delete(blueprint.id);
  expect(panel().querySelector('[role="alert"]')?.textContent).toContain("revision 1");
  expect(panel().querySelector('[role="alert"]')?.textContent).toContain("revision read: 2");
  await click('nav button[title="Other"]');
  await click('nav button[title="Original"]');
  expect(JSON.parse(local().source).title).toBe("Intervening edit");
  expect(port.writes.map(write => write.expectedRevision)).toEqual([1]);

  port.drafts.set(blueprint.id, external(3, "Newer saved draft"));
  await systemAction("Apply local edits and replace saved draft");
  expect(panel().textContent).toContain("revision read: 3");
  expect(port.writes.map(write => write.expectedRevision)).toEqual([1, 2]);
  expect(JSON.parse(port.drafts.get(blueprint.id)!.document.source).title).toBe("Newer saved draft");
  await systemAction("Apply local edits and replace saved draft");
  expect(port.writes.map(write => write.expectedRevision)).toEqual([1, 2, 3]);
  expect(local()).toMatchObject({ persistedRevision: 4, dirty: false, error: null });
  expect(JSON.parse(port.drafts.get(blueprint.id)!.document.source).title).toBe("Intervening edit");
  expect(panel().querySelector('[role="alert"]')).toBeNull();
});

it("retries a failed conflict read and can adopt the saved draft without writing", async () => {
  const port = libraryPort();
  const project = port.createProject("Project");
  const blueprint = port.createDraft(project.id, "Original", createExampleDocument("feature"));
  const target = { blueprintId: blueprint.id };
  const invoke = port.invoke;
  let failRead = false;
  port.invoke = (command, args) => command === "architect_get_draft" && failRead
    ? Promise.reject(new Error("Temporary read failure"))
    : invoke(command, args);
  await mount(port);
  await openProject(project.name);
  await click('nav button[title="Original"]');
  port.drafts.set(blueprint.id, { ...blueprint, revision: 2 });
  failRead = true;
  await act(async () => {
    await editTitle(blueprint.id, "Local title");
    await useAgsdlStore.getState().save(target).catch(() => undefined);
  });
  const local = () => useAgsdlStore.getState().sessions[agsdlSessionKey(target)];
  expect(JSON.parse(local().source).title).toBe("Local title");
  expect(local().draftConflict?.saved).toBeNull();
  failRead = false;
  await systemAction("Read saved draft");
  await systemAction("Use saved draft and discard local edits");
  expect(local()).toMatchObject({ persistedRevision: 2, dirty: false, source: blueprint.document.source });
  expect(port.writes.map(write => write.expectedRevision)).toEqual([1]);
  expect(panel().querySelector('[role="alert"]')).toBeNull();
});

it("reloads a clean draft on return from a version and keeps a dirty draft", async () => {
  const port = libraryPort();
  const project = port.createProject("Project");
  const blueprint = port.createDraft(project.id, "Original", createExampleDocument("feature"));
  port.freeze(blueprint, null);
  const target = { blueprintId: blueprint.id };
  const local = () => useAgsdlStore.getState().sessions[agsdlSessionKey(target)];
  await mount(port);
  await openProject(project.name);
  await click('nav button[title="Original"]');
  await act(async () => useArchitectLibraryStore.getState().selectVersion(1));
  port.drafts.set(blueprint.id, { ...blueprint, revision: 2 });
  await buttonByText("aside button", "Back to draft");
  expect(local().persistedRevision).toBe(2);
  await act(async () => useArchitectLibraryStore.getState().selectVersion(1));
  act(() => useAgsdlStore.getState().edit(target, [{ op: "set", path: "/title", valueJson: '"Dirty draft"' }]));
  port.drafts.set(blueprint.id, { ...blueprint, revision: 3 });
  await buttonByText("aside button", "Back to draft");
  expect(local()).toMatchObject({ persistedRevision: 2, dirty: true });
  expect(JSON.parse(local().source).title).toBe("Dirty draft");
});

it("ignores a delayed return-to-draft read after a newer version selection", async () => {
  const port = libraryPort();
  const project = port.createProject("Project");
  const blueprint = port.createDraft(project.id, "Original", createExampleDocument("feature"));
  port.freeze(blueprint, null);
  port.freeze(blueprint, null);
  await mount(port);
  await openProject(project.name);
  await click('nav button[title="Original"]');
  await act(async () => useArchitectLibraryStore.getState().selectVersion(1));
  const release = Promise.withResolvers<BlueprintDraft>();
  port.delayedReads.set(blueprint.id, release.promise);
  await buttonByText("aside button", "Back to draft");
  await act(async () => useArchitectLibraryStore.getState().selectVersion(2));
  await act(async () => release.resolve({ ...blueprint, revision: 2 }));
  expect(useArchitectLibraryStore.getState()).toMatchObject({ versionNumber: 2, draftStatus: "idle" });
  expect(panel().textContent).toContain("Version 2");
});

it("keeps updated system metadata while an older return-to-draft read is pending", async () => {
  const port = libraryPort();
  const project = port.createProject("Project");
  const blueprint = port.createDraft(project.id, "Original", createExampleDocument("feature"));
  port.freeze(blueprint, null);
  const library = useArchitectLibraryStore;
  await mount(port);
  await openProject(project.name);
  await click('nav button[title="Original"]');
  await act(async () => library.getState().selectVersion(1));
  const read = Promise.withResolvers<BlueprintDraft>();
  port.delayedReads.set(blueprint.id, read.promise);
  await buttonByText("aside button", "Back to draft");

  // The chat store can link the system while its document is reloading.
  act(() => library.setState(({ draft }) => ({ draft: { ...draft!, conversationId: "design-chat" } })));
  await act(async () => library.getState().renameBlueprint(blueprint, "Renamed"));
  await act(async () => read.resolve({ ...blueprint, revision: 2 }));

  expect(library.getState().draft).toMatchObject({ conversationId: "design-chat", name: "Renamed", revision: 2 });
});

it("keeps a local edit made after a return-to-draft read has started", async () => {
  const port = libraryPort();
  const project = port.createProject("Project");
  const blueprint = port.createDraft(project.id, "Original", createExampleDocument("feature"));
  port.freeze(blueprint, null);
  const target = { blueprintId: blueprint.id };
  await mount(port);
  await openProject(project.name);
  await click('nav button[title="Original"]');
  await act(async () => useArchitectLibraryStore.getState().selectVersion(1));
  const release = Promise.withResolvers<BlueprintDraft>();
  port.delayedReads.set(blueprint.id, release.promise);
  await buttonByText("aside button", "Back to draft");
  act(() => useAgsdlStore.getState().edit(target, [{ op: "set", path: "/title", valueJson: '"Edit during reload"' }]));
  await act(async () => release.resolve({ ...blueprint, revision: 2 }));
  const session = useAgsdlStore.getState().sessions[agsdlSessionKey(target)];
  expect(session).toMatchObject({ persistedRevision: 1, dirty: true, draftConflict: { saved: { revision: 2 } } });
  expect(JSON.parse(session.source).title).toBe("Edit during reload");
});

it("requires adopting the saved revision before retrying a conflicting version save on a clean draft", async () => {
  const port = libraryPort();
  const project = port.createProject("Project");
  const blueprint = port.createDraft(project.id, "Original", createExampleDocument("feature"));
  await mount(port);
  await openProject(project.name);
  await click('nav button[title="Original"]');
  port.drafts.set(blueprint.id, { ...blueprint, revision: 2 });
  await openSave();
  await submit();
  expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain("The draft changed elsewhere");
  expect(port.versions.get(blueprint.id)).toBeUndefined();
  await buttonByText('[role="dialog"] button', "Cancel");
  await systemAction("Use saved draft and discard local edits");
  await openSave();
  await submit();
  expect(port.versions.get(blueprint.id)?.[0].revision).toBe(2);
  expect(port.writes).toEqual([]);
});

it("keeps the editor undo and redo across a successful version upgrade", async () => {
  const port = libraryPort();
  const project = port.createProject("Project");
  const source = '{"contract":"agsdl-0.3.0","$schema":"https://raw.githubusercontent.com/Andrologic/AgSDL/v0.3.0/schema/agsdl.schema.json","id":"example","agents":{},"content":{"exact":{"value":9007199254740993}}}';
  const draft = port.createDraft(project.id, "Original", { source, annexes: { guide: "first" } });
  const target = { blueprintId: draft.id };
  const store = useAgsdlStore.getState();
  const session = () => useAgsdlStore.getState().sessions[agsdlSessionKey(target)];

  await mount(port);
  store.openBlueprintDocument(draft);
  store.replace(target, source.replace('"example"', '"edited"'), { guide: "second" });
  store.replace(target, source.replace('"example"', '"future"'), { guide: "third" });
  store.replace(target, "invalid JSON", { guide: "fourth" });
  store.undo(target);
  store.undo(target);

  await store.saveVersion(draft.id, null);
  const upgraded = source.replace("agsdl-0.3.0", "agsdl-0.4.0").replace("v0.3.0/schema/", "v0.4.0/schema/");
  expect(session()).toMatchObject({ source: upgraded.replace('"example"', '"edited"'), persistedRevision: 2,
    dirty: false, annexes: { guide: "second" } });
  expect(port.writes).toEqual([]);
  store.undo(target);
  expect(session()).toMatchObject({ source: upgraded, annexes: { guide: "first" }, dirty: true });
  store.undo(target, true);
  expect(session().source).toBe(upgraded.replace('"example"', '"edited"'));
  store.undo(target, true);
  expect(session()).toMatchObject({ source: upgraded.replace('"example"', '"future"'), annexes: { guide: "third" } });
  store.undo(target, true);
  expect(session()).toMatchObject({ source: "invalid JSON", annexes: { guide: "fourth" } });
});

it("shows conversion diagnostics and keeps local edits when version saving is refused", async () => {
  const port = libraryPort();
  const project = port.createProject("Project");
  const draft = port.createDraft(project.id, "Original", createExampleDocument("feature", "agsdl-0.3.0"));
  const target = { blueprintId: draft.id };
  const diagnostic = "MESSAGE_PATH /flow/steps/collect/next/each — The message is invalid";
  port.versionFailures.set(draft.id, { code: "AGSDL_UPGRADE_INVALID", message: diagnostic });
  await mount(port);
  await openProject(project.name);
  await click('nav button[title="Original"]');
  act(() => useAgsdlStore.getState().edit(target, [{ op: "set", path: "/title", valueJson: '"Local edits"' }]));
  const previous = useAgsdlStore.getState().sessions[agsdlSessionKey(target)];
  await openSave();
  await submit();
  const alert = document.querySelector('[role="dialog"] [role="alert"]');
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("This blueprint is in an older format");
  expect(alert?.textContent).toContain("This version cannot be saved");
  expect(alert?.textContent).toContain("Step “collect”");
  expect(alert?.textContent).toContain(diagnostic);
  expect(useAgsdlStore.getState().sessions[agsdlSessionKey(target)]).toEqual(previous);
  expect(port.writes).toEqual([]);
  expect(port.versions.get(draft.id)).toBeUndefined();
});

it("renames the selected system while keeping its open version", async () => {
  const port = libraryPort();
  const project = port.createProject("Project");
  const blueprint = port.createDraft(project.id, "Original", createExampleDocument("feature"));
  port.createDraft(project.id, "Other", createExampleDocument("feature"));
  const version = structuredClone(port.freeze(blueprint, "Review notes"));
  await mount(port);
  await openProject(project.name);
  await click('nav button[title="Original"]');
  await act(async () => useArchitectLibraryStore.getState().selectVersion(1));
  await openRename("Other");
  await fill('[role="dialog"] input', "Sibling system");
  await submit();
  expect(useArchitectLibraryStore.getState().draft?.id).toBe(blueprint.id);
  await openRename();
  await fill('[role="dialog"] input', "Reviewed system");
  await submit();
  expect(useArchitectLibraryStore.getState().versionNumber).toBe(1);
  expect(port.versions.get(blueprint.id)).toEqual([version]);
  expect(port.writes).toEqual([]);
  expect(panel().textContent).toContain("Reviewed system");
  expect(document.querySelector('nav button[title="Sibling system"]')).not.toBeNull();
});

it("restores the exact blueprint and selected version into a fresh store", async () => {
  const port = libraryPort();
  const project = port.createProject("Local library");
  port.createDraft(project.id, "Same", createExampleDocument("release"));
  const chosen = port.createDraft(project.id, "Same", createExampleDocument("feature"), { conversationId: "feature-chat" });
  port.freeze(chosen, "Reviewed");
  await mount(port);
  await act(async () => {
    await useArchitectLibraryStore.getState().selectBlueprint(project.id, chosen.id);
    await useArchitectLibraryStore.getState().selectVersion(1);
  });
  const freshModule = "../../stores/useArchitectLibraryStore.ts?restart";
  const { useArchitectLibraryStore: fresh } = await import(freshModule) as typeof import("../../stores/useArchitectLibraryStore");
  await fresh.getState().restoreSelection();
  expect(fresh.getState()).toMatchObject({ projectId: project.id, blueprintId: chosen.id,
    draft: { conversationId: "feature-chat" }, versionNumber: 1, version: { status: "ready" } });
});

it("shows only resources in a saved version without exposing AgSDL files", async () => {
  const port = libraryPort();
  const project = port.createProject("Project");
  const source = createExampleDocument("feature");
  const draft = port.createDraft(project.id, "Native project", source, {
    storageState: "draft",
    project: {
      revision: 1,
      files: [
        { path: "agsdl.json", size: 24, executable: false },
        { path: "agents/build.json", size: 31, executable: false },
        { path: "resources/agent.json", size: 40, executable: false },
        { path: "resources/guide.txt", size: 16, executable: false },
      ],
      settings: { schemaVersion: 1, hiddenAgentIds: [], workingFolderMode: "perExecution" },
      projection: { source: source.source, origins: { "/agents/reviewer": { file: "resources/agent.json", pointer: "" } } },
      diagnostics: [],
    },
  });
  port.projectFileContents.set("agsdl.json", '{"projectFormat":"agsdl-project-1"}');
  port.projectFileContents.set("agents/build.json", '{"instructions":"Frozen instructions"}');
  port.projectFileContents.set("resources/guide.txt", "Frozen checklist");
  port.freeze(draft, "Native archive");
  await mount(port);
  await openProject(project.name);
  await click('nav button[title="Native project"]');
  await act(async () => useArchitectLibraryStore.getState().selectVersion(1));
  expect(panel().textContent).toContain("Version 1 · read-only");
  expect(panel().textContent).not.toContain("Save version");
  expect(panel().querySelector('[role="tab"]')).toBeNull();
  await click('aside button[aria-label="More actions"]');
  await buttonByText('[role="menuitem"]', "Resources");
  const files = document.querySelector('[role="dialog"]')!;
  expect(files.querySelector("pre")?.textContent).toContain("Frozen checklist");
  expect([...files.querySelectorAll("nav button")].map(button => button.textContent?.trim())).toEqual(["guide.txt"]);
  expect(files.querySelector("textarea")).toBeNull();
  expect(port.writes).toEqual([]);
});

it("imports text resources from the system menu without overwriting existing files", async () => {
  const port = libraryPort();
  const project = port.createProject("Project");
  const source = createExampleDocument("feature");
  const draft = port.createDraft(project.id, "System", source, {
    storageState: "draft",
    project: {
      revision: 1, files: [],
      settings: { schemaVersion: 1, hiddenAgentIds: [], workingFolderMode: "perExecution" },
      projection: { source: source.source, origins: {} }, diagnostics: [],
    },
  });
  await mount(port);
  await openProject(project.name);
  await click('nav button[title="System"]');
  const importFile = async (file: File) => {
    await systemAction("Add text resources…", "System");
    const input = document.querySelector<HTMLInputElement>('[data-testid="architect-resource-input"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  };
  await importFile(new File(["Project context"], "Brief.md"));
  expect(port.projectFileContents.get("resources/Brief.md")).toBe("Project context");
  expect(port.drafts.get(draft.id)?.project?.files).toEqual([{ path: "resources/Brief.md", size: 15, executable: false }]);
  await importFile(new File(["Different text"], "brief.md"));
  expect(host.querySelector('nav [role="alert"]')?.textContent).toContain("already exists");
  await importFile(new File([new Uint8Array([0xff])], "invalid.txt"));
  expect(host.querySelector('nav [role="alert"]')?.textContent).toContain("is not a UTF-8 text file");
  expect(port.writes).toEqual([{ blueprintId: draft.id, expectedRevision: 1 }]);
});
