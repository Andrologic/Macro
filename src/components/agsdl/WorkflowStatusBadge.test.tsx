import { afterEach, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { NativeCardActivation, NativeCardState } from '../../services/agsdl/executionView';
import { WorkflowStatusBadge } from './WorkflowStatusBadge';

let root: Root | undefined;
let host: HTMLDivElement;
afterEach(() => { act(() => root?.unmount()); host?.remove(); });
const native = (state: NativeCardState): NativeCardActivation => ({ state, activations: [] });
async function render(activity?: NativeCardActivation) {
  if (!root || !host?.isConnected) {
    host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  }
  await act(async () => root!.render(<WorkflowStatusBadge
    native={activity}
  />));
  return host.querySelector('[data-task-status-indicator-state]')?.getAttribute('data-task-status-indicator-state');
}

it('uses the shared task badges for native steps one by one', async () => {
  for (const [activity, expected] of Object.entries({ queued: 'idle_prompt', active: 'running', completed: 'completed', failed: 'failed', approval: 'awaiting_response' })) {
    expect(await render(native(activity as NativeCardState))).toBe(expected);
  }
});

it('keeps approvals, failures, Stop and uncertainty distinct', async () => {
  expect(await render(native('approval'))).toBe('awaiting_response');
  expect(await render(native('failed'))).toBe('failed');
  for (const state of ['uncertain', 'stopRequested', 'stopped'] as const) {
    expect(await render(native(state))).toBeUndefined();
    expect(host.querySelector('[role="img"]')?.className).toContain(`agsdl-native-status-${state}`);
    expect(host.querySelector('[role="img"]')?.getAttribute('aria-label')).toBeTruthy();
  }
  expect(await render({ ...native('completed'), partial: true })).toBeUndefined();
  expect(host.querySelector('[role="img"]')?.className).toContain('agsdl-native-status-partial');
});

it('does not invent a status for an unexecuted card', async () => {
  expect(await render()).toBeUndefined();
  expect(host.querySelector('[role="img"]')).toBeNull();
});

it('preserves repeated observed activations without collapsing their different outcomes', async () => {
  await render();
  await act(async () => root!.render(<WorkflowStatusBadge occurrences={[
    { activationId: 'visit-one', state: 'completed' }, { activationId: 'visit-two', state: 'active' },
  ]} />));
  expect(host.textContent).toBe('2');
  expect(host.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('2 visits');
  expect(host.querySelector('[data-task-status-indicator-state]')).toBeNull();
});

it('shows the observed status when a step has one activation', async () => {
  await render();
  await act(async () => root!.render(<WorkflowStatusBadge occurrences={[{activationId:'one',state:'active'}]} />));
  expect(host.querySelector('[data-task-status-indicator-state]')?.getAttribute('data-task-status-indicator-state')).toBe('running');
});
