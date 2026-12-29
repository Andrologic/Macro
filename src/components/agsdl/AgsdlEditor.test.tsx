import { afterEach,describe,expect,it,mock,spyOn } from "bun:test";
import * as flow from "@xyflow/react";
import type { GraphEdge } from "./WorkflowEdge";
import { act } from "react";
import { createRoot,type Root } from "react-dom/client";
import { createExample,createLegacyExample } from "../../services/agsdl/examples";
import * as chatContext from "../../stores/agsdl/chatContext";
import { agsdlSessionKey,useAgsdlStore } from "../../stores/useAgsdlStore";
import { initialProject } from "../../stores/agsdl/projectEdits";
import { architectLibrary } from "../../services/ipc/architectLibrary";
import { useChatStore } from "../../stores/useChatStore";
import { AgsdlEditor, diagnosticCountByPath } from "./AgsdlEditor";

const target = { blueprintId: "viewer-test" };
const key = agsdlSessionKey(target);
const originalEdit = useAgsdlStore.getState().edit;
const attachToChat = async (selection: Parameters<typeof chatContext.prepareAgsdlChatContext>[1]) => {
  await chatContext.prepareAgsdlChatContext(target, selection);
};
let root: Root | undefined;
let container: HTMLDivElement | undefined;
const inspectNode = async (node: HTMLButtonElement) => act(async () => {
  node.click();
});
afterEach(() => {
  act(() => root?.unmount());
  mock.restore();
  container?.remove();
  useAgsdlStore.setState({ sessions: {}, edit: originalEdit });
  useChatStore.setState({ selectedConversationId: null, conversations: [] });
});

it("counts each diagnostic once per targeted card, including shared targets", () => {
  const count = diagnosticCountByPath([
    { targets: ["/a", "/b", "/a"] },
    { targets: ["/a"] },
  ]);
  expect(count("/a")).toBe(2);
  expect(count("/b")).toBe(1);
  expect(count("/c")).toBe(0);
});

