import type { HiveCell, HiveEdge } from '@sapilume/core/control-center/hive-contract';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ResolvedTheme } from '../../preferences/ui-preferences';
import space from '../cognition-space/cognition-space.module.css';
import { hiveCellAt, hiveHexVertices } from './hive-geometry';
import { HIVE_HEX_RADIUS, type HivePan, type HiveViewport, hiveHexScreenExtents, hivePosition } from './hive-viewport';

function hex(context: CanvasRenderingContext2D, x: number, y: number, radius: number) {
  context.beginPath();
  for (const [index, vertex] of hiveHexVertices({ x, y }, radius).entries()) {
    if (index === 0) context.moveTo(vertex.x, vertex.y);
    else context.lineTo(vertex.x, vertex.y);
  }
  context.closePath();
}

const BOUNDARY_ANGLE_BY_STEP: Readonly<Record<string, number>> = {
  '1,0': 0,
  '0,1': 60,
  '-1,1': 120,
  '-1,0': 180,
  '0,-1': 240,
  '1,-1': 300,
};

function sharedBoundary(
  from: { axialQ: number; axialR: number },
  to: { axialQ: number; axialR: number },
  scale: number,
  pan: HivePan,
): readonly HivePan[] | null {
  const angle = BOUNDARY_ANGLE_BY_STEP[`${to.axialQ - from.axialQ},${to.axialR - from.axialR}`];
  if (angle === undefined) return null;
  const center = hivePosition(from, scale, pan);
  const radius = HIVE_HEX_RADIUS * scale;
  return [-30, 30].map((offset) => {
    const radians = (Math.PI / 180) * (angle + offset);
    return { x: center.x + radius * Math.cos(radians), y: center.y + radius * Math.sin(radians) };
  });
}

