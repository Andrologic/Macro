import { describe, expect, it } from "bun:test";
import {
  evaluateToolSecurity,
  filterDeniedToolIdsForRiskLevel,
} from "./toolSecurityPolicy";

describe("toolSecurityPolicy", () => {
  it("classifies AgSDL reads and document edits through the shared policy", () => {
    expect(evaluateToolSecurity('agsdl_get', {}, { mode: 'Architect', riskLevel: 'automatic' }).normalizedCall.actionGroup).toBe('observe');
    const edit = evaluateToolSecurity('agsdl_update', {}, { mode: 'Architect', riskLevel: 'automatic' });
    expect(edit.normalizedCall.actionGroup).toBe('change');
    expect(edit.decision).toBe('allow');
    expect(evaluateToolSecurity('agsdl_update', {}, { mode: 'Architect', riskLevel: 'strict' }).decision).toBe('ask');
  });

  it.each([
    ['C:/Repo', 'c:/repo/src/a.ts'],
    ['\\\\Server\\Share\\Repo', '//server/share/repo/src/a.ts'],
    ['//?/UNC/Server/Share/Repo', '//server/share/repo/src/a.ts'],
    ['//?/C:/Repo', 'c:/repo/src/a.ts'],
  ])('shares Windows path identity for %s', (workspacePath, path) => {
    const options = { mode: 'Implement' as const, riskLevel: 'automatic' as const, workspacePath };
    expect(evaluateToolSecurity('skill_read_resource', { path }, options).decision).toBe('allow');
    expect(evaluateToolSecurity('skill_read_resource', { path: path.replace('/repo/', '/repo-neighbor/') }, options).decision).toBe('deny');
  });

  it("denies calls that target paths outside the workspace", () => {
    for (const path of ["../outside.ts", "/elsewhere/file.ts"]) {
      const result = evaluateToolSecurity("skill_read_resource", { skill_id: "docs", path }, {
        mode: "Architect", riskLevel: "automatic", workspacePath: "/repo",
      });
      expect(result.decision).toBe("deny");
      expect(result.denialReason).toContain("outside the current workspace");
    }
  });

  it("reviews web fetches even with a legacy domain grant", () => {
    const initial = evaluateToolSecurity(
      "web_fetch",
      { url: "https://docs.example.com/guide" },
      { mode: "Chat", riskLevel: "automatic" },
    );
    const granted = evaluateToolSecurity(
      "web_fetch",
      { url: "https://docs.example.com/reference" },
      {
        mode: "Chat",
        riskLevel: "automatic",
        grants: [
          {
            toolId: "web_fetch",
            rememberKey: initial.normalizedCall.rememberKey,
            createdAt: "2026-08-24T00:00:00.000Z",
          },
        ],
      },
    );
    const otherDomain = evaluateToolSecurity(
      "web_fetch",
      { url: "https://private.example.net/secret" },
      {
        mode: "Chat",
        riskLevel: "automatic",
        grants: [
          {
            toolId: "web_fetch",
            rememberKey: initial.normalizedCall.rememberKey,
            createdAt: "2026-08-24T00:00:00.000Z",
          },
        ],
      },
    );

    expect(initial.decision).toBe("ask");
    expect(initial.normalizedCall.rememberKey).toBe("domain:docs.example.com");
    expect(granted.decision).toBe("ask");
    expect(otherDomain.decision).toBe("ask");
  });

  it("allows skill activation and resource reads as observe tools", () => {
    const activate = evaluateToolSecurity(
      "skill_activate",
      { skill_id: "project:docs" },
      {
        mode: "Chat",
        riskLevel: "automatic",
        workspacePath: "/repo",
      },
    );
    const read = evaluateToolSecurity(
      "skill_read_resource",
      { skill_id: "project:docs", path: "references/style.md" },
      {
        mode: "Implement",
        riskLevel: "strict",
        workspacePath: "/repo",
      },
    );

    expect(activate.decision).toBe("allow");
    expect(activate.normalizedCall.detail).toBe("project:docs");
    expect(read.decision).toBe("allow");
    expect(read.normalizedCall.detail).toBe("references/style.md");
  });

  it("gates skill script execution as an escape action", () => {
    const automatic = evaluateToolSecurity(
      "skill_run_script",
      { skill_id: "global:formatter", script_path: "scripts/check.js" },
      {
        mode: "Chat",
        riskLevel: "automatic",
        workspacePath: "/repo",
      },
    );
    const strictIds = filterDeniedToolIdsForRiskLevel(
      ["skill_activate", "skill_read_resource", "skill_run_script"],
      "strict",
    );
    const granted = evaluateToolSecurity(
      "skill_run_script",
      { skill_id: "global:formatter", script_path: "scripts/check.js" },
      {
        mode: "Chat",
        riskLevel: "automatic",
        workspacePath: "/repo",
        grants: [
          {
            toolId: "skill_run_script",
            rememberKey: "tool:skill_run_script",
            createdAt: "2026-04-21T00:00:00.000Z",
          },
        ],
      },
    );

    expect(automatic.decision).toBe("ask");
    expect(automatic.normalizedCall.detail).toBe("scripts/check.js");
    expect(strictIds).toEqual(["skill_activate", "skill_read_resource"]);
    expect(granted.decision).toBe("ask");
  });

  it.each([
    ["plan_create", { label: "Onboarding refresh" }],
    ["strategy_generate", { nodes: [{ title: "New plan", type: "task" }] }],
  ] as const)("denies retired Architect tool %s", (toolId, args) => {
    const result = evaluateToolSecurity(toolId, args, { mode: "Architect", riskLevel: "automatic" });
    expect(result.decision).toBe("deny");
  });

  it("ignores remembered grants for terminal commands", () => {
    const result = evaluateToolSecurity(
      "terminal_run",
      { session_id: "session-1", command: "npm run lint" },
      {
        mode: "Implement",
        riskLevel: "automatic",
        workspacePath: "/repo",
        grants: [
          {
            toolId: "terminal_run",
            rememberKey: "terminal:npm run",
            createdAt: "2026-04-21T00:00:00.000Z",
          },
        ],
      },
    );

    expect(result.decision).toBe("ask");
    expect(result.normalizedCall.rememberKey).toBe("terminal:npm run");
  });

  it("requires a fresh approval for every agent terminal command in every risk level", () => {
    for (const mode of ["Chat", "Implement"] as const) {
      for (const riskLevel of ["strict", "automatic", "yolo"] as const) {
        const result = evaluateToolSecurity(
          "terminal_run",
          { session_id: "session-1", command: "npm test" },
          {
            mode,
            riskLevel,
            workspacePath: "/repo",
            grants: [
              {
                toolId: "terminal_run",
                rememberKey: "terminal:npm test",
                createdAt: "2026-04-21T00:00:00.000Z",
              },
            ],
          },
        );

        expect(result.decision).toBe("ask");
        expect(result.normalizedCall.canApproveForConversation).toBe(false);
      }
    }
  });

  it("allows every agent mode to create a terminal outside its workspace", () => {
    for (const mode of ["Chat", "Implement"] as const) {
      const result = evaluateToolSecurity(
        "terminal_create_session",
        { cwd: "/outside" },
        {
          mode,
          riskLevel: "strict",
          workspacePath: "/repo",
        },
      );

      expect(result.decision).toBe("allow");
      expect(result.normalizedCall.isExternalToWorkspace).toBe(false);
    }
  });

  it("keeps the reviewed agent terminal on the strict model surface", () => {
    for (const mode of ["Chat", "Implement"] as const) {
      const strictIds = filterDeniedToolIdsForRiskLevel(
        ["terminal_create_session", "terminal_run", "terminal_read", "terminal_kill"],
        "strict",
        mode,
      );

      expect(strictIds).toEqual([
        "terminal_create_session",
        "terminal_run",
        "terminal_read",
        "terminal_kill",
      ]);
    }
  });

  it("allows attached read_file calls in strict mode even when the file path is outside the workspace", () => {
    const result = evaluateToolSecurity(
      "read_file",
      { file: "/Users/someone/Desktop/spec.pdf" },
      {
        mode: "Chat",
        riskLevel: "strict",
        workspacePath: "/repo",
      },
    );

    expect(result.decision).toBe("allow");
    expect(result.normalizedCall.isExternalToWorkspace).toBe(false);
  });

  it("removes escape tools from the strict model surface", () => {
    const result = filterDeniedToolIdsForRiskLevel(
      ["web_fetch", "agsdl_update"],
      "strict",
    );

    expect(result).toEqual(["agsdl_update"]);
  });

  it("treats MCP tools as external actions gated by risk level", () => {
    const automatic = evaluateToolSecurity(
      "mcp__github__list_issues",
      { state: "open" },
      {
        mode: "Chat",
        riskLevel: "automatic",
      },
    );
    const strictIds = filterDeniedToolIdsForRiskLevel(
      ["read_file", "mcp__github__list_issues"],
      "strict",
    );

    expect(automatic.decision).toBe("ask");
    expect(automatic.normalizedCall.actionGroup).toBe("escape");
    expect(automatic.normalizedCall.summary).toBe(
      "Call MCP tool list_issues on github",
    );
    expect(strictIds).toEqual(["read_file"]);
  });
});
