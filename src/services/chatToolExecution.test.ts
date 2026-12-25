import { beforeEach, describe, expect, mock, test, type Mock } from "bun:test";
import type { ChatMessage, ConversationApprovalGrant, PendingToolApproval, ToolRiskLevel } from "../types";
import type { ChatToolExecutionPorts, PendingToolApprovalResolution } from "./chatToolExecutionContracts";
import type { FrozenToolCallContext } from "./chatStreamContracts";
import type { ScopedTurnConfiguration } from "./configurationClient";
import type { TerminalSessionDto } from "./tauriIpc";
import { EMPTY_CONVERSATION_RUNTIME } from "../domains/chat/runtimeState";
import { createChatTurnRuntime } from "./chatTurnRuntime";
import { createChatToolDispatch } from "./chatToolDispatch";
import { allowChatToolInvocationJournal } from "../test-utils/chatToolInvocationJournal";
import type { ConversationRuntimeState } from "../types";
import { bindMcpRuntimeKey } from "./mcp/runtimeSnapshot";
import { buildMCPToolId } from "./mcp/identifiers";

// Mock only IO services. The runtime imports no store or UI, even without these mocks.
const configuration = await import("./configurationClient");
const recovery = await import("./toolApprovalRecovery");
const loadConfiguration = mock(async (): Promise<ScopedTurnConfiguration | null> => null);
const saveRecovery = mock(async (_id: string, _approval: PendingToolApproval | null): Promise<void> => { });
mock.module("./configurationClient", () => ({ ...configuration, loadScopedTurnConfiguration: loadConfiguration }));
mock.module("./toolApprovalRecovery", () => ({ ...recovery, persistToolApprovalRecovery: saveRecovery,
  admitToolApprovalRecovery: async (conversationId: string, approval: PendingToolApproval) => {
    if (!conversationId || !approval.assistantMessageId || !approval.toolCallId) throw new Error("Missing approval identity");
    return { kind: "conversation" as const };
  } }));
const { createChatToolExecution } = await import("./chatToolExecution");

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const checkpoint = () => new Promise<void>((done) => setImmediate(done));
const terminalSession: TerminalSessionDto = {
  id: "terminal", project_id: null, project_name: null, mount_name: null, workspace_path: null,
  cwd: "/workspace", status: "idle", last_command: null, output: "ok", exit_code: 0,
  timed_out: false, output_truncated: false, updated_at: "2026-01-01T00:00:00Z",
};