export function HiveCanvas({
  cells,
  edges,
  scale,
  pan,
  selectedId,
  ariaLabel,
  busy,
  onPan,
  onZoom,
  onSelect,
  onViewportChange,
  theme,
}: {
  readonly cells: readonly HiveCell[];
  readonly edges: readonly HiveEdge[];
  readonly scale: number;
  readonly pan: HivePan;
  readonly selectedId: string | null;
  readonly ariaLabel: string;
  /** Exposes real tile readiness to assistive technology. */
  readonly busy: boolean;
  onPan(next: HivePan): void;
  onZoom(delta: number): void;
  onSelect(cognitionId: string, target: HTMLElement): void;
  onViewportChange(next: HiveViewport): void;
  readonly theme: ResolvedTheme;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  // Do not report a synthetic 760×520 viewport. The tile cache is keyed by
  // this value, so the first request must use ResizeObserver's real canvas
  // dimensions rather than a key that immediately becomes stale.
  const [size, setSize] = useState<HiveViewport | null>(null);
  const drag = useRef<{ pointerId: number; x: number; y: number; pan: HivePan } | null>(null);

  useEffect(() => {
    const element = canvas.current;
    if (element === null) return;
    const observer = new ResizeObserver(([entry]) =>
      setSize({
        width: Math.max(1, Math.floor(entry!.contentRect.width)),
        height: Math.max(1, Math.floor(entry!.contentRect.height)),
      }),
    );
    observer.observe(element);
    return () => {
      drag.current = null;
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    const element = canvas.current;
    if (element === null) return;
    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      onZoom(event.deltaY < 0 ? 0.12 : -0.12);
    };
    element.addEventListener('wheel', handleWheel, { passive: false });
    return () => element.removeEventListener('wheel', handleWheel);
  }, [onZoom]);

  useEffect(() => {
    if (size !== null) onViewportChange(size);
  }, [onViewportChange, size]);

  useLayoutEffect(() => {
    const element = canvas.current;
    if (element === null || size === null) return;
    const ratio = window.devicePixelRatio || 1;
    element.width = Math.floor(size.width * ratio);
    element.height = Math.floor(size.height * ratio);
    const context = element.getContext('2d');
    if (context === null) return;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, size.width, size.height);
    const palette =
      theme === 'moon'
        ? {
            surface: '#142630',
            surfaceFocus: '#24383c',
            line: '#435b66',
            ink: '#edf0e6',
            honey: '#c9963e',
            honeyLight: '#edce78',
          }
        : {
            surface: '#fbf8ef',
            surfaceFocus: '#f7edcf',
            line: '#b8af9a',
            ink: '#292d27',
            honey: '#d9a740',
            honeyLight: '#f4d884',
          };
    context.strokeStyle = palette.honeyLight;
    context.lineWidth = Math.max(2.2, 3.4 * scale);
    for (const edge of edges) {
      if (edge.path === undefined) continue;
      const path = edge.path;
      for (let index = 1; index < path.length; index += 1) {
        const boundary = sharedBoundary(path[index - 1]!, path[index]!, scale, pan);
        context.beginPath();
        if (boundary === null) {
          const fromPoint = hivePosition(path[index - 1]!, scale, pan);
          const toPoint = hivePosition(path[index]!, scale, pan);
          context.moveTo(fromPoint.x, fromPoint.y);
          context.lineTo(toPoint.x, toPoint.y);
        } else {
          context.moveTo(boundary[0]!.x, boundary[0]!.y);
          context.lineTo(boundary[1]!.x, boundary[1]!.y);
        }
        context.stroke();
      }
    }
    const hexExtents = hiveHexScreenExtents(scale);
    for (const cell of cells) {
      const position = hivePosition(cell, scale, pan);
      const radius = HIVE_HEX_RADIUS * scale;
      if (position.x < -hexExtents.x || position.y < -hexExtents.y || position.x > size.width + hexExtents.x || position.y > size.height + hexExtents.y)
        continue;
      hex(context, position.x, position.y, radius);
      const selected = cell.cognitionId === selectedId;
      context.fillStyle = selected ? palette.surfaceFocus : palette.surface;
      context.fill();
      context.strokeStyle = selected ? palette.honeyLight : palette.line;
      context.lineWidth = selected ? Math.max(1.8, 2.2 * scale) : Math.max(0.9, 1.05 * scale);
      context.stroke();
      context.beginPath();
      context.ellipse(position.x, position.y + radius * 0.38, radius * 0.22, Math.max(2, radius * 0.055), 0, 0, Math.PI * 2);
      context.fillStyle = selected ? palette.honeyLight : palette.honey;
      context.fill();
      if (scale >= 0.72) {
        context.fillStyle = palette.ink;
        context.font = `600 ${Math.max(9, 10.5 * scale)}px system-ui`;
        context.textAlign = 'center';
        context.fillText(cell.title.slice(0, 18), position.x, position.y + 1 * scale, radius * 1.48);
      }
    }
  }, [cells, edges, pan, scale, selectedId, size, theme]);

  const selectAt = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const candidate = hiveCellAt(cells, { x, y }, scale, pan);
    if (candidate !== undefined) onSelect(candidate.cognitionId, event.currentTarget);
  };

  const takeActiveDrag = (pointerId: number) => {
    if (drag.current?.pointerId !== pointerId) return null;
    const active = drag.current;
    drag.current = null;
    return active;
  };

  const releaseActiveCapture = (element: HTMLCanvasElement, pointerId: number) => {
    if (element.hasPointerCapture(pointerId)) element.releasePointerCapture(pointerId);
  };

  return (
    <canvas
      ref={canvas}
      className={space.hiveCanvas}
      aria-label={ariaLabel}
      aria-busy={busy}
      onPointerDown={(event) => {
        if (drag.current !== null) return;
        drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, pan };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (drag.current?.pointerId !== event.pointerId) return;
        onPan({
          x: drag.current.pan.x + event.clientX - drag.current.x,
          y: drag.current.pan.y + event.clientY - drag.current.y,
        });
      }}
      onPointerUp={(event) => {
        const active = takeActiveDrag(event.pointerId);
        if (active === null) return;
        const moved = Math.hypot(event.clientX - active.x, event.clientY - active.y) > 5;
        releaseActiveCapture(event.currentTarget, event.pointerId);
        if (!moved) selectAt(event);
      }}
      onPointerCancel={(event) => {
        if (takeActiveDrag(event.pointerId) === null) return;
        releaseActiveCapture(event.currentTarget, event.pointerId);
      }}
      onLostPointerCapture={(event) => {
        takeActiveDrag(event.pointerId);
      }}
    />
  );
}
