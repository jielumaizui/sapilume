import type { GardenGrowthKey } from './GardenIllustration';

interface Point {
  readonly x: number;
  readonly y: number;
}

type Curve = readonly [Point, Point, Point, Point];
type ColorSet = readonly [string, string, string, string];

interface Palette {
  readonly stem: string;
  readonly leaf: string;
  readonly vein: string;
  readonly source: ColorSet;
  readonly candidate: ColorSet;
  readonly active: ColorSet;
  readonly influence: ColorSet;
}

export interface GardenCanvasState {
  readonly paused: boolean;
  readonly selected: GardenGrowthKey;
  readonly theme: 'dawn' | 'moon';
}

export interface GardenCanvasController {
  readonly redraw: () => void;
  readonly destroy: () => void;
}

const LIGHT_PALETTE: Palette = {
  stem: '#42664d',
  leaf: '#6f8a65',
  vein: 'rgba(39,72,58,.44)',
  source: ['#e1ad43', '#f5d981', '#fff0bc', '#8a6838'],
  candidate: ['#d98567', '#efb59b', '#f8d9c8', '#a95342'],
  active: ['#ded6bd', '#f2ead6', '#fffaf0', '#486b50'],
  influence: ['#76a99e', '#a9d0c4', '#d8ece3', '#507b75'],
};

const DARK_PALETTE: Palette = {
  stem: '#82a17b',
  leaf: '#78936f',
  vein: 'rgba(202,220,186,.38)',
  source: ['#c9953e', '#e8c66d', '#fff0b5', '#725638'],
  candidate: ['#bf7159', '#de9c82', '#f3c7b5', '#8f433b'],
  active: ['#c7c1ad', '#e7dfca', '#fff5dd', '#5f8567'],
  influence: ['#6d9f98', '#9bc7bc', '#d7eee5', '#4c7975'],
};

/**
 * The production port of the approved Lumen Garden canvas renderer. The
 * geometry and timing intentionally follow the design-source implementation;
 * lifecycle ownership (visibility, resize and cleanup) lives here instead of
 * in page code.
 */
