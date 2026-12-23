import { describe, expect, it } from "bun:test";
import {
  buildInternalAgentProfileSystemPrompt,
  filterToolIdsForInternalAgentProfile,
  getInternalAgentProfilePromptPreferenceKey,
  resolveInternalAgentProfile,
} from "./internalAgentProfile";

describe("internalAgentProfile", () => {
  it("derives profiles from the existing product context", () => {
    expect(resolveInternalAgentProfile({ mode: "Architect" })).toBe(
      "plan_explorer"
    );
    expect(resolveInternalAgentProfile({ mode: "Chat" })).toBeNull();
  });

  it("keeps plan explorer read-only relative to architect mode", () => {
    const filtered = filterToolIdsForInternalAgentProfile(
      [
        "list",
        "read",
        "ast_grep",
        "apply_patch",
        "write",
        "git_status",
        "git_commit",
        "plan_get",
        "agsdl_get",
        "strategy_update",
      ],
      "plan_explorer"
    );

    expect(filtered).toEqual([
      "list",
      "read",
      "ast_grep",
      "git_status",
      "agsdl_get",
    ]);
  });

  it("keeps plan explorer aligned with the Architect chat action surface", () => {
    const filtered = filterToolIdsForInternalAgentProfile(
      ["strategy_update", "strategy_delete", "plan_create", "plan_get", "agsdl_get", "agsdl_update"],
      "plan_explorer"
    );

    expect(filtered).toEqual([
      "agsdl_get",
      "agsdl_update",
    ]);
  });

  it("keeps goal auditor read-only", () => {
    const candidateToolIds = [
      "list",
      "read",
      "glob",
      "grep",
      "ast_grep",
      "git_status",
      "git_diff",
      "terminal_create_session",
      "terminal_run",
      "terminal_read",
      "apply_patch",
      "delete",
      "write",
      "web_fetch",
    ];

    expect(
      filterToolIdsForInternalAgentProfile(candidateToolIds, "goal_auditor")
    ).toEqual([
      "list",
      "read",
      "glob",
      "grep",
      "ast_grep",
      "git_status",
      "git_diff",
    ]);
  });

  it("fails closed for an unknown internal profile", () => {
    expect(
      filterToolIdsForInternalAgentProfile(
        ["read", "apply_patch", "git_commit"],
        "unknown_profile" as never
      )
    ).toEqual([]);
  });

  it("provides distinct system guidance for specialized profiles", () => {
    expect(buildInternalAgentProfileSystemPrompt("plan_explorer")).toContain(
      "PLAN_EXPLORER"
    );
    expect(buildInternalAgentProfileSystemPrompt("goal_auditor")).toContain(
      "GOAL_AUDITOR"
    );
    expect(buildInternalAgentProfileSystemPrompt(null)).toBeNull();
  });

  it("maps specialized profiles to prompt preference keys", () => {
    expect(getInternalAgentProfilePromptPreferenceKey("plan_explorer")).toBe(
      "promptPlanExplorer"
    );
    expect(getInternalAgentProfilePromptPreferenceKey("goal_auditor")).toBe(
      "promptGoalAuditor"
    );
    expect(getInternalAgentProfilePromptPreferenceKey(null)).toBe(
      null
    );
  });
});