function setup(tool = "read_file", riskLevel: ToolRiskLevel = "yolo", loadRuntime?: Parameters<typeof createChatToolExecution>[1]) {
  const abort = new AbortController();
  const operation: FrozenToolCallContext = {
    providerAdmission: { kind: 'conversation' },
    conversationId: "conversation", sessionId: "session", turnId: "turn", assistantMessageId: "assistant",
    mode: "Implement", signal: abort.signal,
    executionContext: {
      groupId: null, groupName: null, projectId: "project", projectName: "Project", projectIds: ["project"],
      actionableProjectIds: ["project"], contextProjectIds: [], focusedProjectId: "project",
      projectMounts: [], virtualRootEnabled: false, workspacePathsByProjectId: { project: "/workspace" },
      defaultWorkspacePath: "/workspace", workspacePath: "/workspace", taskId: "task", branchName: "develop",
    },
    allowedToolIds: [tool], scopedTurnConfiguration: null, mcpServers: [], riskLevel,
  };
  const runtime = {
    ...EMPTY_CONVERSATION_RUNTIME, phase: "streaming" as const,
    sessionId: "session", turnId: "turn", assistantMessageId: "assistant"
  };
  const message: ChatMessage = {
    id: "assistant", conversation_id: "conversation", task_id: "task",
    role: "assistant", content: "", timestamp: "2026-01-01T00:00:00Z"
  };
  const events: string[] = [];
  const pending = new Map<string, PendingToolApproval>();
  const grants = new Map<string, ConversationApprovalGrant[]>();
  let epoch = 0;
  const ports: ChatToolExecutionPorts = {
    runtime: {
      read: () => runtime,
      messages: () => [message],
      updateTrace: mock((_id, _call, status) => { events.push(`trace:${status}`); }),
      persistPartial: mock(async () => { events.push("persist"); }),
    },
    approvals: {
      get epoch() { return epoch; },
      defaultPermissionRevision: 0,
      permissionSource: async () => "default",
      resolvers: new Map(), mutationVersions: new Map(),
      serialize: async (_id, run) => run(),
      pending: (id) => pending.get(id),
      publish: (id, value, expected) => {
        if (expected && pending.get(id) !== expected) return;
        events.push(value ? `publish:${value.recoveryState ?? "pending"}` : "clear");
        if (value) pending.set(id, value);
        else pending.delete(id);
      },
      grants: (id) => grants.get(id) ?? [],
      writeGrants: (id, value) => { grants.set(id, value); },
    },
    policy: {
      isSourceToolEnabled: mock(async () => true),
      executionContext: () => operation.executionContext,
      loadRiskLevel: async () => riskLevel,
      mcpRuntime: () => ({ servers: [...operation.mcpServers], tools: operation.mcpServers.flatMap((s) => s.tools ?? []) }),
      resolveMcpRuntime: mock(async () => ({ servers: [], tools: [], failures: [] })),
    },
    sources: {
      readFile: mock(async () => "file"),
      addCitation: mock(() => "citation"),
    },
    handlers: {
      skill: mock(async () => undefined),
      mcp: mock(async () => "mcp result"), architect: mock(async () => undefined),
    },
    terminal: {
      cachedSession: () => terminalSession,
      createSession: mock(async () => terminalSession), readSession: mock(async () => terminalSession),
      runCommand: mock(async () => ({ ...terminalSession, status: "completed" as const })), killSession: mock(async () => terminalSession),
    },
  };
  saveRecovery.mockImplementation(async (_id, approval) => { events.push(approval ? "marker:open" : "marker:closed"); });
  const execute = createChatToolExecution(ports, loadRuntime);
  const run = (args: Record<string, unknown> = {}) => execute(operation, tool, args, "call");
  const resolve = (decision: PendingToolApprovalResolution) => {
    const resolver = ports.approvals.resolvers.get("conversation::call");
    expect(resolver).toBeDefined();
    resolver!(decision);
  };
  return {
    ports, operation, runtime, abort, pending, grants, events, execute, run, resolve,
    resetEpoch: () => { epoch += 1; }
  };
}

beforeEach(() => {
  loadConfiguration.mockReset();
  loadConfiguration.mockImplementation(async () => null);
  saveRecovery.mockReset();
});

