import { afterEach, expect, it } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ARCHIVE_RUN_PROJECT, type LaunchPreview, type LaunchRequest } from "../../services/ipc/architectLaunch";
import type { VersionKey } from "../../services/ipc/architectLibrary";
import { installTauriRuntimeMock, removeTauriRuntimeMock } from "../../test-utils/tauriRuntime";
import { fillField } from "../architect/architectLibrary.testSupport";
import ArchitectLaunchDialog from "./ArchitectLaunchDialog";

let root: Root | undefined;
let host: HTMLDivElement | undefined;
const archive = { blueprintId: "blueprint", number: 1 };
const scope = { projectId: ARCHIVE_RUN_PROJECT, planId: archive.blueprintId, branch: "versions" };
const receipt = {
  identity: { systemStartId: "run", snapshotId: "snapshot" },
  source: { owner: scope, revision: "1", sourceSha256: "digest" },
};

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host?.remove();
  removeTauriRuntimeMock();
});

async function show(version: VersionKey) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(<ArchitectLaunchDialog initialVersion={version} />); });
}

const dialog = () => document.querySelector("[role=dialog]")!;
const submit = () => dialog().querySelector<HTMLButtonElement>("button.is-primary")!;

function install(invoke: (command: string, input: Record<string, unknown>) => unknown) {
  installTauriRuntimeMock(async (command, input) => {
    if (command === "architect_list_projects") return [{ id: "project", name: "Project" }];
    if (command === "architect_list_blueprints") return [{ id: archive.blueprintId, name: "System" }];
    if (command === "architect_list_versions") return [{ ...archive, storageState: "archive", note: null }];
    if (command === "architect_launch_run_systems") return [];
    return invoke(command, input as Record<string, unknown>);
  });
}

function preview(patch: Partial<LaunchPreview> = {}): LaunchPreview {
  return {
    version: archive, note: null, startMessageRequired: false, startMessageHint: null,
    workingFolderMode: "perExecution", configuration: { workingFolder: null }, folderReuseToken: null,
    blockers: [], secrets: [], availableModels: [], consentToken: null,
    agentMcp: {}, remoteMcp: {}, remoteMcpSetup: {}, mcpDirectTools: {}, mcpNotes: [],
    permissions: {
      title: null, authoredId: "system", contract: "agsdl-0.4.0", packageFormat: "agsdl-archive-1",
      projectFormat: "agsdl-project-1", stagedSha256: "digest", historyWillBeRemoved: false, entryPoint: "entry",
      agents: {}, directCalls: [], mcpServers: {}, files: [], externalReferences: [], warnings: [],
    },
    ...patch,
  };
}

