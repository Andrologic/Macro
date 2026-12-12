import { afterEach, expect, it } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DemoArchitectStrategyPanel } from "./ArchitectStrategyPanel";
import { useAppStore } from "../../stores/useAppStore";
import { agsdlSessionKey, useAgsdlStore } from "../../stores/useAgsdlStore";
import { createExample } from "../../services/agsdl/examples";

let root: Root | undefined;
let container: HTMLDivElement | undefined;
const originalApp = useAppStore.getState();
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  useAppStore.setState(originalApp);
  useAgsdlStore.setState({ sessions: {} });
});

const mount = async () => {
  const target = { branchName: "develop", planId: "layout-test" };
  useAgsdlStore.setState({ sessions: { [agsdlSessionKey(target)]: {
    source: createExample("release"), annexes: {}, version: "v1", persistedRevision: 0,
    dirty: false, saving: false, status: "draft", history: [], future: [], reports: [], error: null,
  } } });
  useAppStore.setState({ activeArchitectPlanId: target.planId, activePlanContext: {
    id: target.planId, targetBranch: "develop", status: "draft",
  } as NonNullable<ReturnType<typeof useAppStore.getState>["activePlanContext"]>, rightPanelWidth: 320, isLeftPanelOpen: true });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root!.render(<DemoArchitectStrategyPanel />));
  return container.querySelector<HTMLButtonElement>('.agsdl-viewer-header button[aria-label="Expand view"]')!;
};

it("opens the graph in a portal modal and closes without changing the panels or document", async () => {
  const expand = await mount();
  for (const close of ["button", "escape", "backdrop"]) {
    expand.focus();
    await act(async () => expand.click());
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(container!.contains(dialog)).toBe(false);
    // The modal shows the same steps as the panel graph, never a different subset.
    const viewer = container!.querySelector('aside[data-tour-id="architect-agsdl-panel"]')!;
    const inline = viewer.querySelectorAll(".agsdl-graph-node").length;
    expect(inline).toBeGreaterThan(0);
    expect(dialog.querySelectorAll(".agsdl-graph-node")).toHaveLength(inline);
    // The inline and modal graphs each keep their own dot pattern.
    const patterns = [...document.querySelectorAll(".react-flow__background pattern")];
    expect(patterns).toHaveLength(2);
    expect(new Set(patterns.map(pattern => pattern.id)).size).toBe(2);
    expect(useAppStore.getState().rightPanelWidth).toBe(320);
    expect(useAppStore.getState().isLeftPanelOpen).toBe(true);
    act(() => {
      if (close === "button") dialog.querySelector<HTMLButtonElement>('.agsdl-viewer-header button[aria-label="Close expanded view"]')!.click();
      if (close === "escape") document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      if (close === "backdrop") dialog.parentElement!.click();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(expand);
    expect(container!.hasAttribute("inert")).toBe(false);
  }
  expect(Object.values(useAgsdlStore.getState().sessions)[0].dirty).toBe(false);
});

it("removes the expanded view and releases the background when the active plan is cleared", async () => {
  const expand = await mount();
  await act(async () => expand.click());
  expect(container!.hasAttribute("inert")).toBe(true);
  act(() => useAppStore.setState({ activeArchitectPlanId: null, activePlanContext: null }));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(container!.hasAttribute("inert")).toBe(false);
  expect(useAppStore.getState().rightPanelWidth).toBe(320);
  expect(useAppStore.getState().isLeftPanelOpen).toBe(true);
  act(() => useAppStore.setState({ activeArchitectPlanId: "layout-test", activePlanContext: {
    id: "layout-test", targetBranch: "develop", status: "draft",
  } as NonNullable<ReturnType<typeof useAppStore.getState>["activePlanContext"]> }));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it('never replaces a missing exact notification capture with the latest execution', async () => {
  const { WorkflowRunView030 } = await import('../agsdl/WorkflowRunView030');
  const { inspectionFixture030, monitorFixture030 } = await import('../../services/agsdl/runInspection030.testSupport');
  const run = inspectionFixture030(); const access = monitorFixture030(run);
  const loaded = access.getSnapshot();
  access.publish({ ...loaded, history: { kind: 'loading', retained: null } });
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
  await act(async () => root!.render(<WorkflowRunView030 bundle={{access}} target={{scope:{systemStartId:'missing',source:run.capture.source},requestId:'specific'}} />));
  expect(container.textContent).toContain('Reading…');
  await act(async () => access.publish(loaded));
  expect(container.textContent).toContain('The requested execution is not available');
  expect(container.querySelector('[aria-label="Execution history"]')).toBeNull();
  expect(access.reads).toEqual(['history','missing']);
});

it('opens the exact human occurrence from the design overlay without a previously rendered run graph', async () => {
  const { WorkflowRunView030 } = await import('../agsdl/WorkflowRunView030');
  const { inspectionFixture030, monitorFixture030, humanFixture030, ready } = await import('../../services/agsdl/runInspection030.testSupport');
  const { createHumanRequestClient030 } = await import('../../services/agsdl/humanRequests030');
  const { humanTransportDouble030, memoryDraftStorage030 } = await import('../agsdl/HumanRequests030.test-fixtures');
  const initial = inspectionFixture030(), human = humanFixture030(initial);
  const request = { ...human, occurrences: [{ workId: 'work-1', activation: { kind: 'available' as const, scope: initial.state.scope, activationId: 'activation-2' } }] };
  const run = { ...initial, state: { ...initial.state, humans: ready([request]) } };
  const access = monitorFixture030(run);
  const client = createHumanRequestClient030({ ...humanTransportDouble030(), storage: memoryDraftStorage030() });
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
  await act(async () => root!.render(<WorkflowRunView030 bundle={{ access, humanClient: client }} canvas={<div data-design>Design</div>} />));
  expect(container.querySelector('[data-design]')).not.toBeNull();
  expect(container.querySelector('[data-captured-run]')).toBeNull();
  const overlay = container.querySelector('.agsdl-human-overlay')!;
  const link = overlay.querySelector<HTMLButtonElement>('article details p button')!;
  expect(link).not.toBeNull();
  await act(async () => link.click());
  expect(container.querySelector('[data-captured-run="run-current"]')).not.toBeNull();
  expect(container.querySelector<HTMLElement>('.agsdl-runs-drawer')!.hidden).toBe(false);
  const selected = container.querySelector('section[aria-label="Run inspector"] ol button[aria-pressed="true"]');
  expect(selected).not.toBeNull();
  expect(selected?.textContent).toContain('Review');
  expect(container.textContent).toContain('Late work.');
});