describe("chat tool execution policy and frozen ownership", () => {

  test("routes skill scripts with the frozen workspace after navigation during policy lookup", async () => {
    const f = setup("skill_run_script");
    const enabled = deferred<boolean>();
    f.ports.policy.isSourceToolEnabled = () => enabled.promise;
    f.ports.handlers.skill = mock(async () => "script result");
    const args = { skill_id: "runner", script_path: "scripts/check.sh", allow_workspace: true };
    const pending = f.run(args);
    f.ports.policy.executionContext = () => ({
      ...f.operation.executionContext, projectId: "other-project", workspacePath: "/other",
    });
    enabled.resolve(true);
    expect(await pending).toBe("script result");
    expect(f.ports.handlers.skill).toHaveBeenCalledWith(
      "skill_run_script", args, "conversation", undefined, f.operation.executionContext, undefined,
    );
  });

  test("checks the originating Chat conversation before executing a tool", async () => {
    const f = setup("web_fetch");
    f.operation.mode = "Chat";
    const enabled = mock(async () => false);
    f.ports.policy.isSourceToolEnabled = enabled;
    expect(await f.run({ url: "https://example.com" })).toMatchObject({ isError: true });
    expect(enabled).toHaveBeenCalledWith("web_fetch", "Chat", "conversation");
  });

  test("blocks obsolete sessions before routing and when source policy finishes late", async () => {
    const f = setup();
    f.runtime.sessionId = "new-session";
    expect(await f.run()).toMatchObject({ errorKind: "aborted" });
    expect(f.ports.policy.isSourceToolEnabled).not.toHaveBeenCalled();
    f.runtime.sessionId = "session";
    const enabled = deferred<boolean>();
    f.ports.policy.isSourceToolEnabled = () => enabled.promise;
    const running = f.run();
    f.runtime.turnId = "new-turn";
    enabled.resolve(true);
    expect(await running).toMatchObject({ errorKind: "aborted" });
    expect(f.ports.sources.readFile).not.toHaveBeenCalled();
  });

  test("enforces the frozen allowlist and project restriction", async () => {
    const f = setup("read_file");
    f.operation.allowedToolIds = [];
    expect(await f.run()).toMatchObject({ errorKind: "permission" });
    f.operation.allowedToolIds = ["read_file"];
    f.operation.scopedTurnConfiguration = {
      projectIds: ["project"], focusProjectId: "project", riskLevel: "yolo",
      maxTurns: null, models: {}, builtInTools: { read_file: false }, modeTools: {}, allowedMcpServerIds: [], mcpServers: {}
    };
    expect(await f.run()).toMatchObject({ errorKind: "permission" });
    f.operation.scopedTurnConfiguration = null;
    expect(f.ports.sources.readFile).not.toHaveBeenCalled();
  });

  test("checks cancellation between handlers", async () => {
    const g = setup("skill_run_script");
    g.ports.handlers.skill = async () => { g.abort.abort(); return undefined; };
    expect(await g.run()).toMatchObject({ errorKind: "aborted" });
    expect(g.ports.handlers.mcp).not.toHaveBeenCalled();
  });
});

