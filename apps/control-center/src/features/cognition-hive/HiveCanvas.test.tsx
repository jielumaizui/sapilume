// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { HiveCanvas } from './HiveCanvas';
import type { HivePan } from './hive-viewport';

function pointer(target: Element, type: string, pointerId: number, clientX: number, clientY: number): void {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    pointerId: { value: pointerId },
    clientX: { value: clientX },
    clientY: { value: clientY },
  });
  target.dispatchEvent(event);
}

describe('HiveCanvas pointer ownership', () => {
  let container: HTMLDivElement;
  let root: Root;
  let onPan: Mock<(next: HivePan) => void>;
  let onZoom: Mock<(delta: number) => void>;
  let captures: Set<number>;
  let canvas: HTMLCanvasElement;
  let addEventListener: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    );
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    onPan = vi.fn<(next: HivePan) => void>();
    onZoom = vi.fn<(delta: number) => void>();
    addEventListener = vi.spyOn(HTMLCanvasElement.prototype, 'addEventListener');
    await act(async () => {
      root.render(
        <HiveCanvas
          cells={[]}
          edges={[]}
          scale={1}
          pan={{ x: 20, y: 30 }}
          selectedId={null}
          ariaLabel="Hive"
          busy={false}
          onPan={onPan}
          onZoom={onZoom}
          onSelect={vi.fn()}
          onViewportChange={vi.fn()}
          theme="dawn"
        />,
      );
    });
    canvas = container.querySelector('canvas')!;
    captures = new Set<number>();
    Object.defineProperties(canvas, {
      setPointerCapture: { value: (pointerId: number) => captures.add(pointerId) },
      hasPointerCapture: { value: (pointerId: number) => captures.has(pointerId) },
      releasePointerCapture: { value: (pointerId: number) => captures.delete(pointerId) },
    });
  });

  afterEach(async () => {
    if (process.platform === 'win32') {
      try {
        await act(async () => root.unmount());
      } finally {
        container.remove();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
      }
      return;
    }
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('clears a cancelled drag so later hover movement cannot pan', () => {
    pointer(canvas, 'pointerdown', 1, 10, 10);
    pointer(canvas, 'pointercancel', 1, 12, 13);
    pointer(canvas, 'pointermove', 1, 50, 60);

    expect(captures.has(1)).toBe(false);
    expect(onPan).not.toHaveBeenCalled();
  });

  it('clears a drag when pointer capture is lost', () => {
    pointer(canvas, 'pointerdown', 2, 10, 10);
    captures.delete(2);
    pointer(canvas, 'lostpointercapture', 2, 10, 10);
    pointer(canvas, 'pointermove', 2, 40, 40);

    expect(onPan).not.toHaveBeenCalled();
  });

  it('ignores non-active pointers and ends the active pointer idempotently on up', () => {
    pointer(canvas, 'pointerdown', 3, 10, 10);
    pointer(canvas, 'pointermove', 4, 90, 90);
    pointer(canvas, 'pointerup', 4, 90, 90);
    pointer(canvas, 'pointermove', 3, 15, 17);

    expect(onPan).toHaveBeenCalledTimes(1);
    expect(onPan).toHaveBeenLastCalledWith({ x: 25, y: 37 });
    pointer(canvas, 'pointerup', 3, 15, 17);
    pointer(canvas, 'pointerup', 3, 15, 17);
    pointer(canvas, 'pointermove', 3, 30, 30);

    expect(captures.has(3)).toBe(false);
    expect(onPan).toHaveBeenCalledTimes(1);
  });

  it('owns modified wheel zoom with a non-passive element listener and preserves ordinary scrolling', () => {
    expect(addEventListener).toHaveBeenCalledWith('wheel', expect.any(Function), { passive: false });
    const zoomIn = new Event('wheel', { bubbles: true, cancelable: true });
    Object.defineProperties(zoomIn, { ctrlKey: { value: true }, metaKey: { value: false }, deltaY: { value: -1 } });
    const preventZoomDefault = vi.spyOn(zoomIn, 'preventDefault');
    canvas.dispatchEvent(zoomIn);
    expect(preventZoomDefault).toHaveBeenCalledOnce();
    expect(onZoom).toHaveBeenLastCalledWith(0.12);

    const ordinary = new Event('wheel', { bubbles: true, cancelable: true });
    Object.defineProperties(ordinary, { ctrlKey: { value: false }, metaKey: { value: false }, deltaY: { value: 1 } });
    const preventOrdinaryDefault = vi.spyOn(ordinary, 'preventDefault');
    canvas.dispatchEvent(ordinary);
    expect(preventOrdinaryDefault).not.toHaveBeenCalled();
    expect(onZoom).toHaveBeenCalledTimes(1);
  });
});
