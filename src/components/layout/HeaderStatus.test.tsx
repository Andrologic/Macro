import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useNotificationCenterStore } from '../../stores/useNotificationCenterStore';
import { installReactI18nextMock } from '../../test-utils/reactI18nextMock';

describe('HeaderStatus', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    installReactI18nextMock();
    mock.module('../updates/UpdateStatusButton', () => ({
      UpdateStatusButton: () => <button type="button">Update available</button>,
    }));

    useNotificationCenterStore.setState({ items: [], isCenterOpen: false });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useNotificationCenterStore.setState({ items: [], isCenterOpen: false });
    mock.restore();
  });

  it('shows the update and notification controls side by side', async () => {
    const { HeaderStatus } = await import('./HeaderStatus');
    await act(async () => root.render(<HeaderStatus />));

    const controls = container.querySelectorAll('button');
    expect(Array.from(controls, (control) => control.getAttribute('aria-label') ?? control.textContent))
      .toEqual(['Update available', 'Notifications']);
  });

  it('opens the notification dialog from its accessible control and marks items read', async () => {
    useNotificationCenterStore.setState({
      items: [{
        id: 'notice',
        level: 'info',
        variant: 'informational',
        title: 'Background work finished',
        createdAt: new Date().toISOString(),
        readAt: null,
      }],
    });
    const { HeaderStatus } = await import('./HeaderStatus');
    await act(async () => root.render(<HeaderStatus />));

    const button = container.querySelector<HTMLButtonElement>('button[data-tour-id="notification-center"]')!;
    expect(button.getAttribute('aria-label')).toBe('Notifications');
    expect(button.title).toBe('Notifications');
    expect(button.getAttribute('aria-haspopup')).toBe('dialog');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.querySelector('.bg-primary')).not.toBeNull();

    await act(async () => button.click());

    const dialog = document.getElementById(button.getAttribute('aria-controls')!);
    expect(dialog?.getAttribute('role')).toBe('dialog');
    expect(dialog?.textContent).toContain('Background work finished');
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(useNotificationCenterStore.getState().items[0]?.readAt).not.toBeNull();
    expect(button.querySelector('.bg-primary')).toBeNull();

    dialog!.querySelector('button')!.focus();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });

    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(document.getElementById(dialog!.id)).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('preserves outside focus when dismissed by Escape or an outside click', async () => {
    const { HeaderStatus } = await import('./HeaderStatus');
    await act(async () => root.render(<HeaderStatus />));
    const bell = container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!;
    const outside = container.querySelector('button')!;

    for (const event of [
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      new MouseEvent('mousedown', { bubbles: true }),
    ]) {
      await act(async () => bell.click());
      expect(bell.getAttribute('aria-expanded')).toBe('true');
      outside.focus();
      await act(async () => {
        outside.dispatchEvent(event);
      });
      expect(bell.getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(outside);
    }
  });
});