describe("durable tool approvals", () => {
  test("terminal_run always asks, persists before publishing, and never remembers permission", async () => {
    const f = setup("terminal_run");
    const running = f.run({ session_id: "terminal", command: "pwd" });
    await checkpoint();
    expect(f.events).toEqual(["trace:pending_approval", "persist", "marker:open", "publish:pending"]);
    expect(f.ports.terminal.runCommand).not.toHaveBeenCalled();
    expect(f.pending.get("conversation")?.canApproveForConversation).toBe(false);
    f.resolve({ kind: "allow_conversation" });
    expect(JSON.parse(String(await running)).output).toBe("ok");
    expect(loadConfiguration).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "conversation" }));
    expect(f.events.slice(4)).toEqual(["trace:denied", "persist", "marker:closed", "clear", "trace:running"]);
    expect(f.grants.size).toBe(0);
    expect(f.ports.approvals.resolvers.size).toBe(0);
  });

  test.each(["workspace", "risk", "disabled"])("denies approval after %s policy changes", async (change) => {
    const f = setup("terminal_run");
    const running = f.run({ session_id: "terminal", command: "pwd" });
    await checkpoint();
    if (change === "workspace") f.ports.policy.executionContext = () => ({ ...f.operation.executionContext, workspacePath: "/other" });
    if (change === "risk") f.ports.policy.loadRiskLevel = async () => "strict";
    if (change === "disabled") f.ports.policy.isSourceToolEnabled = async () => false;
    f.resolve({ kind: "allow_once" });
    expect(await running).toMatchObject({ errorKind: "permission", result: expect.stringContaining("policy or workspace changed") });
    expect(f.ports.terminal.runCommand).not.toHaveBeenCalled();
    expect(f.pending.size).toBe(0);
  });

  test("a refusal during closing persistence wins over an earlier allowance", async () => {
    const f = setup("terminal_run");
    const closing = deferred<void>();
    const running = f.run({ session_id: "terminal", command: "pwd" });
    await checkpoint();
    f.ports.runtime.persistPartial = () => closing.promise;
    f.resolve({ kind: "allow_once" });
    await checkpoint();
    f.resolve({ kind: "deny", reason: "Cancel this command" });
    closing.resolve();
    expect(await running).toMatchObject({ errorKind: "permission", result: expect.stringContaining("Cancel this command") });
    expect(f.ports.terminal.runCommand).not.toHaveBeenCalled();
  });

  test("keeps an interrupted approval if closing persistence fails", async () => {
    const f = setup("terminal_run");
    const running = f.run({ session_id: "terminal", command: "pwd" });
    await checkpoint();
    f.ports.runtime.persistPartial = async () => { throw new Error("disk unavailable"); };
    f.resolve({ kind: "allow_once" });
    await expect(running).rejects.toThrow("disk unavailable");
    expect(f.pending.get("conversation")).toMatchObject({ recoveryState: "interrupted", canApproveForConversation: false });
    expect(f.events).not.toContain("marker:closed");
    expect(f.ports.terminal.runCommand).not.toHaveBeenCalled();
    expect(await f.run()).toMatchObject({ errorKind: "permission", result: expect.stringContaining("interrupted") });
  });

  test("epoch reset expires old approval without deleting a replacement resolver", async () => {
    const f = setup("terminal_run");
    const running = f.run({ session_id: "terminal", command: "pwd" });
    await checkpoint();
    f.resolve({ kind: "allow_once" });
    f.resetEpoch();
    const replacement = mock(() => { });
    f.ports.approvals.resolvers.set("conversation::call", replacement);
    expect(await running).toMatchObject({ errorKind: "aborted" });
    expect(f.ports.approvals.resolvers.get("conversation::call")).toBe(replacement);
    expect(f.ports.terminal.runCommand).not.toHaveBeenCalled();
  });

  test("revalidates MCP identity on escalation and never remembers approval", async () => {
    const tool = buildMCPToolId("server", "inspect");
    const f = setup(tool, "automatic");
    const mcpTool = { id: tool, name: "inspect", serverId: "server", enabled: true, description: "Inspect", inputSchema: {} };
    f.operation.reviewTool = async () => "ESCALATE";
    f.operation.mcpServers = [bindMcpRuntimeKey({ id: "server", name: "Server", category: "other", status: "online", description: "Test server", icon: "terminal", tools: [mcpTool] }, { serverId: "server", configGeneration: 1 })];
    const running = f.run();
    await checkpoint();
    expect(f.pending.get("conversation")?.mcpIdentity).toEqual({ serverId: "server", toolName: "inspect" });
    f.resolve({ kind: "allow_conversation" });
    expect(await running).toBe("mcp result");
    expect(f.grants.size).toBe(0);
    expect(f.ports.handlers.mcp).toHaveBeenCalledWith(tool, {}, f.operation.mcpServers, { projectIds: ["project"], signal: f.abort.signal });
    f.grants.clear();
    const changed = f.run();
    await checkpoint();
    f.ports.policy.mcpRuntime = () => ({ servers: [], tools: [{ ...mcpTool, name: "replacement" }] });
    f.resolve({ kind: "allow_once" });
    expect(await changed).toMatchObject({ errorKind: "permission" });
    expect(f.ports.handlers.mcp).toHaveBeenCalledTimes(1);
  });

  test.each(["explicit", "default"] as const)("a default change during approval only preserves %s grants when explicit", async source => {
    const f = setup("agsdl_update", "strict");
    f.operation.mode = "Architect";
    let revision = 0;
    f.ports.approvals = {
      ...f.ports.approvals,
      get defaultPermissionRevision() { return revision; },
      permissionSource: async () => source,
    };
    const running = f.run();
    await checkpoint();
    revision++;
    f.resolve({ kind: "allow_conversation" });
    await running;
    expect(f.ports.handlers.architect).toHaveBeenCalledTimes(1);
    expect(f.grants.has("conversation")).toBe(source === "explicit");
  });

  test('revalidates the MCP schema after approval', async () => {
    const tool = buildMCPToolId('server', 'inspect');
    const f = setup(tool, 'automatic');
    const current = { id: tool, name: 'inspect', serverId: 'server', enabled: true, inputSchema: { type: 'object', properties: { query: { type: 'string' } } } };
    f.operation.reviewTool = async () => "ESCALATE";
    f.operation.mcpServers = [bindMcpRuntimeKey({ id: 'server', name: 'Server', category: 'other', status: 'online', description: '', icon: 'terminal', tools: [current] }, { serverId: "server", configGeneration: 1 })];
    const pending = f.run({ query: 'docs' });
    await checkpoint();
    f.ports.policy.mcpRuntime = () => ({ servers: [], tools: [{ ...current, inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }] });
    f.resolve({ kind: 'allow_once' });
    expect(await pending).toMatchObject({ errorKind: 'permission' });
    expect(f.ports.handlers.mcp).not.toHaveBeenCalled();
  });

  test('searches a large MCP catalog and routes a found tool through approval', async () => {
    const target = buildMCPToolId('server', 'archive');
    const f = setup(target, 'automatic');
    const tools = Array.from({ length: 14 }, (_, index) => ({
      id: index === 13 ? target : buildMCPToolId('server', `tool_${index}`),
      name: index === 13 ? 'archive' : `tool_${index}`, serverId: 'server', enabled: true,
      description: index === 13 ? 'Read archived records' : 'Read current records',
      inputSchema: { type: 'object', properties: {} },
    }));
    f.operation.allowedToolIds = tools.slice(1).map(tool => tool.id);
    f.operation.reviewTool = async () => "ESCALATE";
    f.operation.mcpServers = [bindMcpRuntimeKey({ id: 'server', name: 'Server', category: 'other', status: 'online', description: '', icon: 'terminal', tools }, { serverId: "server", configGeneration: 1 })];
    const dispatch = createChatToolDispatch(f.operation, {
      journal: allowChatToolInvocationJournal,
      execute: f.execute,
      preserve: async (_operation, _name, _callId, resolution) => resolution,
      boundError: async (_operation, _name, _callId, error) => error,
    }, () => true, () => undefined, tools);
    expect(await dispatch('mcp_call', { tool_id: target, arguments: {} }, 'early')).toMatchObject({ errorKind: 'validation' });
    expect(await dispatch(tools[0].id, {}, 'direct')).toMatchObject({ errorKind: 'permission' });
    expect(String(await dispatch('mcp_search', { query: 'archive' }, 'search'))).toContain(target);
    expect(String(await dispatch('mcp_search', { query: 'tool_0' }, 'denied'))).not.toContain(tools[0].id);
    const pending = dispatch('mcp_call', { tool_id: target, arguments: {} }, 'call');
    await checkpoint();
    expect(f.pending.get('conversation')?.toolId).toBe(target);
    f.resolve({ kind: 'allow_once' });
    expect(await pending).toBe('mcp result');
    expect(f.ports.handlers.mcp).toHaveBeenCalledWith(target, {}, f.operation.mcpServers, { projectIds: ['project'], signal: f.abort.signal });
  });
});