describe("AgSDL viewer", () => {
  const mount = async (source = createLegacyExample("feature")) => {
    // Document validation is tested in the service suite. Keep explicitly injected
    // diagnostics stable while testing the modal's asynchronous retry behavior.
    spyOn(useAgsdlStore.getState(), "validate").mockResolvedValue(undefined);
    useAgsdlStore.setState({ sessions: { [key]: {
      source, annexes: {}, version: "v1", persistedRevision: 1,
      dirty: false, saving: false, status: "draft", history: [], future: [], reports: [], error: null,
    } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root!.render(<AgsdlEditor target={target} onAttachContext={attachToChat} />));
  };

  it("retries the same project write without reapplying the component edit", async () => {
    const source = JSON.stringify({ contract: "agsdl-0.3.0", id: "retry", agents: {},
      flow: { entry: "one", steps: { one: { type: "call", title: "Original", command: "echo" } } } });
    await mount(source);
    const file = { path: "agsdl.json", size: source.length, executable: false };
    const project = initialProject({
      revision: 1, files: [file], diagnostics: [], projection: { source, origins: {} },
      settings: { schemaVersion: 1, hiddenAgentIds: [], workingFolderMode: "perExecution" },
    }, "v1");
    project.buffers = new Map([[file.path, { kind: "text", file, text: source }]]);
    const session = () => useAgsdlStore.getState().sessions[key];
    const edit = mock(originalEdit);
    act(() => useAgsdlStore.setState({ edit, sessions: { [key]: { ...session(), project } } }));
    const write = spyOn(architectLibrary, "saveProjectDraft").mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ ...project.saved, revision: 2, projection: { source: source.replace("Original", "Updated"), origins: {} } });
    await inspectNode(container!.querySelector<HTMLButtonElement>(".agsdl-graph-node")!);
    await inspectNode(document.querySelector<HTMLButtonElement>('[aria-label="Edit component"]')!);
    const input = document.querySelector<HTMLInputElement>('.agsdl-exact-form input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Updated");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submit = () => document.querySelector<HTMLButtonElement>('button[form="agsdl-exact-form"]')!;
    await inspectNode(submit());
    expect(write).toHaveBeenCalledTimes(1);
    expect(submit().disabled).toBe(false);
    const applied = session();
    for (const change of [{ version: "concurrent" }, { persistedRevision: 2 }, { draftConflict: { saved: null } }]) {
      act(() => useAgsdlStore.setState({ sessions: { [key]: { ...applied, ...change } } }));
      expect(submit().disabled).toBe(true);
      await act(async () => { document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
      expect(write).toHaveBeenCalledTimes(1);
    }
    act(() => useAgsdlStore.setState({ sessions: { [key]: applied } }));
    await inspectNode(submit());
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1]).toEqual([target.blueprintId, 1, applied.project!.pending]);
    expect(write.mock.calls[0]).toEqual(write.mock.calls[1]);
    expect(edit).toHaveBeenCalledTimes(1);
    expect(applied.project!.pending.files[0]).toMatchObject({ kind: "write", text: source.replace("Original", "Updated") });
    expect(session().dirty).toBe(false);
  });

  it("refuses a 0.2 document clearly without editing or execution controls", async () => {
    const source = '{"contract":"agsdl-0.2.0","id":"old","agents":{}}';
    await mount(source);
    expect(container!.textContent).toContain('old format (AgSDL 0.2) that is no longer supported');
    expect(container!.querySelector('.agsdl-graph-node')).toBeNull();
    expect(useAgsdlStore.getState().sessions[key].source).toBe(source);
  });

  it("keeps exact visit limits out of every 0.3 block", async () => {
    const source = `{"contract":"agsdl-0.3.0","id":"limits","agents":{"a":{"harness":"codex","permissions":"read-only"}},"flow":{"entry":"agent","steps":{"agent":{"type":"agent","agent":"a","title":"Agent step","maxVisits":9007199254740993,"next":"call"},"call":{"type":"call","title":"Call step","command":"echo","maxVisits":7,"next":"unresolved"},"unresolved":{"type":"agent","agent":"missing","title":"Unknown agent","maxVisits":3,"next":"approval"},"approval":{"type":"approval","title":"Approval step","maxVisits":4,"next":"join"},"join":{"type":"join","title":"Join step","quorum":{"count":2},"maxVisits":5,"next":"compose"},"compose":{"type":"compose","title":"Compose step","composition":"missing","maxVisits":12345678901234567890123456789012345678901234567890}}}}`;
    await mount(source);
    const node = (title: string) => Array.from(container!.querySelectorAll<HTMLButtonElement>('.agsdl-graph-node')).find(item => item.textContent?.includes(title))!;
    for (const [title, limit] of [['Agent step', '9007199254740993'], ['Call step', '7'], ['Unknown agent', '3'], ['Approval step', '4'], ['Join step', '5'], ['Compose step', '12345678901234567890123456789012345678901234567890']]) {
      const item = node(title);
      expect(item).toBeDefined();
      expect(item.textContent).not.toContain(limit);
      expect(item.getAttribute('aria-label') ?? '').not.toContain('Visit limit');
      expect(item.querySelector('[title^="Visit limit"]')).toBeNull();
    }
  });

  it("unfolds and folds a composition directly in the main flow", async () => {
    const source = JSON.stringify({ contract: "agsdl-0.3.0", id: "x", agents: { a: { harness: "codex", permissions: "read-only" } },
      flow: { entry: "one", steps: { one: { type: "agent", agent: "a", title: "Flow step", next: "use" }, use: { type: "compose", composition: "fragment", title: "Open fragment" } } },
      compositions: { fragment: { title: "Fragment", entry: "two", steps: { two: { type: "agent", agent: "a", title: "Template step" } }, outputs: [] } } });
    await mount(source);
    const node = (title: string) => [...container!.querySelectorAll<HTMLButtonElement>('.agsdl-graph-node')].find(button => button.textContent?.includes(title));
    expect(container!.querySelector('.agsdl-viewer-header select')).toBeNull();
    expect(node('Template step')).toBeUndefined();
    act(() => node('Open fragment')!.click());
    expect(node('Flow step')).toBeDefined();
    expect(node('Template step')).toBeDefined();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await inspectNode(node('Template step')!);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Template step');
    act(() => document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]')!.click());
    act(() => container!.querySelector<HTMLButtonElement>('.agsdl-composition-heading')!.click());
    expect(node('Open fragment')).toBeDefined();
    expect(node('Template step')).toBeUndefined();
  });

  it("inspects an unfolded connection and opens both authored steps", async () => {
    // The test DOM does not measure React Flow handles, so invoke the registered edge action.
    const useFlow = spyOn(flow, "useReactFlow");
    await mount(JSON.stringify({ contract: "agsdl-0.3.0", id: "links", agents: {},
      flow: { entry: "use", steps: { use: { type: "compose", composition: "fragment" } } },
      compositions: { fragment: { entry: "first", outputs: [], steps: {
        first: { type: "call", command: "echo first", title: "First step", next: "second" },
        second: { type: "call", command: "echo second", title: "Second step" },
      } } } }));
    act(() => container!.querySelector<HTMLButtonElement>(".is-subprocess")!.click());
    const result = useFlow.mock.results.at(-1);
    if (result?.type !== "return") throw new Error("Missing graph instance");
    const edge = result.value.getEdges()[0] as GraphEdge;
    expect(edge.id).toContain("#edge/");
    act(() => edge.data!.inspect!());
    for (const [index, title] of ["First step", "Second step"].entries()) {
      const endpoints = [...document.querySelectorAll<HTMLButtonElement>(".agsdl-inspector .agsdl-edge-endpoints button")];
      expect(endpoints.map(button => button.textContent)).toEqual(["First step", "Second step"]);
      await inspectNode(endpoints[index]);
      expect(document.querySelector('[role="dialog"] header strong')?.textContent).toBe(title);
      act(() => document.querySelector<HTMLButtonElement>('button[aria-label="Back to previous details"]')!.click());
    }
  });

  it("opens a composition from definitions when no main flow exists", async () => {
    const source = JSON.stringify({ contract: "agsdl-0.3.0", id: "x", agents: {},
      compositions: { fragment: { title: "Fragment", entry: "only", steps: { only: { type: "call", command: "echo", title: "Template step" } }, outputs: [] } } });
    await mount(source);
    expect(container!.querySelector('.agsdl-graph-caption')).toBeNull();
    const block = [...container!.querySelectorAll<HTMLButtonElement>('.agsdl-graph-node')].find(button => button.textContent?.includes('Fragment'))!;
    act(() => block.click());
    expect(container!.textContent).toContain('Template step');
    act(() => [...container!.querySelectorAll('button')].find(button => button.textContent === 'Back to overview')!.click());
    expect(container!.textContent).not.toContain('Template step');
    expect(container!.querySelector('.agsdl-graph-node')).not.toBeNull();
  });

  it("opens details and attaches the exact block from its context menu", async () => {
    await mount(createExample("feature", "agsdl-0.3.0"));
    const first = container!.querySelector<HTMLButtonElement>(".agsdl-graph-node")!;
    await act(async () => first.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button => button.textContent === "Component details")!.click());
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
    const attach = spyOn(chatContext, "prepareAgsdlChatContext").mockResolvedValueOnce(undefined);
    await act(async () => first.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button => button.textContent === "Attach to chat")!.click());
    expect(attach).toHaveBeenCalledWith(target, expect.objectContaining({ path: "/flow/steps/implement" }));
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it("shows the authored document in the component inspector", async () => {
    const authoredSource = createExample("feature");
    const currentDocument = JSON.parse(authoredSource);
    const agent = Object.keys(currentDocument.agents)[0];
    currentDocument.agents[agent].instructions = [{ value: "Current draft prompt" }];
    const currentSource = JSON.stringify(currentDocument);
    await mount(currentSource);
    expect(container!.querySelector(".agsdl-native-dot, .agsdl-graph-caption")).toBeNull();
    await inspectNode(container!.querySelector<HTMLButtonElement>(".agsdl-graph-node")!);
    await act(async () => {
      document.body.querySelector<HTMLElement>(".agsdl-step-instructions summary")!.click();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(document.body.textContent).toContain("Current draft prompt");
    expect(document.body.querySelector('[aria-label="Edit component"]')).not.toBeNull();
    expect(useAgsdlStore.getState().sessions[key].source).toBe(currentSource);
  });

  it("returns from the expanded graph only after attaching context successfully", async () => {
    await mount();
    const closeExpanded = mock(() => undefined);
    const attach = spyOn(chatContext, "prepareAgsdlChatContext").mockRejectedValueOnce(new Error("Storage unavailable"));
    await act(async () => root!.render(<AgsdlEditor target={target} expanded onExpand={closeExpanded} onAttachContext={attachToChat} />));
    await inspectNode(container!.querySelector<HTMLButtonElement>(".agsdl-graph-node")!);
    const button = document.body.querySelector<HTMLButtonElement>('[aria-label="Attach to chat"]')!;
    await act(async () => button.click());
    expect(closeExpanded).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("The action failed. Try again.");
    expect(document.body.textContent).not.toContain("Storage unavailable");
    attach.mockResolvedValueOnce(undefined);
    await act(async () => button.click());
    expect(closeExpanded).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector(".agsdl-detail-modal")).toBeNull();
  });

  it("attaches a localized diagnostic through the same chat return path and preserves failures", async () => {
    await mount();
    const closeExpanded = mock(() => undefined);
    const attach = spyOn(chatContext, "prepareAgsdlChatContext").mockRejectedValueOnce(new Error("agsdl.chatConversationMissing"));
    act(() => useAgsdlStore.setState(state => ({ sessions: { [key]: { ...state.sessions[key], reports: [{ operation: "inspect", results: [{ input: "primary", unit: "test", verdict: "fail", findings: [
      { rule: "resource-rule", outcome: "fail", details: "Check this resource", location: { pointer: "/graphs/0/steps/0/resources/0" } },
      { rule: "unknown-rule", outcome: "fail", details: "Unknown location", location: { pointer: "/missing" } },
    ] }] }] } } })));
    await act(async () => root!.render(<AgsdlEditor target={target} expanded onExpand={closeExpanded} onAttachContext={attachToChat} />));
    await inspectNode(container!.querySelector<HTMLButtonElement>(".agsdl-graph-node")!);
    const button = [...document.body.querySelectorAll<HTMLButtonElement>(".agsdl-inspector button")].find(button => button.textContent === "Prepare correction in chat")!;
    await act(async () => button.click());
    expect(attach).toHaveBeenCalledWith(target, { path: "/graphs/0/steps/0/resources/0", title: "Specification", diagnostic: "resource-rule: Check this resource" });
    expect(closeExpanded).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("Open this blueprint");
    attach.mockResolvedValueOnce(undefined);
    await act(async () => button.click());
    expect(closeExpanded).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector(".agsdl-detail-modal")).toBeNull();
  });

  it("keeps agent prompts, input provenance and output recipients in focused details", async () => {
    await mount();
    const nodes = [...container!.querySelectorAll<HTMLButtonElement>(".agsdl-graph-node")];
    expect(nodes).toHaveLength(3);
    expect(container!.querySelector(".is-boundary, .react-flow__edge-text, .agsdl-edge-marker")).toBeNull();
    expect(globalThis.document.body.querySelector(".agsdl-inspector")).toBeNull();
    await inspectNode(nodes[0]);
    const agentDetails = globalThis.document.body.querySelector(".agsdl-inspector")!;
    expect(agentDetails.querySelector(".agsdl-prompt")?.textContent).toBe("Clarify the request and produce acceptance criteria.");
    expect(agentDetails.querySelector(".agsdl-agent-io")?.textContent).toContain("Blueprint input");
    expect(agentDetails.querySelector(".agsdl-agent-io")?.textContent).toContain("Implementation");
    expect(agentDetails.querySelector(".agsdl-properties")).toBeNull();
  });

  it("previews a linked agent on focus and opens its modal on click without changing source", async () => {
    await mount();
    const agents = container!.querySelectorAll<HTMLButtonElement>(".agsdl-graph-node");
    await inspectNode(agents[1]);
    const input = document.body.querySelector<HTMLButtonElement>(".agsdl-agent-io .agsdl-reference-chip")!;
    act(() => input.focus());
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toContain("acceptance criteria");
    expect(input.getAttribute("aria-describedby")).toBe(document.body.querySelector('[role="tooltip"]')?.id ?? null);
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();
    expect(document.body.querySelector(".agsdl-detail-modal")).not.toBeNull();
    act(() => input.click());
    expect(document.body.querySelector(".agsdl-detail-modal > header strong")?.textContent).toBe("Specification");
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();
    const output = document.body.querySelector<HTMLButtonElement>(".agsdl-agent-io .agsdl-reference-chip")!;
    act(() => output.click());
    expect(document.body.querySelector(".agsdl-detail-modal > header strong")?.textContent).toBe("Implementation");
    expect(useAgsdlStore.getState().sessions[key].source).toBe(createLegacyExample("feature"));
  });

  it("keeps saved graphs quiet while preserving validation and unsaved-work notices", async () => {
    await mount();
    expect(container!.querySelector(".agsdl-status, .agsdl-graph-caption")).toBeNull();
    act(() => useAgsdlStore.setState(state => ({ sessions: { [key]: {
      ...state.sessions[key], dirty: true,
      reports: [{ operation: "validate", results: [{ input: "graph", unit: "test", verdict: "fail", findings: [
        { rule: "missing-agent", outcome: "fail", details: "Unknown agent reference", location: {} },
      ] }] }],
    } } })));
    expect(container!.querySelector('[role="status"]')).not.toBeNull();
    expect(container!.querySelector('[aria-label="Blueprint details"]')).toBeNull();
  });

  it("keeps an unreadable document recoverable through chat with technical details collapsed", async () => {
    await mount("{broken");
    const alert = container!.querySelector("[role=alert]")!;
    expect(alert.querySelector("p")!.textContent).toContain("This blueprint cannot be displayed.");
    expect(alert.querySelector("details")!.open).toBe(false);
    expect(alert.querySelector("details")!.textContent).toContain("Invalid JSON");
    expect(alert.querySelector("button")).toBeNull();
    expect(container!.querySelector("input, textarea")).toBeNull();
  });

  it("opens legacy graphs from the overview and returns when the selected graph is removed", async () => {
    const document = JSON.parse(createLegacyExample("feature"));
    document.graphs.push(...["second", "third"].map(id => ({ ...structuredClone(document.graphs[0]), id })));
    await mount(JSON.stringify(document));
    const overviewButtons = () => [...container!.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Graph"] button')];
    expect(overviewButtons()).toHaveLength(3);
    act(() => overviewButtons()[2]!.click());
    expect(container!.querySelector('.agsdl-graph-node')).not.toBeNull();
    document.graphs.pop();
    act(() => useAgsdlStore.getState().replace(target, JSON.stringify(document)));
    expect(container!.querySelector('.agsdl-graph-node')).toBeNull();
    expect(overviewButtons()).toHaveLength(2);
  });

  it("retries saving the agent draft without reloading it", async () => {
    await mount();
    act(() => useAgsdlStore.setState(state => ({ sessions: { [key]: { ...state.sessions[key], dirty: true, error: "Save failed" } } })));
    const store = useAgsdlStore.getState();
    const save = spyOn(store, "save").mockResolvedValue();
    const load = spyOn(store, "load");
    const validate = spyOn(store, "validate").mockResolvedValue();
    try {
      await act(async () => container!.querySelector<HTMLButtonElement>("[role=alert] button")!.click());
      expect(save).toHaveBeenCalledWith(target);
      expect(load).not.toHaveBeenCalled();
      expect(validate).toHaveBeenCalledWith(target);
      expect(useAgsdlStore.getState().sessions[key].source).toBe(createLegacyExample("feature"));
    } finally { save.mockRestore(); load.mockRestore(); validate.mockRestore(); }
  });

  it("reloads a clean failed session when retrying", async () => {
    await mount();
    act(() => useAgsdlStore.setState(state => ({ sessions: { [key]: { ...state.sessions[key], error: "Validation unavailable" } } })));
    const store = useAgsdlStore.getState();
    const load = spyOn(store, "load").mockResolvedValue(store.sessions[key]);
    const validate = spyOn(store, "validate").mockResolvedValue();
    try {
      await act(async () => container!.querySelector<HTMLButtonElement>("[role=alert] button")!.click());
      expect(load).toHaveBeenCalledWith(target, true);
    } finally { load.mockRestore(); validate.mockRestore(); }
  });

  it("shows routes and missions without editing controls and delegates expansion to the shell", async () => {
    useAgsdlStore.setState({
      sessions: {
        [key]: {
          source: createLegacyExample("feature"),
          annexes: {},
          version: "v1",
          persistedRevision: 1,
          dirty: false,
          saving: false,
          status: "draft",
          history: [],
          future: [],
          reports: [],
          error: null,
        },
      },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    let expanded = false;
    await act(async () => {
      root!.render(
        <AgsdlEditor
          target={target}
          onExpand={() => {
            expanded = true;
          }}
        />,
      );
    });
    expect(
      container.querySelector("textarea, input, select, [role=dialog]"),
    ).toBeNull();
    expect(container.textContent).not.toContain("Clarify the request and produce acceptance criteria.");
    expect(container.textContent).not.toContain("Specification · report");
    expect(container.querySelectorAll(".agsdl-graph-node")).toHaveLength(3);
    expect(globalThis.document.body.querySelector(".agsdl-inspector")).toBeNull();
    const expand = container.querySelector<HTMLButtonElement>(
      '[aria-label="Expand view"]',
    )!;
    act(() => expand.click());
    expect(expanded).toBe(true);
    const headerButtons = [...container.querySelectorAll<HTMLButtonElement>(".agsdl-viewer-header button")];
    expect(headerButtons.find(button => button.getAttribute("aria-label") === "Save and export")).toBeUndefined();
    expect(headerButtons).toContain(expand);
    expect(container.querySelector('[aria-label="Executions"], [aria-label="Blueprint details"], [aria-label="Save as template"]')).toBeNull();
    const firstCard = container.querySelector<HTMLButtonElement>(
      ".agsdl-graph-node:not(.is-boundary)",
    )!;
    await inspectNode(firstCard);
    expect(globalThis.document.body.querySelector(".agsdl-inspector")?.textContent).toContain("Clarify the request and produce acceptance criteria.");
    const nextNode = container.querySelectorAll<HTMLButtonElement>(".agsdl-graph-node:not(.is-boundary)")[1];
    await inspectNode(nextNode);
    const nextDetails = globalThis.document.body.querySelector(".agsdl-inspector")!;
    expect(nextDetails.querySelector(".agsdl-prompt")?.textContent).toBeTruthy();
    expect(nextDetails.textContent).not.toContain("Specification · report");
    expect(useAgsdlStore.getState().sessions[key].source).toBe(createLegacyExample("feature"));
    expect(
      container.querySelector("textarea, input, [role=dialog]"),
    ).toBeNull();
  });
  it("reviews a draft edit without offering undo or redo", async () => {
    const source = createExample("feature");
    await mount(source);
    const edited = JSON.stringify({ ...JSON.parse(source), title: "Revised title" });
    act(() => useAgsdlStore.getState().replace(target, edited));

    const toolbar = container!.querySelector(".agsdl-viewer-header")!;
    expect(toolbar.querySelector("summary")).toBeNull();
    expect(toolbar.textContent).not.toMatch(/undo|redo/i);
    const review = [...container!.querySelectorAll("button")].find(button => button.textContent === "Review latest changes")!;
    await act(async () => review.click());
    const dialog = document.body.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Review latest changes");
    expect([...dialog.querySelectorAll("footer button")].map(button => button.textContent)).toEqual(["Close"]);
    expect(useAgsdlStore.getState().sessions[key].source).toBe(edited);
  });

  it("filters global diagnostics, opens hidden owners and attaches their exact context to chat", async () => {
    const source = '{"contract":"agsdl-0.3.0","id":"x","agents":{"a":{"harness":"unknown","permissions":"read-only"}},"flow":{"entry":"one","steps":{"one":{"type":"agent","agent":"a"}}},"compositions":{"hidden":{"entry":"absent","steps":{},"outputs":[]}}}';
    await mount(source);
    const findings = [
      { rule: "SCHEMA", details: "Root problem", severity: "error" as const, location: { pointer: "" }, outcome: "fail" },
      { rule: "ROUTES", details: "Flow problem", severity: "error" as const, location: { pointer: "/flow/entry" }, outcome: "fail" },
      { rule: "REFERENCE", details: "Hidden composition problem", severity: "error" as const, location: { pointer: "/compositions/hidden/entry" }, outcome: "fail", step: ["nested", "use"] },
      { rule: "HARNESS_UNVERIFIED", details: "Module warning", severity: "warning" as const, location: { pointer: "/agents/a/harness" }, outcome: "pass" },
    ];
    act(() => useAgsdlStore.setState(state => ({ sessions: { [key]: { ...state.sessions[key], reports: [{ operation: "validate", results: [{ input: "primary", unit: "document", verdict: "fail", findings }] }] } } })));
    const openIssues = () => act(() => container!.querySelector<HTMLButtonElement>('.agsdl-viewer-header .agsdl-unresolved')!.click());
    openIssues();
    const list = () => document.body.querySelector('details[aria-label="Design diagnostics"]')!;
    expect(list().textContent).toContain("Root problem");
    const filter = list().querySelector<HTMLSelectElement>("select")!;
    act(() => { filter.value = "warning"; filter.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(list().textContent).toContain("Module warning");
    expect(list().textContent).not.toContain("Root problem");
    act(() => list().querySelector<HTMLButtonElement>("li button")!.click());
    expect(document.body.querySelector('[role="dialog"] header strong')?.textContent).toBe("a");
    expect(document.body.querySelector('[role="dialog"]')!.textContent).toContain("Module warning");
    act(() => Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(button => button.textContent === "Close")!.click());
    openIssues();
    act(() => { const filter = list().querySelector<HTMLSelectElement>("select")!; filter.value = "all"; filter.dispatchEvent(new Event("change", { bubbles: true })); });
    const row = Array.from(list().querySelectorAll("li")).find(row => row.textContent?.includes("Hidden composition problem"))!;
    act(() => row.querySelector<HTMLButtonElement>("button")!.click());
    expect(document.body.querySelector('[role="dialog"] header strong')?.textContent).toBe("hidden");
    act(() => Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(button => button.textContent === "Close")!.click());
    openIssues();
    const attach = spyOn(chatContext, "prepareAgsdlChatContext").mockResolvedValue(undefined);
    const attachedRow = Array.from(list().querySelectorAll("li")).find(row => row.textContent?.includes("Hidden composition problem"))!;
    await act(async () => attachedRow.querySelector<HTMLButtonElement>('[aria-label="Attach to chat"]')!.click());
    expect(attach).toHaveBeenCalledWith(target, expect.objectContaining({ path: "/compositions/hidden", diagnostic: "REFERENCE: Hidden composition problem\n/compositions/hidden/entry\nnested/use" }));
    act(() => list().querySelector<HTMLButtonElement>("li button")!.click());
    expect(document.body.querySelector('[role="dialog"] header strong')?.textContent).toBe("x");
    expect(document.body.querySelector('[role="dialog"]')!.textContent).toContain("Root problem");
  });

  it("keeps an invalid draft saveable without presenting it as executable", async () => {
    await mount('{"contract":"agsdl-0.3.0","id":"invalid","agents":{}}');
    const save = spyOn(useAgsdlStore.getState(), "save").mockResolvedValue(undefined);
    act(() => useAgsdlStore.setState(state => ({ sessions: { [key]: { ...state.sessions[key], dirty: true, reports: [{ operation: "validate", results: [{ input: "primary", unit: "document", verdict: "fail", findings: [{ rule: "SCHEMA", details: "Incomplete draft", severity: "error", outcome: "fail", location: { pointer: "" } }] }] }] } } })));
    expect(container!.querySelector('.agsdl-viewer-header .agsdl-unresolved')).not.toBeNull();
    await act(async () => Array.from(container!.querySelectorAll<HTMLButtonElement>("button")).find(button => button.textContent === "Save draft")!.click());
    expect(save).toHaveBeenCalledWith(target);
    expect(useAgsdlStore.getState().sessions[key].source).toContain('"id":"invalid"');
  });

});
