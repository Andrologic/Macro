/**
 * Virtual List Hook
 *
 * Wrapper around @tanstack/react-virtual for common virtualization patterns.
 * Provides simplified API for virtualizing lists with variable or fixed heights.
 */

import { useRef, useCallback, useLayoutEffect, useMemo } from "react";
import {
  useVirtualizer,
  type VirtualItem,
  type Virtualizer,
  type VirtualizerOptions,
} from "@tanstack/react-virtual";

type ScrollPositionAdjustmentControl = (
  item: VirtualItem,
  delta: number,
  instance: Virtualizer<HTMLDivElement, Element>,
) => boolean;

export interface VirtualListPosition {
  offset: number;
  measurements: VirtualItem[];
}

export interface UseVirtualListOptions<T> {
  /** Restore a temporarily unmounted list with the same content. */
  initialPosition?: VirtualListPosition;
  /** Keep the first visible keyed row in place across insertions and reordering. */
  preserveVisibleRow?: boolean;
  /** Items to virtualize */
  items: T[];
  /** Optional stable key extractor for items */
  getItemKey?: (item: T, index: number) => React.Key;
  /** Optional external scroll container ref */
  parentRef?: React.RefObject<HTMLDivElement | null>;
  /** Estimated height of each item in pixels */
  estimateSize: number | ((index: number) => number);
  /** Number of items to render outside of visible area */
  overscan?: number;
  /** Whether items have variable heights */
  dynamicHeight?: boolean;
  /** Gap between items in pixels */
  gap?: number;
  /** Optional control over TanStack Virtual scroll corrections on row resize */
  shouldAdjustScrollPositionOnItemSizeChange?: ScrollPositionAdjustmentControl;
}

export interface UseVirtualListResult<T> {
  capturePosition: () => VirtualListPosition;
  /** Ref to attach to the scrollable container */
  parentRef: React.RefObject<HTMLDivElement | null>;
  /** Virtual items to render */
  virtualItems: Array<{
    index: number;
    key: React.Key;
    size: number;
    start: number;
    item: T;
  }>;
  /** Total height of all items */
  totalSize: number;
  /** Scroll to a specific index */
  scrollToIndex: (index: number, options?: { align?: "start" | "center" | "end" | "auto" }) => void;
  /** Scroll to the end of the list */
  scrollToEnd: () => void;
  /** Measure element for dynamic heights */
  measureElement: (el: HTMLElement | null) => void;
}

/**
 * Hook for virtualizing a list of items
 */