describe("agent terminal isolation", () => {
  test("rejects manual sessions and omits project metadata from agent results", async () => {
    const f = setup("terminal_read");
    f.ports.terminal.cachedSession = () => ({ ...terminalSession, project_id: "manual" });
    expect(await f.run({ session_id: "terminal" })).toMatchObject({
      kind: "result", isError: true, errorKind: "permission",
      result: expect.stringContaining("manual project terminal"),
    });
    f.ports.terminal.cachedSession = () => terminalSession;
    const result = JSON.parse(String(await f.run({ session_id: "terminal" })));
    expect(result).not.toHaveProperty("project_id");
    expect(result).not.toHaveProperty("workspace_path");
  });

  test("abort kills the exact execution and removes its listener after completion", async () => {
    const f = setup("terminal_run");
    const command = deferred<TerminalSessionDto>();
    f.ports.terminal.runCommand = mock(() => command.promise);
    const running = f.run({ session_id: "terminal", command: "pwd", timeout_ms: 9_000_000 });
    await checkpoint();
    f.resolve({ kind: "allow_once" });
    await checkpoint();
    f.abort.abort();
    command.resolve({ ...terminalSession, status: "killed" });
    await running;
    expect(f.ports.terminal.runCommand).toHaveBeenCalledWith({ sessionId: "terminal", command: "pwd", timeoutMs: 1_800_000, executionId: expect.any(String) });
    expect(f.ports.terminal.killSession).toHaveBeenCalledWith("terminal", expect.any(String), undefined);
    expect((f.ports.terminal.killSession as Mock<typeof f.ports.terminal.killSession>).mock.calls[0]?.[1]).toBe((f.ports.terminal.runCommand as Mock<typeof f.ports.terminal.runCommand>).mock.calls[0]?.[0].executionId);
    expect(f.ports.terminal.killSession).toHaveBeenCalledTimes(1);
  });
});

