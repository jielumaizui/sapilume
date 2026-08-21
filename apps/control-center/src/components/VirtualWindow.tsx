import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';

export interface VirtualItemFocusProps {
  readonly tabIndex: 0 | -1;
  readonly onFocus: () => void;
  readonly 'data-virtual-index': number;
}

export function virtualNavigationIndex(key: string, current: number, itemCount: number, pageSize: number): number | null {
  if (itemCount === 0) return null;
  const last = itemCount - 1;
  switch (key) {
    case 'ArrowDown':
      return Math.min(last, current + 1);
    case 'ArrowUp':
      return Math.max(0, current - 1);
    case 'PageDown':
      return Math.min(last, current + pageSize);
    case 'PageUp':
      return Math.max(0, current - pageSize);
    case 'Home':
      return 0;
    case 'End':
      return last;
    default:
      return null;
  }
}

/** Fixed-height local window; keeps Sources and Workshop DOM bounded without a dependency. */
export function VirtualWindow<T>({
  items,
  rowHeight,
  viewportHeight,
  overscan = 4,
  itemKey,
  renderRow,
  ariaLabel = 'Virtualized list',
  totalCount = items.length,
  loadToIndex,
}: {
  items: readonly T[];
  rowHeight: number;
  viewportHeight: number;
  overscan?: number;
  itemKey: (item: T, index: number) => string;
  renderRow: (item: T, index: number, focus: VirtualItemFocusProps) => ReactNode;
  ariaLabel?: string;
  totalCount?: number;
  loadToIndex?: (index: number) => Promise<boolean>;
}) {
  const [scrollTop, setScrollTop] = useState(0);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [pending, setPending] = useState<{ index: number; focus: boolean } | null>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const focusRequested = useRef(false);
  const id = useId();
  const window = useMemo(() => {
    const start = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
    const end = Math.min(items.length, Math.ceil((scrollTop + viewportHeight) / rowHeight) + overscan);
    return { start, end };
  }, [items.length, overscan, rowHeight, scrollTop, viewportHeight]);
  const style = { height: items.length * rowHeight, position: 'relative' } as const;
  const focusIndex = useCallback(
    (index: number) => {
      focusRequested.current = true;
      setFocusedIndex(index);
      const viewport = viewportRef.current;
      if (viewport === null) return;
      const top = index * rowHeight;
      const bottom = top + rowHeight;
      if (top < viewport.scrollTop) viewport.scrollTop = top;
      else if (bottom > viewport.scrollTop + viewportHeight) {
        viewport.scrollTop = bottom - viewportHeight;
      }
    },
    [rowHeight, viewportHeight],
  );
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = virtualNavigationIndex(event.key, focusedIndex, totalCount, Math.max(1, Math.floor(viewportHeight / rowHeight)));
    if (next === null) return;
    event.preventDefault();
    if (next < items.length) {
      focusIndex(next);
      return;
    }
    if (loadToIndex === undefined || pending !== null) return;
    setPending({ index: next, focus: true });
    void loadToIndex(next).then((loaded) => {
      if (!loaded) setPending(null);
    });
  };
  useEffect(() => {
    if (items.length === 0) return;
    const index = Math.min(focusedIndex, items.length - 1);
    if (index !== focusedIndex) {
      focusRequested.current = true;
      setFocusedIndex(index);
      return;
    }
    if (!focusRequested.current) return;
    if (index < window.start || index >= window.end) return;
    globalThis.requestAnimationFrame?.(() => {
      const row = viewportRef.current?.querySelector<HTMLElement>(`[data-virtual-index="${index}"]`);
      if (row === undefined || row === null) return;
      row.focus();
      focusRequested.current = false;
    });
  }, [focusedIndex, items.length, window.end, window.start]);
  useEffect(() => {
    if (pending === null || pending.index >= items.length) return;
    if (pending.focus) focusIndex(pending.index);
    setPending(null);
  }, [focusIndex, items.length, pending]);
  return (
    <div
      ref={viewportRef}
      role="list"
      aria-label={ariaLabel}
      aria-busy={pending !== null}
      style={{ overflow: 'auto', maxHeight: viewportHeight }}
      onScroll={(event) => {
        const nextScrollTop = event.currentTarget.scrollTop;
        setScrollTop(nextScrollTop);
        const nearLoadedEnd = nextScrollTop + viewportHeight >= Math.max(0, items.length * rowHeight - overscan * rowHeight);
        if (!nearLoadedEnd || items.length >= totalCount || loadToIndex === undefined || pending !== null) return;
        setPending({ index: items.length, focus: false });
        void loadToIndex(items.length).then((loaded) => {
          if (!loaded) setPending(null);
        });
      }}
      onKeyDown={onKeyDown}
    >
      <div style={style}>
        {items.slice(window.start, window.end).map((item, offset) => {
          const index = window.start + offset;
          const rowStyle: CSSProperties = {
            position: 'absolute',
            top: index * rowHeight,
            left: 0,
            right: 0,
            height: rowHeight,
          };
          return (
            <div id={`${id}-row-${index}`} key={itemKey(item, index)} role="listitem" aria-posinset={index + 1} aria-setsize={totalCount} style={rowStyle}>
              {renderRow(item, index, {
                tabIndex: index === focusedIndex ? 0 : -1,
                onFocus: () => setFocusedIndex(index),
                'data-virtual-index': index,
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}
