import { describe, expect, it } from "bun:test";
import {
  hasUnapprovedRestartSafetyActivity,
  selectRestartSafetySnapshot,
  type RestartSafetySnapshot,
  type RestartSafetySelectorInput,
} from "./restartSafety";

describe("selectRestartSafetySnapshot", () => {
  it("includes native run identities independently of Chat, tasks and UI selection", () => {
    const empty = { conversations: [], conversationRuntimeById: {} };
    const approved = selectRestartSafetySnapshot({ ...empty, executionIds: ['call-only', 'call-only'] });
    expect(approved.activeWorkCount).toBe(1);
    expect(approved.hasActiveWork).toBe(true);
    expect(approved.activeExecutions?.map(activity => activity.id)).toEqual(['call-only']);
    const current = selectRestartSafetySnapshot({ ...empty, executionIds: ['call-only', 'another-plan'] });
    expect(hasUnapprovedRestartSafetyActivity(approved, current)).toBe(true);
    expect(hasUnapprovedRestartSafetyActivity(current, approved)).toBe(false);
  });
  it("collects active conversation runtimes and keeps their titles", () => {
    const snapshot = selectRestartSafetySnapshot({
      conversations: [
        { id: "conversation-1", title: "Build the release" },
        { id: "conversation-2", title: "  " },
        { id: "conversation-3", title: "Finished work" },
      ],
      conversationRuntimeById: {
        "conversation-1": { phase: "streaming", sessionId: "session-1" },
        "conversation-2": { phase: "preparing", sessionId: "session-2" },
        "conversation-3": { phase: "error", sessionId: "session-3" },
      },
    });

    expect(snapshot).toEqual({
      activeAgents: [
        {
          id: "conversation-1",
          kind: "agent",
          phase: "streaming",
          runtime: { sessionId: "session-1", turnId: null },
          title: "Build the release",
        },
        {
          id: "conversation-2",
          kind: "agent",
          phase: "preparing",
          runtime: { sessionId: "session-2", turnId: null },
          title: "conversation-2",
        },
      ],
      activeAgentCount: 2,
      activeWorkCount: 2,
      hasActiveWork: true,
    });
  });

  it("treats overflow recovery and transient compaction as active agent work", () => {
    const snapshot = selectRestartSafetySnapshot({
      conversations: [
        { id: "conversation-1", title: "Recovering stream" },
        { id: "conversation-2", title: "Compacting context" },
        { id: "conversation-3", title: "Stable" },
      ],
      conversationRuntimeById: {
        "conversation-1": {
          phase: "overflow_recovery",
          sessionId: "session-1",
        },
        "conversation-3": { phase: "idle", sessionId: null },
      },
      conversationCompactionStatusById: {
        "conversation-2": { phase: "safety_compacting" },
        "conversation-3": { phase: "compacted" },
      },
    });

    expect(snapshot.activeAgents).toEqual([
      {
        id: "conversation-1",
        kind: "agent",
        phase: "overflow_recovery",
        runtime: { sessionId: "session-1", turnId: null },
        title: "Recovering stream",
      },
      {
        id: "conversation-2",
        kind: "agent",
        phase: "safety_compacting",
        compaction: { eventId: null },
        title: "Compacting context",
      },
    ]);
    expect(snapshot.activeAgentCount).toBe(2);
  });

  it("deduplicates a conversation when runtime and compaction are both active", () => {
    const snapshot = selectRestartSafetySnapshot({
      conversations: [{ id: "conversation-1", title: "Agent" }],
      conversationRuntimeById: {
        "conversation-1": { phase: "streaming", sessionId: "session-1" },
      },
      conversationCompactionStatusById: {
        "conversation-1": { phase: "compacting" },
      },
    });

    expect(snapshot.activeAgents).toHaveLength(1);
    expect(snapshot.activeAgents[0]?.phase).toBe("streaming");
  });

  it("returns only plain data that survives JSON serialization", () => {
    const snapshot = selectRestartSafetySnapshot({
      conversations: [{ id: "conversation-1", title: "Agent" }],
      conversationRuntimeById: {
        "conversation-1": {
          phase: "streaming",
          sessionId: "session-1",
          abortController: new AbortController(),
        },
      },
    });

    expect(JSON.parse(JSON.stringify(snapshot))).toEqual(snapshot);
  });
});

describe("hasUnapprovedRestartSafetyActivity", () => {
  const snapshot = (...ids: string[]): RestartSafetySnapshot => ({
    activeAgents: ids.map((id) => ({ id, kind: "agent", phase: "streaming", title: id })),
    activeExecutions: [],
    activeAgentCount: ids.length,
    activeWorkCount: ids.length,
    hasActiveWork: ids.length > 0,
  });

  const reply = { phase: "preparing", sessionId: "s1", turnId: "t1" } as const;
  const inThread = (
    runtime?: RestartSafetySelectorInput["conversationRuntimeById"][string],
    summary?: string | null,
  ) => selectRestartSafetySnapshot({
    conversations: [],
    conversationRuntimeById: { thread: runtime },
    conversationCompactionStatusById: {
      thread: summary === undefined ? undefined : { phase: "compacting" },
    },
    sessionCompactionEventsByConversationId: {
      thread: summary ? [{ status: "running", id: summary }] : [],
    },
  });

  it("checks both session and turn while allowing the same reply to progress", () => {
    const approved = inThread(reply);
    for (const phase of ["streaming", "overflow_recovery", "persisting"] as const) {
      expect(hasUnapprovedRestartSafetyActivity(approved, inThread({ ...reply, phase }))).toBe(false);
    }
    expect(hasUnapprovedRestartSafetyActivity(approved, inThread({ ...reply, sessionId: "s2" }))).toBe(true);
    expect(hasUnapprovedRestartSafetyActivity(approved, inThread({ ...reply, turnId: "t2" }))).toBe(true);
  });

  it("checks overlapping work independently and allows either operation to finish", () => {
    const runtime = inThread(reply);
    const summary = inThread(undefined, null);
    const both = inThread(reply, null);
    expect(hasUnapprovedRestartSafetyActivity(runtime, summary)).toBe(true);
    expect(hasUnapprovedRestartSafetyActivity(summary, runtime)).toBe(true);
    for (const single of [runtime, summary]) {
      expect(hasUnapprovedRestartSafetyActivity(single, both)).toBe(true);
      expect(hasUnapprovedRestartSafetyActivity(both, single)).toBe(false);
    }
  });

  it("distinguishes replacement summaries once running events are available", () => {
    const admission = inThread(undefined, null);
    const running = inThread(undefined, "a");
    expect(hasUnapprovedRestartSafetyActivity(admission, running)).toBe(false);
    expect(hasUnapprovedRestartSafetyActivity(running, inThread(undefined, "b"))).toBe(true);
  });

  it("detects work that started after consent", () => {
    expect(hasUnapprovedRestartSafetyActivity(snapshot("one"), snapshot("one", "two"))).toBe(true);
    expect(hasUnapprovedRestartSafetyActivity(snapshot("one"), snapshot("one"))).toBe(false);
    expect(hasUnapprovedRestartSafetyActivity(snapshot("one", "two"), snapshot("two"))).toBe(false);
  });
});