describe("Architect authoring dispatch", () => {
  test("refuses historical plan tools and aliases even in a saved allowlist", async () => {
    const f = setup("plan_update");
    f.operation.mode = "Architect";
    f.operation.allowedToolIds = ["plan_update", "plan_create", "strategy_generate"];
    for (const tool of ["plan_update", "update_plan", "create_plan", "generate_plan"]) {
      expect(await f.execute(f.operation, tool, {})).toMatchObject({ isError: true, errorKind: "permission" });
    }
    expect(f.ports.handlers.architect).not.toHaveBeenCalled();
  });

  test("routes an AgSDL edit with the calling conversation and current turn", async () => {
    const f = setup("agsdl_update");
    f.operation.mode = "Architect";
    const args = { plan_id: "system", target_branch: "branch-a", expected_revision: "version" };
    const author = mock<ChatToolExecutionPorts["handlers"]["architect"]>(async call => {
      expect(call.isCurrent()).toBe(true);
      return "saved";
    });
    f.ports.handlers.architect = author;

    expect(await f.run(args)).toBe("saved");
    expect(author).toHaveBeenCalledWith({ conversationId: "conversation", toolName: "agsdl_update", args, isCurrent: expect.any(Function) });
    f.abort.abort();
    expect(author.mock.calls[0]?.[0].isCurrent()).toBe(false);
  });
});

test("a tool suspended in an old attempt cannot execute after the same turn is reclaimed", async () => {
  const f = setup("read_file");
  let state: ConversationRuntimeState = { ...f.runtime, phase: "preparing", abortController: f.abort };
  const owner = createChatTurnRuntime({ state: {
    read: () => state, project: (_id, next) => { state = next ?? EMPTY_CONVERSATION_RUNTIME; }, isDeleted: () => false,
  }, cancelTransport: () => {}, settled: () => {} });
  owner.rememberSession("conversation", "session");
  const identity = { conversationId: "conversation", sessionId: "session", turnId: "turn", assistantMessageId: "assistant" };
  f.ports.runtime.read = () => state;
  const acceptsOld = owner.claimStream(identity, f.abort)!;
  const gate = deferred<boolean>();
  f.ports.policy.isSourceToolEnabled = () => gate.promise;
  const dispatch = createChatToolDispatch(f.operation, {
    journal: allowChatToolInvocationJournal,
    execute: f.execute, preserve: async (_op, _name, _id, value) => value,
    boundError: async (_op, _name, _id, error) => error,
  }, acceptsOld, () => {});
  const pending = dispatch("read_file", { file: "file.txt" }, "call");
  state = { ...state, phase: "preparing" };
  const acceptsNew = owner.claimStream(identity, f.abort)!;
  expect(acceptsOld()).toBe(false);
  expect(acceptsNew()).toBe(true);
  gate.resolve(true);
  expect(await pending).toMatchObject({ errorKind: "aborted" });
  expect(f.ports.sources.readFile).not.toHaveBeenCalled();
});

