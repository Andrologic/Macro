import { expect,it } from "bun:test";
import { appendProjection,executionProfileForContract,nativeRunState } from "./executionView";

import type { PublicProjection,PublicSnapshot,Sequence,SourceRevision,SystemStartId } from "../agsdlExecution/contracts";

it('selects the profile from the explicit document contract', () => {
  expect(executionProfileForContract('agsdl-0.2.0')).toBeUndefined();
  expect(executionProfileForContract('agsdl-0.3.0')).toBe('macro-agsdl-030-v1');
  expect(executionProfileForContract('agsdl-0.1.0')).toBeUndefined();
  expect(executionProfileForContract(undefined)).toBeUndefined();
});
const source = { owner: { projectId: "p", planId: "plan", branch: "work" }, revision: "1", sourceSha256: "a".repeat(64) } as SourceRevision;
const snapshot = { systemStartId: "run", source } as PublicSnapshot;
const page = (overrides: Partial<PublicProjection> = {}): PublicProjection => ({ systemStartId: "run" as SystemStartId, source, cursor: "9007199254740993" as Sequence, agents: [], activations: [], nextPage: { cursor: "9007199254740993" as Sequence, offset: 64 }, systemStop: { kind: "none" }, ...overrides });
it("merges only one cursor's exact continuation and refuses foreign or duplicate pages", () => {
  const first = page(); const second = page({ nextPage: null });
  expect(appendProjection(first, second, snapshot).cursor).toBe(first.cursor);
  for (const value of [page({ cursor: "9007199254740994" as Sequence, nextPage: null }), page({ source: { ...source, revision: "2" } }), page({ nextPage: { cursor: first.cursor, offset: 192 } })]) expect(() => appendProjection(first, value, snapshot)).toThrow();
  const agent = { agentInstanceId: "instance" as import("../agsdlExecution/contracts").AgentInstanceId, agentName: "helper" };
  expect(() => appendProjection(page({ agents: [agent] }), page({ agents: [agent], nextPage: null }), snapshot)).toThrow();
});

it('keeps failed or uncertain runs distinct from their completed steps using native totals', () => {
  const run = { systemStop: { kind: 'none' }, counts: { active: '0', queued: '0', uncertain: '0', completed: '4', failed: '1', stopped: '0' } } as import('../../types/generated/ipc').PublicRunSummary;
  expect(nativeRunState(run)).toBe('failed');
  expect(nativeRunState({ ...run, counts: { ...run.counts, active: '1' } })).toBe('active');
  expect(nativeRunState({ ...run, counts: { ...run.counts, uncertain: '9007199254740993' } })).toBe('uncertain');
  expect(nativeRunState({ ...run, systemStop: { kind: 'confirmed', requestId: 'stop' } })).toBe('stopped');
  expect(nativeRunState({ ...run, counts: { ...run.counts, failed: '0' } })).toBe('completed');
});