it("requires an explicit version when the just-saved version disappeared", async () => {
  const prepared: unknown[] = [];
  install((command, input) => {
    if (command !== "architect_launch_prepare") throw new Error(command);
    prepared.push(input.version);
    return preview();
  });
  await show({ ...archive, number: 2 });
  expect(dialog().querySelector("[role=alert]")?.textContent).toContain("Version 2");
  expect(submit().disabled).toBe(true);
  expect(prepared).toEqual([]);
  await act(async () => {
    const select = dialog().querySelector("select")!;
    select.value = "1";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(prepared).toEqual([archive]);
  expect(submit().disabled).toBe(false);
});

it("shows the completion command and when it runs before sending consent", async () => {
  const consentToken = "permission-review";
  const current = preview({ consentToken });
  current.permissions.agents.worker = {
    usage: "reachable", harness: "codex", harnessVersion: null, model: null, mcpServers: [],
    permissions: { preset: "workspace", directories: {}, outside: null, reviewer: null, rules: [] },
    completionCheck: "echo verify", completionCheckChoices: ["done", "retry"], completionCheckMaxFailures: "3",
  };
  const requests: LaunchRequest[] = [];
  install((command, input) => {
    if (command === "architect_launch_prepare") return current;
    if (command === "architect_launch_start") { requests.push(input.request as LaunchRequest); return receipt; }
    throw new Error(command);
  });
  await show(archive);
  await act(async () => submit().click());
  expect(requests).toEqual([]);
  expect(dialog().textContent).toContain("After the agent submits one of these choices: done, retry.");
  expect(dialog().querySelector("code")?.textContent).toBe("echo verify");
  expect(dialog().textContent).toContain("Failure limit 3.");
  expect(submit().textContent).toContain("Allow and launch");
  await act(async () => submit().click());
  expect(requests[0].consentToken).toBe(consentToken);
});

it("rechecks when the folder becomes occupied and requires an explicit confirmation", async () => {
  const requests: LaunchRequest[] = [];
  install((command, input) => {
    if (command === "architect_launch_prepare") return preview({
      folderReuseToken: requests.length > 0 ? `folder-identity-${requests.length}` : null,
      workingFolderMode: "atLaunch", configuration: { workingFolder: "/workspace" },
    });
    if (command === "architect_launch_start") {
      requests.push(input.request as LaunchRequest);
      if (requests.length === 1) throw { code: "WORKING_FOLDER_IN_USE" };
      if (requests.length === 2) throw { code: "WORKING_FOLDER_CHANGED" };
      return receipt;
    }
    throw new Error(command);
  });
  await show(archive);
  await act(async () => submit().click());
  expect(requests.map(request => request.folderReuseToken)).toEqual([null]);
  expect(submit().disabled).toBe(true);
  const checkbox = dialog().querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await act(async () => checkbox.click());
  expect(submit().disabled).toBe(false);
  await act(async () => submit().click());
  expect(requests.map(request => request.folderReuseToken)).toEqual([null, "folder-identity-1"]);
  expect(submit().disabled).toBe(true);
  expect(checkbox.checked).toBe(false);
  await act(async () => checkbox.click());
  await act(async () => submit().click());
  expect(requests.map(request => request.folderReuseToken)).toEqual([null, "folder-identity-1", "folder-identity-2"]);
});

it("allows a one-off folder even for a system that usually creates its own folder", async () => {
  const automaticWorkingFolder = "/Documents/Macro";
  const requests: LaunchRequest[] = [];
  install((command, input) => {
    if (command === "architect_launch_prepare") {
      expect(input.automaticFolder).toBe(true);
      return preview({
        automaticWorkingFolder,
        configuration: input.configuration as LaunchRequest["configuration"] ?? { workingFolder: null },
      });
    }
    if (command === "plugin:dialog|open") return "/workspace/one-off";
    if (command === "architect_launch_start") { requests.push(input.request as LaunchRequest); return receipt; }
    throw new Error(command);
  });
  const click = async (label: string) => {
    const button = [...dialog().querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent?.includes(label));
    expect(button).toBeDefined();
    await act(async () => button!.click());
  };
  await show(archive);
  const settings = [...dialog().querySelectorAll<HTMLButtonElement>('button[aria-expanded]')]
    .find(button => button.textContent?.includes("Version 1"));
  expect(settings?.getAttribute("aria-expanded")).toBe("false");
  await act(async () => settings!.click());
  expect(settings?.getAttribute("aria-expanded")).toBe("true");
  expect(dialog().textContent).toContain(automaticWorkingFolder);
  await click("Choose a folder");
  expect(dialog().textContent).toContain("/workspace/one-off");
  await click("Use automatic folder");
  expect(dialog().textContent).toContain(automaticWorkingFolder);
  expect(dialog().textContent).not.toContain("/workspace/one-off");
  await click("Choose a folder");
  await act(async () => submit().click());
  expect(requests[0].configuration.workingFolder).toBe("/workspace/one-off");
});

it.each([
  ["CODEX_AUTH_VERSION_UNQUALIFIED", "Use Codex 0.167.0 for file authentication", "#explicit-existing-file-authentication"],
  ["CODEX_LOGIN_REQUIRED", "Sign in to Codex through Macro’s private profile", "#private-login"],
])("shows how to resolve %s when Codex auth changes at launch", async (code, guidance, anchor) => {
  let blocked = false;
  install((command) => {
    if (command === "architect_launch_prepare") return preview({
      blockers: blocked ? [{ code: "codexUnavailable", subject: code }] : [],
    });
    if (command === "architect_launch_start") {
      blocked = true;
      throw { code };
    }
    throw new Error(command);
  });
  await show(archive);
  await act(async () => submit().click());
  expect(dialog().textContent).toContain(guidance);
  expect(dialog().querySelector("a")?.hash).toBe(anchor);
  expect(dialog().querySelector("a")?.pathname).toBe("/Andrologic/Macro/blob/main/docs/agsdl-codex-native.md");
  expect(submit().disabled).toBe(true);
});

it("applies the selected replacement model to this launch", async () => {
  const requests: LaunchRequest[] = [];
  install((command, input) => {
    if (command === "architect_launch_prepare") return preview({
      availableModels: ["available-model"], blockers: Object.keys(input.modelOverrides ?? {}).length
        ? [] : [{ code: "modelUnavailable", subject: "worker" }],
    });
    if (command === "architect_launch_start") {
      requests.push(input.request as LaunchRequest);
      return receipt;
    }
    throw new Error(command);
  });
  await show(archive);
  expect(submit().disabled).toBe(true);
  const models = [...dialog().querySelectorAll("select")].find(select => select.textContent?.includes("available-model"))!;
  await act(async () => {
    models.value = "available-model";
    models.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(submit().disabled).toBe(false);
  await act(async () => submit().click());
  expect(requests[0].modelOverrides).toEqual({ worker: { name: "available-model" } });
});

it("preserves the file and pointer when a reserved secret prevents archive preview", async () => {
  install(command => {
    if (command !== "architect_launch_prepare") throw new Error(command);
    throw {
      code: "MCP_SECRET_RESERVED",
      source: { path: "secrets.json", pointer: "/worker/0" },
    };
  });
  await show(archive);
  const alert = dialog().querySelector("[role=alert]")?.textContent;
  expect(alert).toContain("This project declares a reserved MCP secret name.");
  expect(alert).toContain("secrets.json#/worker/0");
  expect(submit().disabled).toBe(true);
});

it("explains the approval scope and flags interpreter environment secrets", async () => {
  const current = preview({
    consentToken: "permission-review",
    mcpDirectTools: { worker: ["call"] },
    secrets: [
      { server: "worker", name: "HOME", stored: true },
      { server: "worker", name: "NODE_OPTIONS", stored: true },
      { server: "worker", name: "API_TOKEN", stored: true },
    ],
  });
  current.permissions.directCalls.push({
    usage: "reachable", location: { file: "agsdl.json", pointer: "/flow/steps/call" },
    target: { type: "mcp", server: "worker", tool: "call" },
  });
  current.permissions.mcpServers.worker = {
    usage: "reachable", transport: { type: "local", command: ["serve"] },
    packagedFiles: ["serve"], requiredSecrets: ["HOME", "NODE_OPTIONS", "API_TOKEN"],
  };
  install(command => {
    if (command === "architect_launch_prepare") return current;
    throw new Error(command);
  });
  await show(archive);
  await act(async () => submit().click());
  const text = dialog().textContent;
  expect(text).toContain("Your approval covers the code of the tools shipped with this blueprint and the files they declare.");
  expect(text).toContain("It does not cover files in your working folder that a tool might read or run");
  expect(text).toContain("The tool “worker” receives the secret HOME.");
  expect(text).toContain("The tool “worker” receives the secret NODE_OPTIONS.");
  expect(text).toContain("Environment variables · HOME, NODE_OPTIONS, API_TOKEN");
  expect(text).not.toContain("The tool “worker” receives the secret API_TOKEN.");
});

it("validates launch fields before sending a typed object for the chosen version", async () => {
  const requests: LaunchRequest[] = [];
  install((command, input) => {
    if (command === "architect_launch_prepare") return preview({
      startMessageHint: "Use the tracker ticket.",
      launchFields: {
        version: "macro-launch-fields/1",
        fields: [
          { key: "ticket", label: "Ticket", type: "text", required: true },
          { key: "budget", label: "Budget", type: "number", required: true },
          { key: "publish", label: "Publish", type: "boolean", required: true },
          { key: "notes", label: "Notes", type: "text", required: false },
          { key: "limit", label: "Limit", type: "number", required: false },
        ],
      },
    });
    if (command === "architect_launch_start") {
      requests.push(input.request as LaunchRequest);
      return receipt;
    }
    throw new Error(command);
  });

  await show(archive);
  expect(dialog().querySelector("#launch-start-message")).toBeNull();
  expect(dialog().textContent).toContain("Use the tracker ticket.");
  const field = (key: string) => dialog().querySelector(`[id$="-${key}"]`)!;
  await fillField(field("ticket"), "  ");
  await fillField(field("budget"), "0");
  await act(async () => {
    const select = field("publish") as HTMLSelectElement;
    select.value = "false";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(submit().disabled).toBe(true);
  await fillField(field("ticket"), "Révision");
  expect(field("limit").getAttribute("inputmode")).toBe("decimal");
  await fillField(field("limit"), "1e");
  expect(field("limit").getAttribute("aria-invalid")).toBe("true");
  expect(submit().disabled).toBe(true);
  await fillField(field("limit"), "");
  expect(submit().disabled).toBe(false);
  await act(async () => submit().click());
  expect(requests[0]).toMatchObject({
    version: archive, startMessage: null, launchValues: { ticket: "Révision", budget: 0, publish: false },
  });
  expect(requests[0].launchValues).not.toHaveProperty("notes");
  expect(requests[0].launchValues).not.toHaveProperty("limit");
});

it("keeps separate text and JSON drafts across version changes and a failed launch", async () => {
  const second = { ...archive, number: 2 };
  const requests: LaunchRequest[] = [];
  installTauriRuntimeMock(async (command, input) => {
    if (command === "architect_list_projects") return [{ id: "project", name: "Project" }];
    if (command === "architect_list_blueprints") return [{ id: archive.blueprintId, name: "System" }];
    if (command === "architect_list_versions") return [archive, second].map(version => ({ ...version, storageState: "archive", note: null }));
    if (command === "architect_launch_run_systems") return [];
    if (command === "architect_launch_prepare") {
      const version = (input as { version: VersionKey }).version;
      return preview({ version, startMessageRequired: true, runInputSchema: version.number === 2 ? { type: "object" } : null });
    }
    if (command === "architect_launch_start") {
      requests.push((input as { request: LaunchRequest }).request);
      if (requests.length === 1) throw new Error("Launch failed");
      return receipt;
    }
    throw new Error(command);
  });
  await show(archive);
  const message = () => dialog().querySelector<HTMLTextAreaElement>("#launch-start-message")!;
  const chooseVersion = (number: number) => act(async () => {
    const select = dialog().querySelector<HTMLSelectElement>('select[id$="-version"]')!;
    select.value = String(number);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await fillField(message(), "Review");
  await act(async () => dialog().querySelector<HTMLButtonElement>("button[aria-expanded][aria-controls]")!.click());
  await chooseVersion(2);
  expect(message().value).toBe("");
  expect(submit().disabled).toBe(true);
  const json = '{"ticket":42}';
  await fillField(message(), json);
  await act(async () => submit().click());
  expect(requests[0]).toMatchObject({ version: second, startMessage: json });
  expect(message().value).toBe(json);
  await chooseVersion(1);
  expect(message().value).toBe("Review");
  await chooseVersion(2);
  expect(message().value).toBe(json);
  await act(async () => submit().click());
  expect(requests[1]).toMatchObject({ version: second, startMessage: json });
});

it("preserves the text of the free-form message for versions without fields", async () => {
  const requests: LaunchRequest[] = [];
  install((command, input) => {
    if (command === "architect_launch_prepare") return preview({ startMessageRequired: true });
    if (command === "architect_launch_start") { requests.push(input.request as LaunchRequest); return receipt; }
    throw new Error(command);
  });
  await show(archive);
  const message = "  Review the ticket.\nInclude details.  ";
  await fillField(dialog().querySelector("#launch-start-message")!, message);
  await act(async () => submit().click());
  expect(requests[0].startMessage).toBe(message);
  expect(requests[0]).not.toHaveProperty("launchValues");
});

it("keeps the first step instruction on a local launch without repeating an identical message", async () => {
  const requests: LaunchRequest[] = [];
  const entryPrompt = "Count today's orders.";
  install((command, input) => {
    if (command === "architect_launch_prepare") return preview({ startMessageRequired: true, entryPrompt });
    if (command === "architect_launch_start") { requests.push(input.request as LaunchRequest); return receipt; }
    throw new Error(command);
  });
  await show(archive);
  expect(dialog().textContent).toContain(entryPrompt);
  await fillField(dialog().querySelector("#launch-start-message")!, entryPrompt);
  await act(async () => submit().click());
  expect(requests[0].startMessage).toBe(entryPrompt);
});

async function showCatalog() {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(<ArchitectLaunchDialog />); });
}

async function catalogOptions() {
  const toggle = dialog().querySelector<HTMLButtonElement>("button[aria-expanded]")!;
  if (toggle.getAttribute("aria-expanded") === "false") await act(async () => toggle.click());
  return Array.from(document.querySelectorAll<HTMLButtonElement>("[data-macro-dialog-portal] button"));
}

function installCatalog(projectNames: string[], failures = new Set<string>(), versions = [1]) {
  const started: VersionKey[] = [];
  installTauriRuntimeMock(async (command, input) => {
    if (command === "architect_list_projects") return projectNames.map((name, index) => ({ id: String(index), name }));
    if (command === "architect_list_blueprints") {
      if (failures.has(input!.projectId as string)) throw new Error("project unavailable");
      return [{ id: `system-${input!.projectId}`, name: "Review" }];
    }
    if (command === "architect_list_versions") {
      if (failures.has(input!.blueprintId as string)) throw new Error("versions unavailable");
      return versions.map(number => ({ blueprintId: input!.blueprintId, number, storageState: "archive" }));
    }
    if (command === "architect_launch_prepare") return preview({ version: input!.version as VersionKey });
    if (command === "architect_launch_start") {
      started.push((input!.request as LaunchRequest).version);
      return receipt;
    }
    if (command === "architect_launch_run_systems") return [];
    throw new Error(command);
  });
  return started;
}

it("keeps the chosen version launchable when retrying a partial catalog reveals a newer version", async () => {
  const failures = new Set(["0", "system-1"]);
  const versions = [1];
  const started = installCatalog(["Alpha", "Beta", "Gamma"], failures, versions);
  await showCatalog();
  const options = await catalogOptions();
  expect(options.map(option => option.textContent)).toEqual(["Review"]);
  await act(async () => options[0].click());
  expect(submit().disabled).toBe(false);
  const retry = dialog().querySelector<HTMLButtonElement>("[role=alert] button")!;
  failures.clear();
  versions.push(2);
  await act(async () => retry.click());
  expect(dialog().querySelector("[role=alert]")).toBeNull();
  expect((await catalogOptions()).map(option => option.textContent)).toEqual(["Review · Alpha", "Review · Beta", "Review · Gamma"]);
  await act(async () => submit().click());
  expect(started).toEqual([{ blueprintId: "system-2", number: 1 }]);
});

it("leaves consent and offers another retry when a partial catalog reload fails", async () => {
  let reads = 0;
  let failReload!: (reason: Error) => void;
  installTauriRuntimeMock(async (command, input) => {
    if (command === "architect_list_projects") {
      if (++reads === 2) return new Promise((_, reject) => { failReload = reject; });
      return [{ id: "project", name: "Project" }, { id: "other", name: "Other" }];
    }
    if (command === "architect_list_blueprints") {
      if (input!.projectId === "other") {
        if (reads === 1) throw new Error("project unavailable");
        return [];
      }
      return [{ id: archive.blueprintId, name: "Review" }];
    }
    if (command === "architect_list_versions") return [{ ...archive, storageState: "archive" }];
    if (command === "architect_launch_prepare") return preview({ consentToken: "review" });
    throw new Error(command);
  });
  await showCatalog();
  const [option] = await catalogOptions();
  await act(async () => option.click());
  const retry = () => dialog().querySelector<HTMLButtonElement>("[role=alert] button")!.click();
  await act(async () => retry());
  await act(async () => submit().click());
  expect(submit().textContent).toContain("Allow and launch");
  await act(async () => failReload(new Error("catalog unavailable")));
  expect(dialog().querySelector("[role=alert]")?.textContent).toContain("Macro could not list your blueprints.");
  expect(submit().disabled).toBe(true);
  await act(async () => retry());
  expect(dialog().querySelector("[role=alert]")).toBeNull();
  expect(submit().textContent).toContain("Continue");
  expect(submit().disabled).toBe(false);
});

it("distinguishes a failed catalog from an empty catalog on retry", async () => {
  const projects = ["Alpha"];
  installCatalog(projects, new Set(["system-0"]));
  await showCatalog();
  expect(dialog().textContent).toContain("Macro could not list your blueprints.");
  expect(dialog().textContent).not.toContain("No blueprint is ready");
  expect(dialog().textContent).not.toContain("Checking…");
  expect(submit().hasAttribute("title")).toBe(false);
  projects.length = 0;
  await act(async () => dialog().querySelector<HTMLButtonElement>("[role=alert] button")!.click());
  expect(dialog().querySelector("[role=alert]")).toBeNull();
  expect(dialog().textContent).toContain("No blueprint is ready");
  expect(dialog().textContent).not.toContain("Checking…");
  expect(submit().hasAttribute("title")).toBe(false);
  expect(submit().disabled).toBe(true);
});

for (const index of [0, 1]) {
  it(`launches the correct same-named system in project ${index}`, async () => {
    const started = installCatalog(["Alpha", "Alpha"]);
    await showCatalog();
    const options = await catalogOptions();
    expect(options.map(option => option.textContent)).toEqual(["Review · Alpha · system-0", "Review · Alpha · system-1"]);
    await act(async () => options[index].click());
    await act(async () => submit().click());
    expect(started).toEqual([{ blueprintId: `system-${index}`, number: 1 }]);
  });
}