test("deferred tool code rechecks the real owner before acquiring IO", async () => {
  const gate = deferred<typeof import("./chatToolExecutionRuntime")>();
  const f = setup("read_file", "yolo", () => gate.promise);
  const pending = f.run();
  expect(f.ports.policy.isSourceToolEnabled).not.toHaveBeenCalled();
  f.runtime.sessionId = "successor";
  gate.resolve(await import("./chatToolExecutionRuntime"));
  expect(await pending).toMatchObject({ errorKind: "aborted" });
  expect(f.events).toEqual([]);
  expect(f.ports.sources.readFile).not.toHaveBeenCalled();
});

test("deferred tool code preserves approval ports and original execution context", async () => {
  const gate = deferred<typeof import("./chatToolExecutionRuntime")>();
  const f = setup("read_file", "yolo", () => gate.promise);
  const pending = f.run({ file: "synthetic.txt" });
  gate.resolve(await import("./chatToolExecutionRuntime"));
  expect(await pending).toBe("file");
  expect(f.ports.sources.readFile).toHaveBeenCalledTimes(1);
  expect(f.ports.policy.isSourceToolEnabled).toHaveBeenCalled();
});

describe("automatic review", () => {
  test.each(["APPROVE", "DENY", "ERROR", "ESCALATE"] as const)("handles %s without caching the decision", async verdict => {
    const f = setup("skill_run_script", "automatic");
    f.operation.mode = "Chat";
    f.operation.reviewTool = mock(async () => verdict);
    const args = { skill_id: "runner", script_path: "scripts/check.sh" };
    const running = f.run(args);
    await checkpoint();
    expect(f.operation.reviewTool).toHaveBeenCalledWith(expect.objectContaining({ args, toolId: "skill_run_script" }));
    if (verdict === "ESCALATE") {
      expect(f.pending.get("conversation")?.canApproveForConversation).toBe(false);
      expect(f.ports.handlers.skill).not.toHaveBeenCalled();
      f.resolve({ kind: "allow_once" });
    }
    const result = await running;
    if (verdict === "DENY" || verdict === "ERROR") {
      expect(result).toMatchObject({ errorKind: "permission" });
      expect(f.ports.handlers.skill).not.toHaveBeenCalled();
    } else {
      expect(f.ports.handlers.skill).toHaveBeenCalledTimes(1);
    }
    expect(f.grants.size).toBe(0);
  });

  test("a server replacement invalidates a reviewed MCP call even with the same schema", async () => {
    const tool = buildMCPToolId("server", "inspect");
    const f = setup(tool, "automatic");
    const catalog = [{ id: tool, name: "inspect", serverId: "server", enabled: true, description: "Inspect", inputSchema: {} }];
    const server = (configGeneration: number) => bindMcpRuntimeKey({
      id: "server", name: "Server", category: "other", status: "online", description: "Test", icon: "terminal", tools: catalog,
    }, { serverId: "server", configGeneration });
    f.operation.mcpServers = [server(1)];
    f.operation.reviewTool = async () => "APPROVE";
    expect(await f.run()).toBe("mcp result");
    f.ports.policy.mcpRuntime = () => ({ servers: [server(2)], tools: catalog });
    expect(await f.run()).toMatchObject({ errorKind: "permission" });
    expect(f.ports.handlers.mcp).toHaveBeenCalledTimes(1);
  });

  test("a change of policy during review cancels the approval", async () => {
    const f = setup("skill_run_script", "automatic");
    f.operation.reviewTool = async () => {
      f.ports.policy.loadRiskLevel = async () => "strict";
      return "APPROVE";
    };
    expect(await f.run()).toMatchObject({ errorKind: "permission" });
    expect(f.ports.handlers.skill).not.toHaveBeenCalled();
  });

  test("terminal commands still require the user", async () => {
    const f = setup("terminal_run", "automatic");
    f.operation.reviewTool = mock(async () => "APPROVE" as const);
    const running = f.run({ session_id: "terminal", command: "pwd" });
    await checkpoint();
    expect(f.operation.reviewTool).not.toHaveBeenCalled();
    f.resolve({ kind: "deny" });
    await running;
    expect(f.ports.terminal.runCommand).not.toHaveBeenCalled();
  });
});
