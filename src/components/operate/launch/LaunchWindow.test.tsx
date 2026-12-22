import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import { act } from "react";
import { ARCHIVE_RUN_PROJECT, type LaunchConfiguration, type LaunchPreview, type LaunchRequest } from "../../../services/ipc/architectLaunch";
import { openWorkflowRun030, workflowRunTargetSnapshot030 } from "../../../services/workflowAgentTasks";
import { openClassicTasks, operateSelectionSnapshot } from "../../../services/operateWorkspace";
import { createDemoRuntime } from "../../../demo/runtime";
import { useAppStore } from "../../../stores/useAppStore";
import { useArchitectLaunchStore } from "../../../stores/useArchitectLaunchStore";
import { byText, click, createHost, fillField, flush, installNative, removeNative } from "../../architect/architectLibrary.testSupport";
import { notify } from "../../ui/toastService";
import ArchitectLaunchDialog from "../ArchitectLaunchDialog";

const archive = { blueprintId: "bp", number: 2 };
const scope = { projectId: ARCHIVE_RUN_PROJECT, planId: "bp", branch: "versions" };
const receipt = { identity: { systemStartId: "run-1", snapshotId: "snap" }, source: { owner: scope, revision: "2", sourceSha256: "digest" } };

let view: ReturnType<typeof createHost>;
let startHandler: () => unknown = () => receipt;
let calls: Array<{ command: string; args: Record<string, unknown> }>;
let actionRequired: ReturnType<typeof spyOn<typeof notify, "actionRequired">>;
const initialLaunch = useArchitectLaunchStore.getState();
const initialMode = useAppStore.getState().mode;

function preview(patch: Partial<LaunchPreview> = {}): LaunchPreview {
  return {
    version: archive, note: "Added the reviewer", startMessageRequired: false, startMessageHint: null,
    workingFolderMode: "perExecution", configuration: { workingFolder: null }, folderReuseToken: null,
    blockers: [], secrets: [], availableModels: [], consentToken: null,
    agentMcp: {}, remoteMcp: {}, remoteMcpSetup: {}, mcpDirectTools: {}, mcpNotes: [],
    permissions: {
      title: null, authoredId: "system", contract: "agsdl-0.4.0", packageFormat: "agsdl-archive-1", projectFormat: "agsdl-project-1",
      stagedSha256: "digest", historyWillBeRemoved: false, entryPoint: "entry", agents: {}, directCalls: [], mcpServers: {},
      files: [], externalReferences: [], warnings: [],
    },
    ...patch,
  };
}

const versions = [
  { blueprintId: "bp", number: 1, storageState: "archive", note: null },
  { blueprintId: "bp", number: 2, storageState: "archive", note: "Added the reviewer" },
];

function install(prepare: (input: Record<string, unknown>) => LaunchPreview | Promise<LaunchPreview>, extra: (command: string, args: Record<string, unknown>) => unknown = () => { throw new Error("unexpected"); }, listVersions = () => versions) {
  installNative(async (command, args) => {
    calls.push({ command, args });
    switch (command) {
      case "architect_list_projects": return [{ id: "p", name: "Project" }];
      case "architect_list_blueprints": return [{ id: "bp", name: "Code review" }];
      case "architect_list_versions": return listVersions();
      case "architect_launch_prepare": return prepare(args);
      case "architect_launch_run_systems": return [];
      case "architect_launch_start": return startHandler();
      default: return extra(command, args);
    }
  });
}

const show = async (version: typeof archive | null = archive) => {
  view = createHost();
  await view.render(<ArchitectLaunchDialog initialVersion={version ?? undefined} />);
  await flush();
};
const dialog = () => document.querySelector('[role="dialog"]')!;
const primary = () => dialog().querySelector<HTMLButtonElement>("footer button.is-primary")!;
const started = () => calls.filter(call => call.command === "architect_launch_start").map(call => call.args.request as LaunchRequest);

beforeEach(() => {
  calls = [];
  startHandler = () => receipt;
  actionRequired = spyOn(notify, "actionRequired").mockReturnValue("toast");
  useArchitectLaunchStore.setState({ window: { version: archive } });
  useAppStore.setState({ mode: "Chat" });
  openWorkflowRun030(null);
});
afterEach(() => {
  view?.unmount();
  removeNative();
  actionRequired.mockRestore();
  useArchitectLaunchStore.setState(initialLaunch);
  useAppStore.setState({ mode: initialMode });
  openWorkflowRun030(null);
});

it("names the system in the title and summarizes version, place and moment on one line", async () => {
  install(() => preview());
  await show();
  expect(dialog().querySelector("header strong")?.textContent).toBe("Launch “Code review”");
  const summary = dialog().querySelector<HTMLButtonElement>("button[aria-expanded]")!;
  expect(summary.textContent).toContain("Version 2");
  expect(summary.textContent).toContain("This machine");
  expect(summary.textContent).toContain("Now");
  expect(summary.getAttribute("aria-expanded")).toBe("false");
  expect(dialog().textContent).not.toContain("Added the reviewer");
  expect(dialog().textContent).not.toContain("Working folder");
});

it("prefills an editable run name and keeps version and machine details available", async () => {
  install(() => preview());
  await show();
  await click(dialog().querySelector("button[aria-expanded]"));
  expect(dialog().textContent).toContain("Added the reviewer");
  expect(dialog().textContent).toContain("Where");
  expect(dialog().textContent).toContain("When");
  const options = [...dialog().querySelectorAll("select option")].map(option => option.textContent);
  expect(options[0]).toContain("Version 2 · latest");
  const name = dialog().querySelector<HTMLInputElement>("input")!;
  expect(name.value).toStartWith("Code review · ");
  await fillField(name, "Friday review");
  await click(primary());
  expect(started()[0].name).toBe("Friday review");
});

it("persists the suggested run name when the launch form is left unchanged", async () => {
  install(() => preview());
  await show();
  expect(dialog().querySelector("input")).toBeNull();
  await click(dialog().querySelector("button[aria-expanded]"));
  const suggested = dialog().querySelector<HTMLInputElement>("input")!.value;
  expect(suggested).toStartWith("Code review · ");
  await click(primary());
  expect(started()[0].name).toBe(suggested);
});

it("keeps the run name accessible when there are no destination projects", async () => {
  const { standaloneProjects, projectGroups } = useAppStore.getState();
  await act(async () => { useAppStore.setState({ standaloneProjects: [], projectGroups: [] }); });
  try {
    install(() => preview());
    await show();
    expect(dialog().textContent).not.toContain("Destination project");
    await click(dialog().querySelector('section[aria-label="Launch summary"] button'));
    const name = dialog().querySelector<HTMLInputElement>('section[aria-label="Launch summary"] input')!;
    await fillField(name, "Independent run");
    await click(primary());
    expect(started()[0].name).toBe("Independent run");
    expect(started()[0].configuration.projectId).toBeUndefined();
  } finally {
    await act(async () => { useAppStore.setState({ standaloneProjects, projectGroups }); });
  }
});

it("marks a version that is not the latest in the summary", async () => {
  install(args => preview({ version: args.version as typeof archive }));
  await show({ ...archive, number: 1 });
  expect(dialog().querySelector("button[aria-expanded]")?.textContent).toContain("Version 1 (older)");
});

it("shows the author's hint with a required start message and blocks launching until it is written", async () => {
  install(() => preview({ startMessageRequired: true, startMessageHint: "Describe the repository and the branch to review." }));
  await show();
  expect(dialog().textContent).toContain("Author’s hint: Describe the repository and the branch to review.");
  expect(dialog().querySelector("textarea")?.getAttribute("placeholder")).toBeNull();
  expect(primary().disabled).toBe(true);
  expect(primary().title).toBe("Write a start message.");
  await fillField(dialog().querySelector("textarea")!, "Review main");
  expect(primary().disabled).toBe(false);
  await click(primary());
  expect(started()[0].startMessage).toBe("Review main");
});

