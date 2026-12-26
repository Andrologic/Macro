import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { PanelEmptyState } from './PanelEmptyState';
import { SettingsEmptyState } from './SettingsEmptyState';

describe('shared UI primitives', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('keeps panel empty states compact without losing their content', async () => {
    await act(async () => {
      root.render(
        <PanelEmptyState
          compact
          icon="strategy"
          title="No strategy yet"
          description="Select a plan to get started."
          action={<button type="button">Select a plan</button>}
        />,
      );
    });

    const state = container.querySelector('[data-empty-state="panel"]');
    expect(state).not.toBeNull();
    expect(state?.textContent).toContain('No strategy yet');
    expect(state?.textContent).toContain('Select a plan to get started.');
    expect(state?.querySelector('button')?.textContent).toBe('Select a plan');
    expect(state?.className).toContain('py-6');
  });

  it('supports plain and card settings empty states', async () => {
    await act(async () => {
      root.render(
        <SettingsEmptyState
          variant="plain"
          title="No providers"
          description="Add a provider before configuring models."
        />,
      );
    });

    const state = container.querySelector('[data-empty-state="settings"]');
    expect(state?.textContent).toContain('No providers');
    expect(state?.textContent).toContain('Add a provider before configuring models.');
    expect(state?.className).not.toContain('border-dashed');
  });
});
