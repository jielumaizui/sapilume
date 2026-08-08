import { type RefObject, useEffect, useRef } from 'react';
import type { GardenGrowthKey } from './GardenIllustration';
import {
  mountGardenCanvas,
  type GardenCanvasController,
  type GardenCanvasState,
} from './garden-canvas-renderer';
import styles from './garden.module.css';

export function GardenCanvas({
  mapRef,
  paused,
  selected,
  theme,
}: {
  readonly mapRef: RefObject<HTMLDivElement | null>;
  readonly paused: boolean;
  readonly selected: GardenGrowthKey;
  readonly theme: 'dawn' | 'moon';
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stateRef = useRef<GardenCanvasState>({ paused, selected, theme });
  const controllerRef = useRef<GardenCanvasController | null>(null);

  useEffect(() => {
    stateRef.current = { paused, selected, theme };
    controllerRef.current?.redraw();
  }, [paused, selected, theme]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const map = mapRef.current;
    if (canvas === null || map === null) return undefined;
    controllerRef.current = mountGardenCanvas(canvas, map, () => stateRef.current);
    return () => {
      controllerRef.current?.destroy();
      controllerRef.current = null;
    };
  }, [mapRef]);

  return <canvas ref={canvasRef} className={styles.gardenCanvas} data-garden-canvas aria-hidden="true" />;
}