it("hides the start message when the system needs none, and sends none", async () => {
  install(() => preview({ startMessageRequired: false, startMessageHint: "ignored" }));
  await show();
  expect(!!dialog().querySelector("textarea")).toBe(false);
  await click(primary());
  expect(started()[0].startMessage).toBeNull();
});

it("asks for a missing secret in place, never shows its value, and releases the launch once it is stored", async () => {
  let stored = false;
  const permissions = preview().permissions;
  permissions.mcpServers.github = {
    usage: "reachable", transport: { type: "local", command: ["sh", "serve.sh"] },
    packagedFiles: ["serve.sh"], requiredSecrets: ["GITHUB_TOKEN"],
  };
  install(() => preview({ permissions, secrets: [{ server: "github", name: "GITHUB_TOKEN", stored, legacyResetRequired: !stored }] }), (command, args) => {
    if (command !== "architect_launch_set_secret") throw new Error(command);
    stored = true;
    expect(args).toMatchObject({ server: "github", name: "GITHUB_TOKEN", value: "ghp_secret" });
    return undefined;
  });
  await show();
  expect(dialog().textContent).toContain("Before you launch");
  expect(dialog().textContent).toContain("The tool “github” needs “GITHUB_TOKEN”.");
  expect(dialog().textContent).toContain("Macro could not verify where the old secret was used.");
  expect(dialog().textContent).toContain("If its command, arguments, or packaged files change, enter the secret again and approve the new version.");
  expect(primary().disabled).toBe(true);
  expect(primary().title).toBe("1 thing left to settle.");
  const field = dialog().querySelector<HTMLInputElement>('input[type="password"]')!;
  expect(field.autocomplete).toBe("off");
  await fillField(field, "ghp_secret");
  await click(byText("button", "Save secret", dialog()));
  await flush();
  expect(dialog().textContent).toContain("“GITHUB_TOKEN” saved.");
  expect(dialog().textContent).not.toContain("ghp_secret");
  expect(dialog().textContent).not.toContain("Before you launch");
  expect(primary().disabled).toBe(false);
});

