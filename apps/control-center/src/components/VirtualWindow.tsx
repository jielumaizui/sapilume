import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';

/** Fixed-height local window; keeps Sources and Workshop DOM bounded without a dependency. */
export function VirtualWindow<T>({
  items,
  rowHeight,
  viewportHeight,
  overscan = 4,
  itemKey,
  renderRow,
}: {
  items: readonly T[];
  rowHeight: number;
  viewportHeight: number;
  overscan?: number;
  itemKey: (item: T, index: number) => string;
  renderRow: (item: T, index: number) => ReactNode;
}) {
  const [scrollTop, setScrollTop] = useState(0);
  const window = useMemo(() => {
    const start = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
    const end = Math.min(items.length, Math.ceil((scrollTop + viewportHeight) / rowHeight) + overscan);
    return { start, end };
  }, [items.length, overscan, rowHeight, scrollTop, viewportHeight]);
  const style = { height: items.length * rowHeight, position: 'relative' } as const;
  return (
    <div
      style={{ overflow: 'auto', maxHeight: viewportHeight }}
      onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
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
          return <div key={itemKey(item, index)} style={rowStyle}>{renderRow(item, index)}</div>;
        })}
      </div>
    </div>
  );
}
