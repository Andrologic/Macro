import { afterEach, describe, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Tabs, TabsList, TabsTrigger } from './Tabs';

describe('Tabs keyboard navigation', () => {
  let container: HTMLDivElement;
  let root: Root;

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  for (const [orientation, previous, next, ignored] of [
    [undefined, 'ArrowLeft', 'ArrowRight', ['ArrowUp', 'ArrowDown']],
    ['vertical', 'ArrowUp', 'ArrowDown', ['ArrowLeft', 'ArrowRight']],
  ] as const) {
    it(`respects the ${orientation ?? 'default horizontal'} axis and supports Home and End`, () => {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      act(() => {
        root.render(
          <Tabs defaultValue="b">
            <TabsList aria-orientation={orientation}>
              <TabsTrigger value="a">A</TabsTrigger>
              <TabsTrigger value="b">B</TabsTrigger>
              <TabsTrigger value="c">C</TabsTrigger>
            </TabsList>
          </Tabs>
        );
      });

      const tabs = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
      tabs[1].focus();
      const press = (key: string, index: number, handled: boolean) => {
        const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
        act(() => {
          document.activeElement?.dispatchEvent(event);
        });
        expect(event.defaultPrevented).toBe(handled);
        expect(document.activeElement).toBe(tabs[index]);
        expect(tabs[index].getAttribute('aria-selected')).toBe('true');
      };

      for (const key of ignored) press(key, 1, false);
      press(next, 2, true);
      press(previous, 1, true);
      press('Home', 0, true);
      press('End', 2, true);
    });
  }
});