it("keeps what was typed and says so when a secret cannot be saved", async () => {
  install(() => preview({ secrets: [{ server: "github", name: "GITHUB_TOKEN", stored: false }] }), () => { throw { code: "VAULT" }; });
  await show();
  await fillField(dialog().querySelector('input[type="password"]')!, "value");
  await click(byText("button", "Save secret", dialog()));
  await flush();
  expect(dialog().querySelector("[role=alert]")?.textContent).toBe("Macro could not save this secret.");
  expect(dialog().querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe("value");
});

it("offers a replacement picker for a missing model and keeps the choice out of the version", async () => {
  install(args => preview({
    availableModels: ["model-a", "model-b"],
    blockers: Object.keys(args.modelOverrides ?? {}).length ? [] : [{ code: "modelUnavailable", subject: "reviewer" }],
  }));
  await show();
  expect(dialog().textContent).toContain("The model of the agent “reviewer” is not available.");
  expect(dialog().textContent).toContain("This choice applies to this run only. It is not saved in the version.");
  expect(primary().disabled).toBe(true);
  const picker = dialog().querySelector<HTMLSelectElement>('select[aria-label="Replacement model for reviewer"]')!;
  await act(async () => { picker.value = "model-b"; picker.dispatchEvent(new Event("change", { bubbles: true })); });
  await flush();
  expect(primary().disabled).toBe(false);
  // The choice stays reachable in the details once the problem is gone.
  await click(dialog().querySelector("button[aria-expanded]"));
  expect(dialog().textContent).toContain("Models replaced for this run");
  expect(dialog().textContent).toContain("The model of the agent “reviewer” is replaced.");
  await click(primary());
  expect(started()[0].modelOverrides).toEqual({ reviewer: { name: "model-b" } });
});

it("imports an Argentic config from the launch dialog and rechecks immediately", async () => {
  let configured = false;
  install(() => {
    if (!configured) throw { code: "ARGENTIC_PROVIDER_CONFIG" };
    return preview({ argenticModels: ["local/model"] });
  }, (command, args) => {
    expect(command).toBe("architect_launch_install_argentic_config");
    expect(args).toEqual({ contents: '{"providers":{}}' });
    configured = true;
  });
  await show();
  expect(primary().disabled).toBe(true);
  const input = dialog().querySelector<HTMLInputElement>('input[type="file"]')!;
  const file = new File(['{"providers":{}}'], "argentic.json", { type: "application/json" });
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await flush();
  expect(configured).toBe(true);
  expect(primary().disabled).toBe(false);
});

it("shows the Argentic import alongside a blocking unavailable model", async () => {
  install(() => preview({ argenticModels: ["local/model"], blockers: [{ code: "modelUnavailable", subject: "reviewer" }] }));
  await show();
  expect(primary().disabled).toBe(true);
  expect(dialog().querySelector('input[type="file"]')).not.toBeNull();
  expect(dialog().querySelector('section[aria-label="Launch summary"] input[type="file"]')).toBeNull();
});

it("says plainly when the engine offers no other model", async () => {
  install(() => preview({ availableModels: [], blockers: [{ code: "modelUnavailable", subject: "reviewer" }] }));
  await show();
  expect(dialog().textContent).toContain("The engine offers no other model right now.");
  expect(!!dialog().querySelector('select[aria-label^="Replacement model"]')).toBe(false);
});

it("asks for a working folder, shows the chosen one in the summary and checks it again", async () => {
  const prepared: unknown[] = [];
  install(args => {
    prepared.push(args.configuration);
    const chosen = (args.configuration as { workingFolder: string } | null)?.workingFolder ?? null;
    return preview({ workingFolderMode: "atLaunch", configuration: { workingFolder: chosen },
      blockers: chosen ? [] : [{ code: "workingFolderRequired", subject: "" }] });
  }, command => { if (command === "plugin:dialog|open") return "/home/me/project"; throw new Error(command); });
  await show();
  expect(dialog().textContent).toContain("Choose the folder this blueprint will work in.");
  expect(dialog().querySelector("button[aria-expanded]")?.textContent).toContain("No folder chosen");
  expect(primary().disabled).toBe(true);
  await click(byText("button", "Choose a folder", dialog()));
  await flush();
  expect(prepared.at(-1)).toEqual({ workingFolder: "/home/me/project" });
  expect(dialog().querySelector("button[aria-expanded]")?.textContent).toContain("project");
  expect(primary().disabled).toBe(false);
});

it("keeps the launch closed until the person confirms a folder another run already uses", async () => {
  install(() => preview({ workingFolderMode: "atLaunch", configuration: { workingFolder: "/home/me/project" }, folderReuseToken: "token" }));
  await show();
  expect(dialog().textContent).toContain("Another active run uses this folder.");
  expect(dialog().textContent).toContain("/home/me/project");
  expect(primary().disabled).toBe(true);
  await click(dialog().querySelector('input[type="checkbox"]'));
  expect(primary().disabled).toBe(false);
  await click(primary());
  expect(started()[0].folderReuseToken).toBe("token");
});

it("explains tool problems in plain words, with the code on demand and no way to fix them here", async () => {
  install(() => preview({ blockers: [{ code: "mcpIsolationUnavailable", subject: "github" }] }));
  await show();
  const text = dialog().textContent ?? "";
  expect(text).toContain("Macro cannot run the tool “github” in a protected space on this computer");
  expect(text).toContain("Only the author of this blueprint can change this, in Architect.");
  expect(text).not.toContain("MCP");
  expect(dialog().querySelector("details")?.textContent).toContain("mcpIsolationUnavailable · github");
  expect(primary().disabled).toBe(true);
});

it.each([
  ["macosArm64", "macOS ARM64"],
  ["linuxArm64", "Linux ARM64"],
] as const)("explains the supported Codex versions on %s and links to installation instructions", async (codexPlatform, platformName) => {
  install(() => preview({
    blockers: [{ code: "codexUnavailable", subject: "CODEX_VERSION_UNQUALIFIED", codexPlatform }],
  }));
  await show();
  expect(dialog().textContent).toContain(`Install the complete official Codex 0.167.x package for ${platformName}`);
  expect(dialog().textContent).toContain("0.171.0 for read-only runs with a private sign-in");
  expect(dialog().textContent).not.toContain("Connect…");
  const guide = byText("a", "Codex installation guide", dialog());
  expect(guide?.getAttribute("href")).toEndWith("/docs/agsdl-codex-native.md");
  expect(dialog().querySelector("details")?.textContent).toContain("CODEX_VERSION_UNQUALIFIED");
  expect(primary().disabled).toBe(true);
});

it("sends a Codex login requirement to the private sign-in guide", async () => {
  install(() => preview({ blockers: [{ code: "codexUnavailable", subject: "CODEX_LOGIN_REQUIRED" }] }));
  await show();
  expect(dialog().textContent).toContain("Sign in to Codex through Macro’s private profile");
  const guide = byText("a", "Private sign-in guide", dialog());
  expect(guide?.getAttribute("href")).toEndWith("#private-login");
});

const remoteEndpoint = "https://mcp.example.com/issues";
const remotePermissions: LaunchPreview["permissions"] = {
  ...preview().permissions,
  mcpServers: {
    issues: { transport: { type: "remote", url: remoteEndpoint }, usage: "reachable", requiredSecrets: ["ISSUES_TOKEN"], packagedFiles: [] },
  },
  externalReferences: [{ kind: "mcpEndpoint", uri: remoteEndpoint, location: { file: "mcp/issues.json", pointer: "/url" }, usage: "reachable" }],
};

it("shows the remote MCP endpoint and declared credentials when the runtime cannot use the server", async () => {
  install(() => preview({
    blockers: [{ code: "mcpRemoteUnsupported", subject: "issues" }],
    permissions: remotePermissions,
  }));
  await show();
  expect(dialog().textContent).toContain("This version of Macro cannot use the remote tool server “issues”");
  expect(dialog().textContent).toContain(remoteEndpoint);
  expect(dialog().textContent).toContain("ISSUES_TOKEN");
  expect(dialog().querySelector('input[type="password"]')).toBeNull();
  expect(primary().disabled).toBe(true);
});

it("shows the endpoint, credential delivery and tool decisions before consent", async () => {
  install(() => preview({
    consentToken: "review",
    permissions: remotePermissions,
    remoteMcp: { issues: { url: remoteEndpoint, addressScope: "public", delivery: { ISSUES_TOKEN: "Authorization: Bearer" } } },
    agentMcp: { reviewer: { issues: {
      equipped: true, default: "deny", tools: { read: "allow", lookup: "ask", remove: "deny" },
      agentDefault: "deny", agentPatterns: {}, hostDefault: "allow", hostPatterns: {},
    } } },
  }));
  await show();
  expect(primary().textContent).toBe("Continue");
  await click(primary());
  expect(started()).toEqual([]);
  expect(dialog().querySelector("header strong")?.textContent).toBe("What this blueprint can do");
  expect(dialog().textContent).toContain("Code review · Version 2 · This machine");
  expect(dialog().textContent).toContain("You have not approved what this version can do yet");
  expect(dialog().textContent).toContain(remoteEndpoint);
  expect(dialog().textContent).toContain("ISSUES_TOKEN is sent as a Bearer token.");
  expect(dialog().textContent).toContain("Allowed addresses · Public internet");
  expect(dialog().textContent).toContain("reviewer");
  expect(dialog().textContent).toContain("read · Allowed");
  expect(dialog().textContent).toContain("lookup · Approval required");
  expect(dialog().textContent).toContain("remove · Denied");
  expect(primary().textContent).toBe("Allow and launch");
  await click(byText("button", "Back", dialog()));
  expect(dialog().querySelector("header strong")?.textContent).toBe("Launch “Code review”");
  await click(primary());
  await click(primary());
  expect(started()[0].consentToken).toBe("review");
});

it("shows unused MCP diagnostics before consent without blocking or listing unused servers in consent", async () => {
  install(() => preview({
    consentToken: "review",
    mcpNotes: [{ server: "issues", unsupportedEndpoint: true }, { server: "spare", unsupportedEndpoint: false }],
    mcpDirectTools: { alerts: ["lookup"] },
    permissions: {
      ...remotePermissions,
      mcpServers: {
        ...remotePermissions.mcpServers,
        alerts: { transport: { type: "remote", url: "https://example.invalid/alerts" }, usage: "declaredOnly", requiredSecrets: [], packagedFiles: [] },
      },
      directCalls: [{ target: { type: "mcp", server: "alerts", tool: "lookup" }, location: { file: "flow.json", pointer: "/steps/check" }, usage: "declaredOnly" }],
    },
  }));
  await show();
  expect(dialog().textContent).toContain("“issues” has an unsupported endpoint and will not be connected.");
  expect(dialog().textContent).toContain("No agent uses the tools of “spare”, so it will not be connected.");
  expect(primary().disabled).toBe(false);
  await click(primary());
  expect(dialog().textContent).toContain("alerts");
  expect(dialog().textContent).toContain("lookup");
  expect(dialog().textContent).not.toContain("issues");
  expect(dialog().textContent).not.toContain("spare");
  await click(primary());
  expect(started()).toHaveLength(1);
});

it("requires explicit delivery choices and sends the selected header to launch", async () => {
  const suggestions = { ISSUES_TOKEN: { type: "bearer" }, CLIENT_TOKEN: { type: "header", name: "X-Client-Token" } } as const;
  install(args => {
    const configuration = (args.configuration as LaunchConfiguration | null) ?? { workingFolder: null };
    const delivery = configuration.remoteMcp?.issues[remoteEndpoint]?.delivery;
    const complete = !!delivery?.ISSUES_TOKEN && !!delivery.CLIENT_TOKEN;
    return preview({
      configuration,
      permissions: remotePermissions,
      consentToken: complete ? "explicit-delivery" : null,
      blockers: complete ? [] : [{ code: "mcpSecretDeliveryRequired", subject: "issues" }],
      remoteMcpSetup: { issues: { url: remoteEndpoint, addressScope: "public", suggestions } },
      remoteMcp: complete ? { issues: { url: remoteEndpoint, addressScope: "public", delivery: { ISSUES_TOKEN: "Authorization: Bearer", CLIENT_TOKEN: "x-team-key" } } } : {},
    });
  });
  await show();
  expect(primary().disabled).toBeTrue();
  await act(async () => dialog().querySelectorAll("fieldset form")[0].dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await flush();
  expect(primary().disabled).toBeTrue();
  await fillField(dialog().querySelector('input[aria-label="HTTP header for CLIENT_TOKEN"]')!, "X-Team-Key");
  await act(async () => dialog().querySelectorAll("fieldset form")[1].dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await flush();
  expect(primary().disabled).toBeFalse();
  await click(primary());
  expect(dialog().textContent).toContain("CLIENT_TOKEN is sent in the “x-team-key” header.");
  await click(primary());
  expect(started()[0].configuration.remoteMcp?.issues[remoteEndpoint].delivery).toEqual({
    ISSUES_TOKEN: { type: "bearer" }, CLIENT_TOKEN: { type: "header", name: "X-Team-Key" },
  });
});

it("explains the connection form in plain words, and does not repeat the address in the blocker beside it", async () => {
  install(() => preview({
    permissions: remotePermissions,
    blockers: [{ code: "mcpPrivateNetworkRequired", subject: "issues" }],
    remoteMcpSetup: { issues: { url: remoteEndpoint, addressScope: "public", suggestions: { ISSUES_TOKEN: { type: "bearer" } } } },
  }));
  await show();
  const form = dialog().querySelector("fieldset")!;
  expect(form.textContent).toContain("Connection to issues");
  expect(form.textContent).toContain("Allowed addresses");
  expect(form.textContent).toContain("Macro only connects to addresses of this kind: the internet, your local network, or this computer.");
  expect([...form.querySelectorAll("select")[0].options].map(option => option.textContent)).toEqual(["Public internet", "Local network", "This computer"]);
  expect(form.textContent).toContain("How to send ISSUES_TOKEN");
  // The sentence names the control to change; the address and the secret names are in the form, once.
  expect(dialog().textContent).toContain("is on a local network. Set “Allowed addresses” above to “Local network”");
  expect(dialog().textContent!.split(remoteEndpoint)).toHaveLength(2);
  expect(dialog().textContent).not.toContain("Declared credentials");
  // A named header asks for its name, with a hint of what to type.
  const delivery = form.querySelectorAll("select")[1];
  await act(async () => { delivery.value = "header"; delivery.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(form.querySelector<HTMLInputElement>('input[aria-label="HTTP header for ISSUES_TOKEN"]')?.placeholder).toBe("Header name");
});

it("shows each tool rule of an agent with its effect, and what applies to every other tool", async () => {
  install(() => preview({
    consentToken: "review", permissions: remotePermissions,
    remoteMcp: { issues: { url: remoteEndpoint, addressScope: "public", delivery: { ISSUES_TOKEN: "Authorization: Bearer" } } },
    agentMcp: { reviewer: { issues: {
      equipped: true, default: "deny", tools: { read: "allow", lookup: "ask", remove: "deny" },
      agentDefault: "deny", agentPatterns: {}, hostDefault: "allow", hostPatterns: {},
    } } },
  }));
  await show();
  await click(primary());
  const rows = [...dialog().querySelectorAll("li")].map(item => item.textContent);
  expect(rows).toContain("read · Allowed");
  expect(rows).toContain("lookup · Approval required");
  expect(rows).toContain("remove · Denied");
  expect(rows).toContain("Every other tool · Denied");
  // The effect is an icon as well as a word, never colour alone.
  expect(dialog().querySelectorAll("li svg").length).toBeGreaterThanOrEqual(4);
  expect(dialog().textContent).toContain("ISSUES_TOKEN is sent as a Bearer token.");
});

it("asks for consent to the selected network scope even for a server with no credentials", async () => {
  install(args => {
    const configuration = (args.configuration as LaunchConfiguration | null) ?? { workingFolder: null };
    const addressScope = configuration.remoteMcp?.issues[remoteEndpoint]?.addressScope ?? "public";
    return preview({
      configuration,
      remoteMcpSetup: { issues: { url: remoteEndpoint, addressScope, suggestions: {} } },
      remoteMcp: { issues: { url: remoteEndpoint, addressScope, delivery: {} } },
      consentToken: addressScope === "privateNetwork" ? "private-addresses" : null,
    });
  });
  await show();
  const scope = dialog().querySelector("fieldset select") as HTMLSelectElement;
  expect(scope.value).toBe("public");
  await act(async () => {
    scope.value = "privateNetwork";
    scope.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
  await click(primary());
  expect(dialog().textContent).toContain("Allowed addresses · Local network");
  expect(started()).toEqual([]);
  await click(primary());
  expect(started()[0].consentToken).toBe("private-addresses");
  expect(started()[0].configuration.remoteMcp?.issues[remoteEndpoint].addressScope).toBe("privateNetwork");
});

it("keeps the credential entry and consent separate for a new endpoint", async () => {
  let stored = false;
  install(args => {
    const version = args.version as typeof archive;
    const url = version.number === 2 ? remoteEndpoint + "?tenant=new" : remoteEndpoint;
    return preview({
      version, permissions: remotePermissions,
      consentToken: version.number === 2 ? "new-endpoint-consent" : null,
      remoteMcp: { issues: { url, addressScope: "public", delivery: { ISSUES_TOKEN: "Authorization: Bearer" } } },
      secrets: [{ server: "issues", name: "ISSUES_TOKEN", stored }],
    });
  }, (command, args) => {
    expect(command).toBe("architect_launch_set_secret");
    expect(args).toEqual({ version: archive, server: "issues", name: "ISSUES_TOKEN", value: "synthetic-secret", configuration: { workingFolder: null } });
    stored = true;
  });
  await show();
  const input = dialog().querySelector('input[type="password"]')!;
  expect(dialog().textContent).toContain(remoteEndpoint);
  expect(dialog().textContent).toContain("Authorization: Bearer");
  expect(primary().disabled).toBe(true);
  await fillField(input, "synthetic-secret");
  await click(byText("button", "Save secret", dialog()));
  await flush();
  expect(dialog().querySelector('input[type="password"]')).toBeNull();
  expect(started()).toEqual([]);
  await click(primary());
  expect(dialog().textContent).toContain("?tenant=new");
  expect(dialog().textContent).not.toContain("synthetic-secret");
  await click(primary());
  expect(started()[0].consentToken).toBe("new-endpoint-consent");
  expect(JSON.stringify(started())).not.toContain("synthetic-secret");
});

/** The official AgSDL review project: a read-only reviewer lists the `issues` server and is never given its tools. */
const reviewerAgent = (patch: Partial<LaunchPreview["permissions"]["agents"][string]> = {}): LaunchPreview["permissions"]["agents"][string] => ({
  usage: "reachable", harness: "codex", harnessVersion: null, model: null, mcpServers: ["issues"], completionCheck: null,
  permissions: { preset: "read-only", directories: {}, outside: null, reviewer: null, rules: [] }, ...patch,
});
const unequipped = { reviewer: { issues: {
  equipped: false, default: "deny", tools: {},
  agentDefault: "deny", agentPatterns: {}, hostDefault: "allow", hostPatterns: {},
} } } as const;

it("omits the endpoint and credentials when the reviewer has no MCP tools, and says why in plain words", async () => {
  install(() => preview({
    consentToken: "review", permissions: { ...remotePermissions, agents: { reviewer: reviewerAgent() } },
    mcpNotes: [{ server: "issues", unsupportedEndpoint: false }],
    agentMcp: unequipped,
  }));
  await show();
  expect(dialog().querySelector('input[type="password"]')).toBeNull();
  expect(dialog().textContent).toContain("No agent is allowed to use the tools of “issues” in this run, so it will not be connected.");
  // The reason per agent is one click away, not on the surface.
  const why = byText("summary", "Why?", dialog())!;
  expect(why.parentElement!.hasAttribute("open")).toBe(false);
  await click(why);
  expect(dialog().textContent).toContain("reviewer: it can only read, so it is given no tools.");
  expect(dialog().textContent).toContain("allow them in the agent’s permissions in Architect");
  await click(primary());
  expect(dialog().textContent).not.toContain("issues");
  expect(dialog().textContent).not.toContain("ISSUES_TOKEN");
  expect(dialog().textContent).not.toContain(remoteEndpoint);
});

it.each([
  ["a Claude Code agent", reviewerAgent({ harness: "claude-code" }), "reviewer: its engine (Claude Code) does not offer tools here."],
  ["an agent that may write", reviewerAgent({ permissions: { preset: "workspace", directories: {}, outside: null, reviewer: null, rules: [{ action: "mcp", match: "issues", effect: "deny" }] } }), "reviewer: its permissions do not allow tools."],
  ["an agent the flow never reaches", reviewerAgent({ usage: "declaredOnly" }), "reviewer: the flow never hands work to it."],
])("tells why the tools of an unused server are off for %s", async (_name, agent, line) => {
  install(() => preview({
    permissions: { ...remotePermissions, agents: { reviewer: agent } },
    mcpNotes: [{ server: "issues", unsupportedEndpoint: false }], agentMcp: unequipped,
  }));
  await show();
  await click(byText("summary", "Why?", dialog()));
  expect(dialog().textContent).toContain(line);
});

it("tells the policy of this computer apart from what the author wrote", async () => {
  install(() => preview({
    permissions: { ...remotePermissions, agents: { reviewer: reviewerAgent({ permissions: { preset: "workspace", directories: {}, outside: null, reviewer: null, rules: [] } }) } },
    mcpNotes: [{ server: "issues", unsupportedEndpoint: false }],
    agentMcp: { reviewer: { issues: { ...unequipped.reviewer.issues, agentDefault: "ask", hostDefault: "deny" } } },
  }));
  await show();
  await click(byText("summary", "Why?", dialog()));
  expect(dialog().textContent).toContain("reviewer: the launch policy of this computer does not allow tools.");
});

it("says a declared server no agent lists is simply not used", async () => {
  install(() => preview({ permissions: { ...remotePermissions, agents: {} }, mcpNotes: [{ server: "issues", unsupportedEndpoint: false }] }));
  await show();
  expect(dialog().textContent).toContain("No agent uses the tools of “issues”, so it will not be connected.");
  expect(!!byText("summary", "Why?", dialog())).toBe(false);
});

const only = (patch: Partial<LaunchPreview["permissions"]["agents"][string]>) => ({ ...preview().permissions, agents: { writer: reviewerAgent({ mcpServers: [], model: { name: "gpt-5.2", effort: null }, ...patch }) } });

it("lists Codex once in consent when only one of its agents names a model", async () => {
  const permissions: LaunchPreview["permissions"] = only({});
  permissions.agents.reviewer = reviewerAgent({ mcpServers: [] });
  install(() => preview({ consentToken: "review", permissions }));
  await show();
  await click(primary());
  const engines = dialog().querySelector('section[aria-label="Engines and models"]');
  expect(engines?.querySelector("p")?.textContent).toBe("Codex (model gpt-5.2)");
});

it.each([
  ["declared but absent from the flow", "declaredOnly"],
  ["declared in a system that has no flow", "unknown"],
] as const)("warns before launching, and again in consent, when the only agent is %s", async (_name, usage) => {
  install(() => preview({ consentToken: "review", permissions: only({ usage }) }));
  await show();
  const warning = dialog().querySelector('section[aria-label="No agent will run"]')!;
  expect(warning.textContent).toContain("never hands work to them: launching it would not run any agent");
  expect(primary().disabled).toBe(false);
  await click(primary());
  // Consent keeps the warning, and lists no engine or model for an agent that will not run.
  expect(dialog().querySelector('section[aria-label="No agent will run"]')).not.toBeNull();
  expect(dialog().textContent).not.toContain("Codex");
  expect(dialog().textContent).not.toContain("gpt-5.2");
});

it("names the agents a flow does not reach when others do take part, and stays silent when all are reached", async () => {
  const permissions = { ...preview().permissions, agents: { writer: reviewerAgent({ mcpServers: [] }), spare: reviewerAgent({ mcpServers: [], usage: "declaredOnly" }) } };
  install(() => preview({ permissions }));
  await show();
  expect(dialog().querySelector('section[aria-label="1 agent will not run"]')?.textContent).toContain("never hands work to: spare");
  view.unmount();
  install(() => preview({ permissions: { ...permissions, agents: { writer: permissions.agents.writer } } }));
  await show();
  expect(dialog().textContent).not.toContain("will not run");
});

it("keeps Architect visible until launch and does not inherit an unrelated Operate project", async () => {
  const { standaloneProjects, selectedProjectId } = useAppStore.getState();
  const unrelated = { id: "other", name: "Other project" } as typeof standaloneProjects[number];
  try {
    useAppStore.setState({ mode: "Architect", selectedProjectId: unrelated.id, standaloneProjects: [unrelated] });
    useArchitectLaunchStore.getState().open(archive);
    expect(useAppStore.getState().mode).toBe("Architect");
    install(() => preview({ automaticWorkingFolder: "/home/me/Documents/Macro" }), command => {
      if (command === "state_set_value") return { schemaVersion: 1, values: {} };
      throw new Error(command);
    });
    await show();
    expect(dialog().querySelector<HTMLSelectElement>("select")?.value).toBe("");
    expect(dialog().textContent).toContain("Project in Operate");
    expect(dialog().textContent).toContain("The blueprint stays in “Project”.");
    expect(primary().textContent).toBe("Launch in Operate");
    const summary = dialog().querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(summary.textContent).not.toContain("Macro");
    await click(summary);
    expect(dialog().textContent).toContain("/home/me/Documents/Macro");
    await click(primary());
    await flush();
    expect(started()[0].configuration.projectId).toBeUndefined();
    expect(useAppStore.getState().mode).toBe("Implement");
    expect(workflowRunTargetSnapshot030()?.scope.systemStartId).toBe("run-1");
    expect(actionRequired).not.toHaveBeenCalled();
  } finally {
    useAppStore.setState({ standaloneProjects, selectedProjectId });
  }
});

it("keeps the editor and draft in place when preparation is cancelled", async () => {
  useAppStore.setState({ mode: "Architect" });
  useArchitectLaunchStore.getState().open(archive);
  install(() => preview());
  await show();
  await click(byText("button", "Cancel", dialog()));
  expect(useAppStore.getState().mode).toBe("Architect");
  expect(useArchitectLaunchStore.getState().window).toBeNull();
  expect(started()).toHaveLength(0);
});

it("opens a manual launch in Operate when the conversation remains unchanged", async () => {
  install(() => preview());
  useAppStore.setState({ mode: "Implement" });
  await show();
  await click(primary());
  await flush();
  expect(workflowRunTargetSnapshot030()?.scope.systemStartId).toBe("run-1");
  expect(actionRequired).not.toHaveBeenCalled();
});

it("offers an action instead of changing a conversation selected during launch", async () => {
  let resolve: (value: typeof receipt) => void = () => {};
  install(() => preview(), command => { if (command === "state_set_value") return { schemaVersion: 1, values: {} }; throw new Error(command); });
  startHandler = () => new Promise<typeof receipt>(done => { resolve = done; });
  useAppStore.setState({ mode: "Implement" });
  await show();
  await click(primary());
  const other = { scope: { ...receipt.identity, systemStartId: "other", source: receipt.source } };
  await act(async () => { openWorkflowRun030(other); resolve(receipt); });
  await flush();
  expect(workflowRunTargetSnapshot030()).toBe(other);
  expect(actionRequired).toHaveBeenCalledTimes(1);
  await act(async () => { actionRequired.mock.calls[0][1].actions?.[0].onClick?.(); });
  expect(workflowRunTargetSnapshot030()?.scope.systemStartId).toBe("run-1");
});

it("preserves a switch to tasks during a manual launch", async () => {
  let resolve: (value: typeof receipt) => void = () => {};
  install(() => preview(), command => { if (command === "state_set_value") return { schemaVersion: 1, values: {} }; throw new Error(command); });
  startHandler = () => new Promise<typeof receipt>(done => { resolve = done; });
  useAppStore.setState({ mode: "Implement" });
  await show();
  await click(primary());
  await act(async () => { openClassicTasks(); resolve(receipt); });
  await flush();
  expect(operateSelectionSnapshot().kind).toBe("tasks");
  expect(actionRequired).toHaveBeenCalledTimes(1);
  await act(async () => { actionRequired.mock.calls[0][1].actions?.[0].onClick?.(); });
  expect(workflowRunTargetSnapshot030()?.scope.systemStartId).toBe("run-1");
});

it("preserves a different classic task selected during launch", async () => {
  let resolve: (value: typeof receipt) => void = () => {};
  install(() => preview());
  startHandler = () => new Promise<typeof receipt>(done => { resolve = done; });
  const previousTaskId = useAppStore.getState().selectedTaskId;
  useAppStore.setState({ mode: "Implement", selectedTaskId: "first-task" });
  openClassicTasks();
  try {
    await show();
    await click(primary());
    await act(async () => { useAppStore.setState({ selectedTaskId: "second-task" }); resolve(receipt); });
    await flush();
    expect(operateSelectionSnapshot().kind).toBe("tasks");
    expect(useAppStore.getState().selectedTaskId).toBe("second-task");
    expect(actionRequired).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => { useAppStore.setState({ selectedTaskId: previousTaskId }); });
  }
});

it("announces the launch with an action, and opens nothing by itself", async () => {
  install(() => preview({ startMessageRequired: true }), command => {
    if (command === "state_set_value") return { schemaVersion: 1, values: {} };
    throw new Error(command);
  });
  await show();
  await fillField(dialog().querySelector("textarea")!, "Private details");
  await click(primary());
  await flush();
  expect(useArchitectLaunchStore.getState().window).toBeNull();
  expect(actionRequired).toHaveBeenCalledTimes(1);
  const [title, options] = actionRequired.mock.calls[0];
  expect(title).toBe("Run launched");
  expect(options.description).toMatch(/^Code review · .+ · Version 2$/);
  expect(JSON.stringify(options)).not.toContain("Private details");
  expect(options.actions?.map(action => action.label)).toEqual(["View run"]);
  expect(workflowRunTargetSnapshot030()).toBeNull();
  const previousMode = useAppStore.getState().mode;
  try {
    useAppStore.setState({ mode: "Chat" });
    await act(async () => { void options.actions?.[0].onClick?.(); });
    expect(useAppStore.getState().mode).toBe("Implement");
    expect(workflowRunTargetSnapshot030()?.scope.systemStartId).toBe("run-1");
  } finally {
    useAppStore.setState({ mode: previousMode });
  }
});

it("shows a launch failure in the window, keeps the input and lets the person try again", async () => {
  let fail = true;
  install(() => preview({ startMessageRequired: true }));
  startHandler = () => { if (fail) { fail = false; throw { code: "ENGINE_DOWN" }; } return receipt; };
  await show();
  await fillField(dialog().querySelector("textarea")!, "Review main");
  await click(primary());
  await flush();
  expect(dialog().querySelector("[role=alert]")?.textContent).toContain("Macro could not complete the operation.");
  expect(dialog().querySelector("details")?.textContent).toContain("ENGINE_DOWN");
  expect(dialog().querySelector("textarea")?.value).toBe("Review main");
  expect(primary().disabled).toBe(false);
  expect(actionRequired).not.toHaveBeenCalled();
  await click(primary());
  await flush();
  expect(actionRequired).toHaveBeenCalledTimes(1);
});

it("shows a loading state while systems are listed, then an empty state with a way to Architect", async () => {
  let release: (value: unknown) => void = () => {};
  installNative(async command => {
    if (command === "architect_list_projects") return new Promise(resolve => { release = resolve; });
    if (command === "architect_list_blueprints") return [{ id: "bp", name: "Draft only" }];
    if (command === "architect_list_versions") return [];
    throw new Error(command);
  });
  await show(null);
  expect(dialog().querySelector("[role=status]")?.textContent).toContain("Checking…");
  expect(primary().disabled).toBe(true);
  await act(async () => release([{ id: "p", name: "Project" }]));
  await flush();
  expect(dialog().textContent).toContain("No blueprint is ready to launch. Save a version in Architect first.");
  const mode = spyOn(useAppStore.getState(), "setMode").mockReturnValue(undefined);
  await click(byText("button", "Open Architect", dialog()));
  expect(mode).toHaveBeenCalledWith("Architect");
  mode.mockRestore();
});

it("offers a retry when the systems cannot be listed", async () => {
  let fail = true;
  installNative(async command => {
    if (command === "architect_list_projects") { if (fail) throw new Error("down"); return []; }
    throw new Error(command);
  });
  await show(null);
  expect(dialog().querySelector("[role=alert]")?.textContent).toContain("Macro could not list your blueprints.");
  fail = false;
  await click(byText("button", "Retry", dialog()));
  await flush();
  expect(!!dialog().querySelector("[role=alert]")).toBe(false);
});

it("shows a recoverable error when the check itself fails", async () => {
  let fail = true;
  install(() => { if (fail) throw { code: "SOMETHING" }; return preview(); });
  await show();
  expect(dialog().querySelector("[role=alert]")?.textContent).toContain("Macro could not complete the operation.");
  expect(primary().disabled).toBe(true);
  expect(dialog().querySelector("footer")?.textContent).toContain("Check again to continue.");
  expect(!!dialog().querySelector('[data-spinner-icon="true"]')).toBe(false);
  fail = false;
  await click(byText("button", "Check again", dialog()));
  await flush();
  expect(!!dialog().querySelector("[role=alert]")).toBe(false);
  expect(primary().disabled).toBe(false);
});

it("keeps required inputs and optional settings through renewed consent", async () => {
  let consentToken = "review";
  install(() => preview({ startMessageRequired: true, consentToken }));
  await show(null);
  const field = dialog().querySelector<HTMLInputElement>('input[aria-label="Blueprint"]')!;
  expect(field.value).toBe("");
  expect(field.placeholder).toBe("Choose a blueprint");
  expect(calls.some(call => call.command === "architect_launch_prepare")).toBe(false);
  expect(primary().disabled).toBe(true);
  expect(dialog().querySelector("footer")?.textContent).toContain("Choose a blueprint to start.");
  await act(async () => { field.focus(); });
  await fillField(field, "zzz");
  expect(document.body.textContent).toContain("No blueprint matches your search.");
  await fillField(field, "review");
  expect(document.body.querySelector("[data-macro-dialog-portal]")?.textContent).not.toContain("No Group");
  await click(byText("button", "Code review", document.body.querySelector("[data-macro-dialog-portal]")!)!);
  await flush();
  expect(calls.filter(call => call.command === "architect_launch_prepare")).toHaveLength(1);
  expect(started()).toHaveLength(0);
  expect(primary().disabled).toBe(true);
  expect(dialog().querySelector('[aria-current="step"]')).toBeNull();
  await fillField(dialog().querySelector("textarea")!, "Review main");
  await click(dialog().querySelector('section[aria-label="Launch summary"] button'));
  await fillField(dialog().querySelector<HTMLElement>('section[aria-label="Launch summary"]')!.querySelector("input")!, "Friday review");
  await click(primary());
  expect(dialog().querySelector("header strong")?.textContent).toBe("What this blueprint can do");
  expect(started()).toHaveLength(0);
  startHandler = () => { consentToken = "updated-review"; throw { code: "CONSENT_REQUIRED" }; };
  await click(primary());
  await flush();
  expect(started()).toEqual([expect.objectContaining({ name: "Friday review", startMessage: "Review main", consentToken: "review" })]);
  expect(dialog().querySelector("textarea")?.value).toBe("Review main");
  await click(primary());
  startHandler = () => receipt;
  await click(primary());
  expect(started()[1]).toMatchObject({ name: "Friday review", startMessage: "Review main", consentToken: "updated-review" });
});

it("clears messages and structured fields when changing systems", async () => {
  installNative(async (command, args) => {
    calls.push({ command, args });
    if (command === "architect_list_projects") return [{ id: "p", name: "Project" }];
    if (command === "architect_list_blueprints") return [
      { id: "first", name: "First" }, { id: "second", name: "Second" }, { id: "third", name: "Third" },
    ];
    if (command === "architect_list_versions") return [{ blueprintId: args.blueprintId, number: 1, storageState: "archive", note: null }];
    if (command === "architect_launch_prepare") {
      const version = args.version as typeof archive;
      return preview({ version, startMessageRequired: version.blueprintId !== "second", ...(version.blueprintId === "second" ? {
        launchFields: { version: "macro-launch-fields/1", fields: [{ key: "ticket", label: "Ticket", type: "text", required: true }] },
      } : {}) });
    }
    throw new Error(command);
  });
  await show(null);
  const choose = async (label: string) => {
    const input = dialog().querySelector<HTMLInputElement>('input[aria-label="Blueprint"]')!;
    await act(async () => { input.blur(); input.focus(); });
    await fillField(input, label);
    await click(byText("button", label, document.querySelector("[data-macro-dialog-portal]")!)!);
    await flush();
  };
  await choose("First");
  await fillField(dialog().querySelector("textarea")!, "Private message");
  await choose("Second");
  await fillField(dialog().querySelector("textarea")!, "Private ticket");
  await choose("Third");
  expect(dialog().querySelector("textarea")?.value).toBe("");
  await choose("Second");
  expect(dialog().querySelector("textarea")?.value).toBe("");
  expect(primary().disabled).toBe(true);
});

it("rechecks a restored version after it disappears at launch, without discarding entered details", async () => {
  let release: ((value: LaunchPreview) => void) | undefined;
  let retrying = false;
  install(() => retrying
    ? new Promise(resolve => { release = resolve; })
    : preview({ startMessageRequired: true }), undefined, () => [versions[1]]);
  startHandler = () => { throw { code: "ARCHIVE_UNAVAILABLE" }; };

  await show(null);
  const chooser = dialog().querySelector<HTMLInputElement>('input[aria-label="Blueprint"]')!;
  await act(async () => { chooser.focus(); });
  await click(byText("button", "Code review", document.querySelector("[data-macro-dialog-portal]")!)!);
  await flush();
  await fillField(dialog().querySelector("textarea")!, "Review main");
  await click(primary());
  await flush();

  expect(dialog().querySelector('[aria-current="step"]')).toBeNull();
  expect(primary().disabled).toBe(true);
  expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("Version 2 is no longer available.");
  retrying = true;
  const retry = byText("button", "Retry", dialog());
  expect(retry).not.toBeNull();
  await click(retry);
  await flush();
  expect(primary().disabled).toBe(true);
  expect(dialog().querySelector("textarea")).toBeNull();

  expect(release).toBeDefined();
  await act(async () => { release?.(preview({ startMessageRequired: true })); });
  await flush();
  expect(dialog().querySelector("textarea")?.value).toBe("Review main");
  startHandler = () => receipt;
  await click(primary());
  expect(started()).toHaveLength(2);
  expect(started()[1]).toMatchObject({ version: archive, startMessage: "Review main" });
});

it("keeps the version it was opened for: no picker, the check starts at once", async () => {
  install(() => preview());
  await show();
  expect(!!dialog().querySelector('input[aria-label="Blueprint"]')).toBe(false);
  expect(calls.filter(call => call.command === "architect_launch_prepare")).toHaveLength(1);
  expect(primary().disabled).toBe(false);
});

it("requires a stored MCP secret for a schedule even when a manual run can ask later", async () => {
  let stored = false;
  install(() => preview({
    secrets: [{ server: "reports", name: "TOKEN", stored, requestAtRun: !stored }],
    remoteMcp: { reports: { url: "https://example.invalid/mcp", delivery: { TOKEN: "bearer" }, addressScope: "public" } },
  }), command => {
    if (command === "architect_launch_set_secret") { stored = true; return; }
    if (command === "architect_schedule_save") return "schedule-1";
    throw new Error(command);
  });
  await show();
  expect(primary().disabled).toBe(false);
  expect(dialog().querySelector('input[type="password"]')).toBeNull();
  view.unmount();

  view = createHost();
  await view.render(<ArchitectLaunchDialog initialVersion={archive} schedule={{ onSaved: () => {} }} />);
  await flush();
  await fillField(dialog().querySelector('[data-testid="schedule-first-at"]')!, "2098-01-02T09:30");
  expect(primary().disabled).toBe(true);
  await fillField(dialog().querySelector('input[type="password"]')!, "fixture");
  await click(byText("button", "Save secret", dialog()));
  await flush();
  expect(primary().disabled).toBe(false);
  await click(primary());
  const saved = calls.filter(call => call.command === "architect_schedule_save");
  expect(saved).toHaveLength(1);
  expect(JSON.stringify(saved[0].args)).not.toContain("fixture");
});

it("rechecks the model when the provider catalogue changes during schedule consent", async () => {
  let available = true;
  install(() => preview({
    consentToken: "review", argenticModels: ["local/other"],
    blockers: available ? [] : [{ code: "modelUnavailable", subject: "worker" }],
  }), command => {
    if (command !== "architect_schedule_save") throw new Error(command);
    available = false;
    throw { code: "modelUnavailable", pointer: "worker" };
  });
  view = createHost();
  await view.render(<ArchitectLaunchDialog initialVersion={archive} schedule={{ onSaved: () => {} }} />);
  await flush();
  await fillField(dialog().querySelector('[data-testid="schedule-first-at"]')!, "2098-01-02T09:30");
  await click(primary());
  await click(primary());
  await flush();
  expect(available).toBe(false);
  expect(primary().disabled).toBe(true);
  expect(dialog().querySelector('input[type="file"]')).not.toBeNull();
  expect(dialog().querySelector('[data-testid="schedule-first-at"]')).not.toBeNull();
});

it("uses the launch checks and consent to save a schedule without starting a run", async () => {
  const onSaved = spyOn({ saved: () => {} }, "saved");
  install(() => preview({ startMessageRequired: true, consentToken: "reviewed-permissions" }),
    command => { if (command === "architect_schedule_save") return "schedule-1"; throw new Error(command); });
  view = createHost();
  await view.render(<ArchitectLaunchDialog initialVersion={archive} schedule={{ onSaved }} />);
  await flush();

  expect(primary().disabled).toBe(true);
  await fillField(dialog().querySelector('[data-testid="schedule-first-at"]')!, "02/01/2098 09:30");
  expect(primary().disabled).toBe(true);
  await fillField(dialog().querySelector("textarea")!, "Summarize scheduled work");
  expect(primary().disabled).toBe(false);
  await click(primary());
  expect(calls.some(call => call.command === "architect_schedule_save")).toBe(false);
  await click(primary());
  await flush();
  const saved = calls.find(call => call.command === "architect_schedule_save")?.args.request;
  expect(saved).toEqual({
    id: null,
    launch: { version: archive, configuration: { workingFolder: null }, startMessage: "Summarize scheduled work",
      name: null, consentToken: "reviewed-permissions", folderReuseToken: null, modelOverrides: {} },
    timing: { firstAtMs: new Date("2098-01-02T09:30").getTime(), repeat: { kind: "once" } },
    policy: { catchUp: true, allowOverlap: false, alwaysLatest: false },
  });
  expect(started()).toEqual([]);
  expect(onSaved).toHaveBeenCalledTimes(1);
});

it("recovers typed inputs when editing a saved schedule", async () => {
  const onSaved = spyOn({ saved: () => {} }, "saved");
  const launchFields = {
    version: "macro-launch-fields/1" as const,
    fields: [
      { key: "ticket", label: "Ticket", type: "number" as const, required: true },
      { key: "send", label: "Send", type: "boolean" as const, required: true },
    ],
  };
  const policy = { catchUp: true, allowOverlap: false, alwaysLatest: false };
  install(() => preview({ launchFields }),
    command => { if (command === "architect_schedule_save") return "schedule-1"; throw new Error(command); });
  view = createHost();
  await view.render(<ArchitectLaunchDialog initialVersion={archive} schedule={{ onSaved, existing: {
    id: "schedule-1", version: archive, systemLabel: "QA", latestNumber: archive.number,
    nextAtMs: new Date("2098-01-02T09:30").getTime(), suspended: false, starting: false,
    issueCode: null, issueAtMs: null, configuration: { workingFolder: null }, startMessage: null,
    modelOverrides: {}, policy, launchValues: { ticket: 12.25, send: false },
  } }} />);
  await flush();
  expect(primary().disabled).toBe(false);
  await click(primary());
  await flush();
  expect(calls.find(call => call.command === "architect_schedule_save")?.args.request).toMatchObject({
    id: "schedule-1",
    launch: { version: archive, launchValues: { ticket: 12.25, send: false } },
    timing: null,
  });
  expect(onSaved).toHaveBeenCalledTimes(1);
});

it("switches to the latest version's fields before saving a following schedule", async () => {
  const onSaved = () => {};
  const older = { ...archive, number: 1 };
  install(args => {
    const version = args.version as typeof archive;
    const isLatest = version.number === archive.number;
    return preview({ version, launchFields: {
      version: "macro-launch-fields/1",
      fields: [{ key: "ticket", label: isLatest ? "Ticket name" : "Ticket number",
        type: isLatest ? "text" : "number", required: true }],
    } });
  }, command => { if (command === "architect_schedule_save") return "schedule-1"; throw new Error(command); });
  view = createHost();
  await view.render(<ArchitectLaunchDialog initialVersion={older} schedule={{ onSaved }} />);
  await flush();
  await fillField(dialog().querySelector('[data-testid="schedule-first-at"]')!, "2098-01-02T09:30");
  await fillField(dialog().querySelector('input[id$="-ticket"]')!, "42");
  expect(primary().disabled).toBe(false);
  const follow = byText("label", "Always use the latest version", dialog())!;
  await click(follow.querySelector("input"));
  await flush();
  expect(dialog().textContent).toContain("Ticket name");
  expect(primary().disabled).toBe(true);
  await fillField(dialog().querySelector("textarea")!, "Intake");
  await click(primary());
  expect(calls.find(call => call.command === "architect_schedule_save")?.args.request).toMatchObject({
    launch: { version: archive, launchValues: { ticket: "Intake" } },
    policy: { alwaysLatest: true },
  });
});

it("refreshes the latest version when the prepared archive disappears before saving", async () => {
  let remaining = versions;
  const onSaved = spyOn({ saved: () => {} }, "saved");
  install(args => preview({ version: args.version as typeof archive }), (command, args) => {
    if (command !== "architect_schedule_save") throw new Error(command);
    const version = (args.request as { launch: LaunchRequest }).launch.version;
    if (version.number === 2) {
      remaining = versions.filter(option => option.number !== 2);
      throw { code: "ARCHIVE_UNAVAILABLE" };
    }
    return "schedule-1";
  }, () => remaining);
  view = createHost();
  await view.render(<ArchitectLaunchDialog initialVersion={archive} schedule={{ onSaved }} />);
  await flush();
  await fillField(dialog().querySelector('[data-testid="schedule-first-at"]')!, "2098-01-02T09:30");
  await click(byText("label", "Always use the latest version", dialog())!.querySelector("input"));
  await flush();
  await click(primary());
  await flush();
  expect(dialog().querySelector("button[aria-expanded]")?.textContent).toContain("Version 1");
  expect(primary().disabled).toBe(false);
  await click(primary());
  expect(onSaved).toHaveBeenCalledTimes(1);
});

it("clears the unavailable version's inputs when preparation falls back to an older archive", async () => {
  let remaining = versions;
  install(args => {
    const version = args.version as typeof archive;
    if (version.number === 2) {
      remaining = versions.filter(option => option.number !== 2);
      throw { code: "ARCHIVE_UNAVAILABLE" };
    }
    return preview({ version, launchFields: {
      version: "macro-launch-fields/1",
      fields: [{ key: "ticket", label: "Ticket", type: "text", required: true }],
    } });
  }, undefined, () => remaining);
  view = createHost();
  await view.render(<ArchitectLaunchDialog initialVersion={archive} schedule={{ onSaved: () => {}, existing: {
    id: "schedule-1", version: archive, systemLabel: "QA", latestNumber: archive.number,
    nextAtMs: new Date("2098-01-02T09:30").getTime(), suspended: false, starting: false,
    issueCode: null, issueAtMs: null, configuration: { workingFolder: "/previous" }, startMessage: null,
    modelOverrides: { worker: { name: "previous" } }, launchValues: { ticket: "previous" },
    policy: { catchUp: true, allowOverlap: false, alwaysLatest: true },
  } }} />);
  await flush();
  expect(dialog().querySelector("textarea")?.value).toBe("");
  expect(primary().disabled).toBe(true);
  const prepared = calls.filter(call => call.command === "architect_launch_prepare");
  expect(prepared.at(-1)?.args).toMatchObject({ version: { ...archive, number: 1 }, modelOverrides: {} });
  expect(prepared.at(-1)?.args.configuration).toBeFalsy();
});

it("retries preparation when the listed latest archive becomes readable again", async () => {
  let readable = false;
  install(args => {
    const version = args.version as typeof archive;
    if (version.number === 2 && !readable) throw { code: "ARCHIVE_UNAVAILABLE" };
    return preview({ version });
  });
  view = createHost();
  await view.render(<ArchitectLaunchDialog initialVersion={{ ...archive, number: 1 }} schedule={{ onSaved: () => {} }} />);
  await flush();
  await fillField(dialog().querySelector('[data-testid="schedule-first-at"]')!, "2098-01-02T09:30");
  await click(byText("label", "Always use the latest version", dialog())!.querySelector("input"));
  await flush();
  expect(primary().disabled).toBe(true);
  readable = true;
  await click(byText("button", "Retry", dialog()));
  await flush();
  expect(primary().disabled).toBe(false);
  expect(dialog().querySelector("button[aria-expanded]")?.textContent).toContain("Version 2");
});

const previewPath = process.env.AGSDL_TRIAL_PREVIEW;
if (previewPath) {
  it("displays the hint from the native archive round trip", async () => {
    const nativePreview: LaunchPreview = await Bun.file(previewPath).json();
    expect(nativePreview.startMessageRequired).toBe(true);
    install(() => ({ ...nativePreview, version: archive }));
    await show();
    expect(dialog().textContent).toContain("Précisez le changement à relire.");
  });
}

it("launches the demo brief through the real launcher after the required message", async () => {
  const { invoke } = createDemoRuntime(undefined, { architect: true });
  const version = { blueprintId: "brief", number: 1 };
  let launch: Promise<unknown> | undefined;
  installNative((command, args) => {
    const operation = invoke(command, args);
    if (command === "architect_launch_start") launch = operation;
    return operation;
  });
  await show(version);
  expect(primary().disabled).toBe(true);
  await fillField(dialog().querySelector<HTMLTextAreaElement>("textarea")!, "Annonce la livraison 2.4 aux clients.");
  expect(primary().disabled).toBe(false);
  await click(primary());
  expect(launch).toBeDefined();
  await act(async () => { await launch; });
  const runs = await invoke("architect_launch_run_systems") as Array<{ version: { blueprintId: string; number: number } }>;
  expect(runs.filter(run => run.version.blueprintId === "brief")).toHaveLength(3);
  expect(actionRequired).toHaveBeenCalledTimes(1);
});