export function mountGardenCanvas(
  canvas: HTMLCanvasElement,
  map: HTMLElement,
  readState: () => GardenCanvasState,
): GardenCanvasController | null {
  const context = canvas.getContext('2d');
  if (context === null) return null;

  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let width = 0;
  let height = 0;
  let frameId = 0;
  let refreshFrameId = 0;
  let lastFrame = 0;
  let enhanced = false;
  let destroyed = false;
  let palette = LIGHT_PALETTE;

  const centerOf = (growth: GardenGrowthKey): Point => {
    const element = map.querySelector<HTMLElement>(`[data-growth="${growth}"] [data-flower]`);
    if (element === null) return { x: width / 2, y: height / 2 };
    const elementRect = element.getBoundingClientRect();
    const mapRect = map.getBoundingClientRect();
    return {
      x: elementRect.left - mapRect.left + elementRect.width / 2,
      y: elementRect.top - mapRect.top + elementRect.height / 2,
    };
  };

  const pointOnCurve = (curve: Curve, progress: number): Point => {
    const t = Math.max(0, Math.min(1, progress));
    const u = 1 - t;
    return {
      x: u ** 3 * curve[0].x + 3 * u ** 2 * t * curve[1].x + 3 * u * t ** 2 * curve[2].x + t ** 3 * curve[3].x,
      y: u ** 3 * curve[0].y + 3 * u ** 2 * t * curve[1].y + 3 * u * t ** 2 * curve[2].y + t ** 3 * curve[3].y,
    };
  };

  const tangentOnCurve = (curve: Curve, progress: number): number => {
    const t = Math.max(0, Math.min(1, progress));
    const u = 1 - t;
    const x = 3 * u ** 2 * (curve[1].x - curve[0].x)
      + 6 * u * t * (curve[2].x - curve[1].x)
      + 3 * t ** 2 * (curve[3].x - curve[2].x);
    const y = 3 * u ** 2 * (curve[1].y - curve[0].y)
      + 6 * u * t * (curve[2].y - curve[1].y)
      + 3 * t ** 2 * (curve[3].y - curve[2].y);
    return Math.atan2(y, x);
  };

  const curveBetween = (from: Point, to: Point, lift = -30): Curve => {
    const distance = to.x - from.x;
    return [
      from,
      { x: from.x + distance * 0.34, y: from.y + lift },
      { x: from.x + distance * 0.68, y: to.y + lift },
      to,
    ];
  };

  const drawLeaf = (
    x: number,
    y: number,
    angle: number,
    size = 18,
    color = palette.leaf,
    alpha = 1,
  ): void => {
    context.save();
    context.translate(x, y);
    context.rotate(angle);
    context.globalAlpha = alpha;
    const fill = context.createLinearGradient(0, 0, size, 0);
    fill.addColorStop(0, color);
    fill.addColorStop(1, '#b8c8aa');
    context.beginPath();
    context.moveTo(0, 0);
    context.bezierCurveTo(size * 0.35, -size * 0.58, size * 0.86, -size * 0.44, size, 0);
    context.bezierCurveTo(size * 0.78, size * 0.34, size * 0.3, size * 0.42, 0, 0);
    context.fillStyle = fill;
    context.fill();
    context.beginPath();
    context.moveTo(2, 0);
    context.lineTo(size * 0.82, 0);
    context.strokeStyle = palette.vein;
    context.lineWidth = 1;
    context.stroke();
    context.restore();
  };

  const drawStem = (point: Point, index: number): void => {
    const baseY = height - 48;
    const sway = (index % 2 === 1 ? -1 : 1) * Math.min(34, width * 0.035);
    const stemSpan = Math.max(86, baseY - point.y);
    context.save();
    context.beginPath();
    context.moveTo(point.x, baseY);
    context.bezierCurveTo(point.x + sway, baseY - 70, point.x - sway * 0.65, point.y + 52, point.x, point.y + 25);
    const stemGradient = context.createLinearGradient(point.x, baseY, point.x, point.y);
    stemGradient.addColorStop(0, '#6e8664');
    stemGradient.addColorStop(0.55, palette.stem);
    stemGradient.addColorStop(1, '#345540');
    context.strokeStyle = stemGradient;
    context.lineWidth = 2.8;
    context.lineCap = 'round';
    context.stroke();
    drawLeaf(point.x - sway * 0.16, point.y + stemSpan * 0.3, index % 2 === 1 ? 0.22 : 2.92, 15, '#8ba180', 0.82);
    drawLeaf(point.x + sway * 0.28, point.y + stemSpan * 0.5, index % 2 === 1 ? 2.72 : 0.4, 22, '#668263', 0.94);
    drawLeaf(point.x - sway * 0.22, point.y + stemSpan * 0.68, index % 2 === 1 ? 0.16 : 2.96, 18, '#7f9975', 0.9);
    context.restore();
  };

  const drawPetal = (
    angle: number,
    length: number,
    petalWidth: number,
    innerColor: string,
    outerColor: string,
    phase: number,
  ): void => {
    context.save();
    context.rotate(angle + Math.sin(phase + angle * 1.7) * 0.018);
    const gradient = context.createLinearGradient(0, 0, 0, -length);
    gradient.addColorStop(0, innerColor);
    gradient.addColorStop(0.62, outerColor);
    gradient.addColorStop(1, '#fff7e8');
    context.beginPath();
    context.moveTo(0, 1);
    context.bezierCurveTo(-petalWidth * 0.75, -length * 0.3, -petalWidth * 0.62, -length * 0.8, 0, -length);
    context.bezierCurveTo(petalWidth * 0.66, -length * 0.8, petalWidth * 0.78, -length * 0.28, 0, 1);
    context.closePath();
    context.fillStyle = gradient;
    context.globalAlpha = 0.96;
    context.fill();
    context.strokeStyle = 'rgba(67,75,55,.19)';
    context.lineWidth = 0.8;
    context.stroke();
    context.beginPath();
    context.moveTo(0, -3);
    context.quadraticCurveTo(petalWidth * 0.08, -length * 0.52, 0, -length * 0.86);
    context.strokeStyle = 'rgba(111,86,56,.16)';
    context.stroke();
    context.restore();
  };

  const drawFlower = (point: Point, kind: GardenGrowthKey, selected: boolean, time: number): void => {
    const flowerStyles: Readonly<Record<GardenGrowthKey, {
      readonly petals: number;
      readonly layers: number;
      readonly length: number;
      readonly width: number;
      readonly colors: ColorSet;
    }>> = {
      source: { petals: 12, layers: 2, length: 34, width: 13, colors: palette.source },
      candidate: { petals: 8, layers: 2, length: 39, width: 18, colors: palette.candidate },
      active: { petals: 10, layers: 3, length: 36, width: 16, colors: palette.active },
      influence: { petals: 6, layers: 2, length: 43, width: 20, colors: palette.influence },
    };
    const style = flowerStyles[kind];
    const breathing = reduceMotion.matches || readState().paused
      ? 1
      : 1 + Math.sin(time * 0.00115 + point.x * 0.01) * 0.018;
    context.save();
    context.translate(point.x, point.y);
    context.scale(breathing, breathing);
    if (selected) {
      const halo = context.createRadialGradient(0, 0, 16, 0, 0, 61);
      halo.addColorStop(0, 'rgba(255,246,213,.46)');
      halo.addColorStop(1, 'rgba(255,246,213,0)');
      context.fillStyle = halo;
      context.beginPath();
      context.arc(0, 0, 61, 0, Math.PI * 2);
      context.fill();
    }
    for (let layer = 0; layer < style.layers; layer += 1) {
      const scale = 1 - layer * 0.22;
      const offset = layer * Math.PI / style.petals;
      for (let index = 0; index < style.petals; index += 1) {
        const angle = Math.PI * 2 * index / style.petals + offset;
        drawPetal(angle, style.length * scale, style.width * scale, style.colors[0], style.colors[1 + (layer % 2)] ?? style.colors[1], time * 0.001 + layer);
      }
    }
    const heart = context.createRadialGradient(-5, -6, 2, 0, 0, 19);
    heart.addColorStop(0, style.colors[2]);
    heart.addColorStop(1, style.colors[3]);
    context.fillStyle = heart;
    context.beginPath();
    context.arc(0, 0, 18, 0, Math.PI * 2);
    context.fill();
    for (let index = 0; index < 18; index += 1) {
      const angle = index * 2.399;
      const radius = 3 + (index % 5) * 2.3;
      context.fillStyle = index % 2 === 1 ? 'rgba(255,240,174,.86)' : 'rgba(73,70,45,.46)';
      context.beginPath();
      context.arc(Math.cos(angle) * radius, Math.sin(angle) * radius, 1.3, 0, Math.PI * 2);
      context.fill();
    }
    context.restore();
  };

  const drawBee = (point: Point, angle: number, time: number, alpha = 1): void => {
    const flap = 0.55 + Math.abs(Math.sin(time * 0.022)) * 0.45;
    context.save();
    context.translate(point.x, point.y);
    context.rotate(angle);
    context.scale(-0.92, 0.92);
    context.globalAlpha = alpha;
    context.shadowColor = 'rgba(54,50,40,.18)';
    context.shadowBlur = 7;
    context.shadowOffsetY = 3;
    context.save();
    context.translate(-2, -4);
    context.scale(1, flap);
    const wingGradient = context.createLinearGradient(-12, -15, 12, 0);
    wingGradient.addColorStop(0, 'rgba(255,255,250,.90)');
    wingGradient.addColorStop(1, 'rgba(166,207,201,.42)');
    context.fillStyle = wingGradient;
    context.strokeStyle = 'rgba(65,91,84,.32)';
    context.lineWidth = 1;
    context.beginPath();
    context.moveTo(-1, 0);
    context.bezierCurveTo(-19, -25, -31, -7, -10, 4);
    context.closePath();
    context.fill();
    context.stroke();
    context.beginPath();
    context.moveTo(3, 0);
    context.bezierCurveTo(15, -24, 29, -7, 11, 5);
    context.closePath();
    context.fill();
    context.stroke();
    context.restore();
    const body = context.createLinearGradient(-17, 0, 18, 0);
    body.addColorStop(0, '#8a6533');
    body.addColorStop(0.28, '#e0b34f');
    body.addColorStop(0.72, '#d69b37');
    body.addColorStop(1, '#4a3e2c');
    context.beginPath();
    context.ellipse(0, 2, 21, 11, 0, 0, Math.PI * 2);
    context.fillStyle = body;
    context.fill();
    context.save();
    context.beginPath();
    context.ellipse(0, 2, 21, 11, 0, 0, Math.PI * 2);
    context.clip();
    context.fillStyle = '#40372a';
    [-9, 2, 12].forEach((x) => context.fillRect(x, -12, 4, 28));
    context.restore();
    context.beginPath();
    context.arc(-20, 1, 8, 0, Math.PI * 2);
    context.fillStyle = '#3c382f';
    context.fill();
    context.beginPath();
    context.arc(-23, -1, 1.6, 0, Math.PI * 2);
    context.fillStyle = '#f7e7a2';
    context.fill();
    context.strokeStyle = '#3c382f';
    context.lineWidth = 1.2;
    context.beginPath();
    context.moveTo(-24, -5);
    context.quadraticCurveTo(-31, -14, -35, -9);
    context.moveTo(-20, -6);
    context.quadraticCurveTo(-23, -16, -28, -14);
    context.stroke();
    context.strokeStyle = 'rgba(61,55,43,.8)';
    context.beginPath();
    context.moveTo(-8, 10);
    context.lineTo(-13, 17);
    context.moveTo(4, 11);
    context.lineTo(1, 18);
    context.moveTo(14, 8);
    context.lineTo(18, 15);
    context.stroke();
    context.fillStyle = '#e7b347';
    context.beginPath();
    context.ellipse(5, 12, 5, 3, 0.2, 0, Math.PI * 2);
    context.fill();
    for (let index = 0; index < 5; index += 1) {
      const drift = (time * 0.035 + index * 17) % 24;
      context.globalAlpha = alpha * (1 - drift / 28);
      context.fillStyle = '#e5bd58';
      context.beginPath();
      context.arc(17 - drift, 8 + Math.sin(index * 2.2 + time * 0.004) * 7, 1.4, 0, Math.PI * 2);
      context.fill();
    }
    context.restore();
  };

  const drawButterfly = (point: Point, angle: number, time: number, alpha = 1): void => {
    const open = 0.45 + Math.abs(Math.sin(time * 0.0105)) * 0.55;
    context.save();
    context.translate(point.x, point.y);
    context.rotate(angle + Math.PI / 2);
    context.scale(1.08, 1.08);
    context.globalAlpha = alpha;
    context.shadowColor = 'rgba(54,50,40,.16)';
    context.shadowBlur = 7;
    context.shadowOffsetY = 3;
    const drawWing = (side: number): void => {
      context.save();
      context.scale(side * open, 1);
      const gradient = context.createLinearGradient(0, -20, 31, 18);
      gradient.addColorStop(0, '#f1c486');
      gradient.addColorStop(0.48, '#d58468');
      gradient.addColorStop(1, '#8f5a50');
      context.beginPath();
      context.moveTo(1, 0);
      context.bezierCurveTo(8, -30, 34, -31, 32, -7);
      context.bezierCurveTo(33, 10, 17, 25, 2, 9);
      context.closePath();
      context.fillStyle = gradient;
      context.fill();
      context.strokeStyle = 'rgba(70,58,47,.38)';
      context.lineWidth = 1;
      context.stroke();
      context.fillStyle = 'rgba(255,233,180,.74)';
      context.beginPath();
      context.ellipse(20, -10, 6, 9, 0.55, 0, Math.PI * 2);
      context.fill();
      context.fillStyle = 'rgba(70,83,64,.55)';
      context.beginPath();
      context.arc(25, 8, 4, 0, Math.PI * 2);
      context.fill();
      context.restore();
    };
    drawWing(-1);
    drawWing(1);
    context.fillStyle = '#384b43';
    context.beginPath();
    context.ellipse(0, 1, 3.4, 16, 0, 0, Math.PI * 2);
    context.fill();
    context.beginPath();
    context.arc(0, -14, 4.2, 0, Math.PI * 2);
    context.fill();
    context.strokeStyle = '#384b43';
    context.lineWidth = 1;
    context.beginPath();
    context.moveTo(-1, -16);
    context.quadraticCurveTo(-8, -24, -12, -20);
    context.moveTo(1, -16);
    context.quadraticCurveTo(8, -24, 12, -20);
    context.stroke();
    context.restore();
  };

  const drawAmbient = (time: number): void => {
    for (let index = 0; index < 5; index += 1) {
      const x = (time * 0.018 + index * 173) % (width + 140) - 70;
      const y = height * (0.15 + index * 0.105) + Math.sin(time * 0.0008 + index * 1.7) * 13;
      const angle = -0.18 + Math.sin(time * 0.001 + index) * 0.32;
      drawLeaf(x, y, angle, 8 + (index % 3) * 2, index % 2 === 1 ? '#a8bc99' : '#c4cfaa', 0.13 + (index % 2) * 0.05);
    }
  };

  const isStatic = (): boolean => readState().paused
    || reduceMotion.matches
    || document.visibilityState !== 'visible';

  const drawScene = (time = performance.now()): void => {
    if (!enhanced || width === 0 || height === 0 || destroyed) return;
    const state = readState();
    palette = state.theme === 'moon' ? DARK_PALETTE : LIGHT_PALETTE;
    context.clearRect(0, 0, width, height);
    const source = centerOf('source');
    const candidate = centerOf('candidate');
    const active = centerOf('active');
    const influence = centerOf('influence');
    const first = curveBetween(source, candidate, -Math.min(54, height * 0.12));
    const second = curveBetween(candidate, active, Math.min(65, height * 0.15));
    const third = curveBetween(active, influence, -Math.min(52, height * 0.12));
    drawAmbient(time);
    [source, candidate, active, influence].forEach(drawStem);
    drawFlower(source, 'source', state.selected === 'source', time);
    drawFlower(candidate, 'candidate', state.selected === 'candidate', time);
    drawFlower(active, 'active', state.selected === 'active', time);
    drawFlower(influence, 'influence', state.selected === 'influence', time);

    const staticMotion = isStatic();
    const flightPhase = (time % 18_000) / 18_000;
    let beePoint = pointOnCurve(first, 0.72);
    let beeAngle = tangentOnCurve(first, 0.72);
    let beeAlpha = staticMotion ? 1 : 0;
    if (!staticMotion && flightPhase >= 0.04 && flightPhase < 0.22) {
      const progress = (flightPhase - 0.04) / 0.18;
      beePoint = pointOnCurve(first, progress);
      beeAngle = tangentOnCurve(first, progress);
      beeAlpha = Math.min(1, (flightPhase - 0.04) / 0.035);
    } else if (!staticMotion && flightPhase >= 0.22 && flightPhase < 0.29) {
      beePoint = { x: candidate.x + Math.sin(time * 0.006) * 4, y: candidate.y - 13 + Math.cos(time * 0.008) * 3 };
      beeAngle = tangentOnCurve(second, 0);
      beeAlpha = 1;
    } else if (!staticMotion && flightPhase >= 0.29 && flightPhase < 0.5) {
      const progress = (flightPhase - 0.29) / 0.21;
      beePoint = pointOnCurve(second, progress);
      beeAngle = tangentOnCurve(second, progress);
      beeAlpha = flightPhase > 0.46 ? Math.max(0, 1 - (flightPhase - 0.46) / 0.04) : 1;
    }
    drawBee(beePoint, beeAngle, time, Math.max(0, beeAlpha));

    let butterflyPoint = pointOnCurve(third, 0.68);
    let butterflyAngle = tangentOnCurve(third, 0.68);
    let butterflyAlpha = staticMotion ? 1 : 0;
    if (!staticMotion && flightPhase >= 0.58 && flightPhase < 0.94) {
      const progress = (flightPhase - 0.58) / 0.36;
      butterflyPoint = pointOnCurve(third, progress);
      butterflyAngle = tangentOnCurve(third, progress);
      butterflyAlpha = Math.min(1, (flightPhase - 0.58) / 0.04);
      if (flightPhase > 0.9) butterflyAlpha = Math.max(0, 1 - (flightPhase - 0.9) / 0.04);
    }
    drawButterfly(butterflyPoint, butterflyAngle, time, Math.max(0, butterflyAlpha));
  };

  const shouldAnimate = (): boolean => enhanced && !isStatic();

  const loop = (time: number): void => {
    if (destroyed) return;
    if (time - lastFrame > 32) {
      lastFrame = time;
      drawScene(time);
    }
    if (shouldAnimate()) frameId = window.requestAnimationFrame(loop);
  };

  const start = (): void => {
    window.cancelAnimationFrame(frameId);
    if (shouldAnimate()) frameId = window.requestAnimationFrame(loop);
    else drawScene(5_200);
  };

  const resize = (): void => {
    const rect = map.getBoundingClientRect();
    enhanced = window.innerWidth > 860 && rect.width > 520 && rect.height > 300;
    map.dataset.canvasEnhanced = String(enhanced);
    canvas.hidden = !enhanced;
    if (!enhanced) {
      context.clearRect(0, 0, width, height);
      return;
    }
    width = Math.round(rect.width);
    height = Math.round(rect.height);
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    drawScene();
  };

  const refresh = (): void => {
    window.cancelAnimationFrame(refreshFrameId);
    refreshFrameId = window.requestAnimationFrame(() => {
      resize();
      start();
    });
  };

  const redraw = (): void => {
    start();
  };

  const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(refresh);
  resizeObserver?.observe(map);
  window.addEventListener('resize', refresh, { passive: true });
  document.addEventListener('visibilitychange', refresh);
  reduceMotion.addEventListener('change', refresh);
  refresh();

  return {
    redraw,
    destroy: () => {
      destroyed = true;
      window.cancelAnimationFrame(frameId);
      window.cancelAnimationFrame(refreshFrameId);
      resizeObserver?.disconnect();
      window.removeEventListener('resize', refresh);
      document.removeEventListener('visibilitychange', refresh);
      reduceMotion.removeEventListener('change', refresh);
      delete map.dataset.canvasEnhanced;
    },
  };
}