export function useVirtualList<T>({
  items,
  initialPosition,
  preserveVisibleRow,
  getItemKey,
  parentRef: externalParentRef,
  estimateSize,
  overscan = 5,
  dynamicHeight = false,
  gap = 0,
  shouldAdjustScrollPositionOnItemSizeChange,
}: UseVirtualListOptions<T>): UseVirtualListResult<T> {
  const internalParentRef = useRef<HTMLDivElement>(null);
  const parentRef = externalParentRef ?? internalParentRef;
  const getKeyByIndex = useMemo(
    () => getItemKey ? (index: number) => getItemKey(items[index]!, index) : undefined,
    [getItemKey, items]
  );

  const virtualizerOptions: Partial<VirtualizerOptions<HTMLDivElement, Element>> = {
    count: items.length,
    getScrollElement: () => parentRef.current,
    estimateSize: typeof estimateSize === "number" ? () => estimateSize : estimateSize,
    initialOffset: initialPosition?.offset ?? 0,
    initialMeasurementsCache: initialPosition?.measurements ?? [],
    getItemKey: getKeyByIndex,
    overscan,
    gap,
  };

  const virtualizer = useVirtualizer(virtualizerOptions as VirtualizerOptions<HTMLDivElement, Element>);
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange =
    shouldAdjustScrollPositionOnItemSizeChange;

  const anchor = useRef<{ key: React.Key; index: number; inset: number; offset: number } | null>(null);
  const rememberRow = useCallback(() => {
    const offset = parentRef.current?.scrollTop ?? 0;
    // A scroll event caused by our own correction can arrive after more rows
    // have been measured. Keep the original anchor until the user moves.
    if (offset === anchor.current?.offset) return;
    const row = offset > 0 ? virtualizer.getVirtualItemForOffset(offset) : null;
    anchor.current = row ? { key: row.key, index: row.index, inset: offset - row.start, offset } : null;
  }, [parentRef, virtualizer]);

  useLayoutEffect(() => {
    const parent = parentRef.current;
    if (!preserveVisibleRow || !parent) return;
    parent.addEventListener("scroll", rememberRow, { passive: true });
    return () => parent.removeEventListener("scroll", rememberRow);
  }, [parentRef, preserveVisibleRow, rememberRow]);

  useLayoutEffect(() => {
    const parent = parentRef.current;
    if (!preserveVisibleRow || !parent || !getItemKey) return;
    const previous = anchor.current;
    if (previous && parent.scrollTop > 0) {
      const current = items[previous.index];
      const index = current && getItemKey(current, previous.index) === previous.key
        ? previous.index
        : items.findIndex((item, i) => getItemKey(item, i) === previous.key);
      if (index >= 0 && (index !== previous.index || parent.scrollTop === previous.offset)) {
        // A large insertion can move the anchor beyond the mounted window.
        // Reconcile again when refs replace estimates with measured heights.
        virtualizer.getTotalSize();
        const offset = virtualizer.measurementsCache[index].start + previous.inset;
        if (Math.abs(parent.scrollTop - offset) > 0.5) parent.scrollTop = offset;
        if (Math.abs(parent.scrollTop - offset) <= 0.5) {
          anchor.current = { ...previous, index, offset: parent.scrollTop };
          return;
        }
      }
      anchor.current = null;
    }
    rememberRow();
  });

  const capturePosition = useCallback(() => ({
    offset: parentRef.current?.scrollTop ?? 0,
    measurements: virtualizer.takeSnapshot(),
  }), [parentRef, virtualizer]);

  const virtualItems = virtualizer.getVirtualItems().map((virtualItem) => ({
    index: virtualItem.index,
    key: virtualItem.key,
    size: virtualItem.size,
    start: virtualItem.start,
    item: items[virtualItem.index],
  }));

  const scrollToIndex = useCallback(
    (index: number, options?: { align?: "start" | "center" | "end" | "auto" }) => {
      virtualizer.scrollToIndex(index, options);
    },
    [virtualizer]
  );

  const scrollToEnd = useCallback(() => {
    virtualizer.scrollToIndex(items.length - 1, { align: "end" });
  }, [virtualizer, items.length]);

  const measureElement = useCallback(
    (el: HTMLElement | null) => {
      if (dynamicHeight && el) {
        virtualizer.measureElement(el);
      }
    },
    [virtualizer, dynamicHeight]
  );

  return {
    capturePosition,
    parentRef,
    virtualItems,
    totalSize: virtualizer.getTotalSize(),
    scrollToIndex,
    scrollToEnd,
    measureElement,
  };
}

/**
 * Hook specifically for chat messages with auto-scroll to bottom
 */
export function useVirtualMessages<T>(
  messages: T[],
  options: Omit<UseVirtualListOptions<T>, "items"> = { estimateSize: 100 }
) {
  const result = useVirtualList({
    items: messages,
    initialPosition: options.initialPosition,
    preserveVisibleRow: options.preserveVisibleRow,
    getItemKey: options.getItemKey,
    parentRef: options.parentRef,
    estimateSize: options.estimateSize ?? 100,
    overscan: options.overscan ?? 5,
    dynamicHeight: options.dynamicHeight ?? true,
    gap: options.gap ?? 16,
    shouldAdjustScrollPositionOnItemSizeChange:
      options.shouldAdjustScrollPositionOnItemSizeChange,
  });

  return result;
}
