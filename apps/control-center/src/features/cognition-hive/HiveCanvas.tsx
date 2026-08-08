import { useEffect, useRef, useState } from 'react';
import type { HiveCell, HiveEdge } from '@sapilume/core/control-center-contract';
import space from '../cognition-space/cognition-space.module.css';
import { HIVE_HEX_RADIUS, hivePosition, type HivePan, type HiveViewport } from './hive-viewport';

function hex(context: CanvasRenderingContext2D, x: number, y: number, radius: number) {
  context.beginPath();
  for (let index = 0; index < 6; index += 1) {
    const angle = Math.PI / 180 * (60 * index - 30);
    const nextX = x + radius * Math.cos(angle);
    const nextY = y + radius * Math.sin(angle);
    if (index === 0) context.moveTo(nextX, nextY); else context.lineTo(nextX, nextY);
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
    const radians = Math.PI / 180 * (angle + offset);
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
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  // Do not report a synthetic 760×520 viewport. The tile cache is keyed by
  // this value, so the first request must use ResizeObserver's real canvas
  // dimensions rather than a key that immediately becomes stale.
  const [size, setSize] = useState<HiveViewport | null>(null);
  const drag = useRef<{ x: number; y: number; pan: HivePan } | null>(null);

  useEffect(() => {
    const element = canvas.current;
    if (element === null) return;
    const observer = new ResizeObserver(([entry]) => setSize({
      width: Math.max(1, Math.floor(entry!.contentRect.width)),
      height: Math.max(1, Math.floor(entry!.contentRect.height)),
    }));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (size !== null) onViewportChange(size);
  }, [onViewportChange, size]);

  useEffect(() => {
    const element = canvas.current;
    if (element === null || size === null) return;
    const ratio = window.devicePixelRatio || 1;
    element.width = Math.floor(size.width * ratio);
    element.height = Math.floor(size.height * ratio);
    const context = element.getContext('2d');
    if (context === null) return;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, size.width, size.height);
    const byId = new Map(cells.map((cell) => [cell.cognitionId, cell]));
    context.strokeStyle = 'color-mix(in srgb, #665c4c 44%, transparent)';
    context.lineWidth = Math.max(2, 3 * scale);
    for (const edge of edges) {
      const from = byId.get(edge.cognitionId);
      if (from === undefined) continue;
      const fallback = edge.relatedAxialQ === undefined || edge.relatedAxialR === undefined
        ? []
        : [{ axialQ: from.axialQ, axialR: from.axialR }, { axialQ: edge.relatedAxialQ, axialR: edge.relatedAxialR }];
      const path = edge.path ?? fallback;
      for (let index = 1; index < path.length; index += 1) {
        const boundary = sharedBoundary(path[index - 1]!, path[index]!, scale, pan);
        if (boundary === null) continue;
        context.beginPath();
        context.moveTo(boundary[0]!.x, boundary[0]!.y);
        context.lineTo(boundary[1]!.x, boundary[1]!.y);
        context.stroke();
      }
    }
    for (const cell of cells) {
      const position = hivePosition(cell, scale, pan);
      const radius = HIVE_HEX_RADIUS * scale;
      if (position.x < -radius || position.y < -radius || position.x > size.width + radius || position.y > size.height + radius) continue;
      hex(context, position.x, position.y, radius);
      context.fillStyle = cell.cognitionId === selectedId ? '#c79036' : '#f4dca8';
      context.fill();
      context.strokeStyle = '#665c4c';
      context.stroke();
      if (scale >= 0.72) {
        context.fillStyle = '#2e271e';
        context.font = `${Math.max(10, 11 * scale)}px system-ui`;
        context.textAlign = 'center';
        context.fillText(cell.title.slice(0, 20), position.x, position.y + 4 * scale, radius * 1.55);
      }
    }
  }, [cells, edges, pan, scale, selectedId, size]);

  const selectAt = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const candidate = cells
      .map((cell) => ({ cell, position: hivePosition(cell, scale, pan) }))
      .filter(({ position }) => Math.hypot(position.x - x, position.y - y) <= HIVE_HEX_RADIUS * scale)
      .sort((left, right) => left.cell.cognitionId.localeCompare(right.cell.cognitionId))[0];
    if (candidate !== undefined) onSelect(candidate.cell.cognitionId, event.currentTarget);
  };

  return (
    <canvas
      ref={canvas}
      className={space.hiveCanvas}
      aria-label={ariaLabel}
      aria-busy={busy}
      onWheel={(event) => {
        if (!event.ctrlKey && !event.metaKey) return;
        event.preventDefault();
        onZoom(event.deltaY < 0 ? 0.12 : -0.12);
      }}
      onPointerDown={(event) => {
        drag.current = { x: event.clientX, y: event.clientY, pan };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (drag.current === null) return;
        onPan({ x: drag.current.pan.x + event.clientX - drag.current.x, y: drag.current.pan.y + event.clientY - drag.current.y });
      }}
      onPointerUp={(event) => {
        const moved = drag.current !== null && Math.hypot(event.clientX - drag.current.x, event.clientY - drag.current.y) > 5;
        drag.current = null;
        event.currentTarget.releasePointerCapture(event.pointerId);
        if (!moved) selectAt(event);
      }}
    />
  );
}
